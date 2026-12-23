import { compile, type CompiledModel } from "simetra/compiler"
import { PROVIDER_API_ROLES } from "simetra/model"
import { expect, it } from "vitest"
import { acceptDebt, uuid } from "../../../simetra/test/support"
import {
  DOCS_GRANT,
  POLICY_FUNCTION,
  policyFiles,
  READ_POLICY,
} from "../../../simetra/src/compiler/__tests__/fixtures/policy-function"
import {
  applyOn,
  planOn,
  query,
  withGroupRole,
  withModelTarget,
} from "./support/db"

/**
 * `USAGE` на закриту схему, який уже є на цілі (спека декларацій функцій §5.8,
 * «Дієве право судить `plan` на цілі»): план відкликає і те, що раніше видала
 * сама платформа, і чужий грант. Рівень бази — бо предмет — ACL живої схеми:
 * його бачать відбиток і витяг двигуна, а крок відкликання складає двигун.
 */
const USER = PROVIDER_API_ROLES.user

async function modelOf(
  sql: string,
  sidecar: Record<string, unknown> = {}
): Promise<CompiledModel> {
  const files = policyFiles(sql + DOCS_GRANT())
  for (const [path, data] of Object.entries(sidecar))
    files.set(path, JSON.stringify(data))
  const result = await compile(await acceptDebt(files))
  expect(result.diagnostics).toEqual([])
  return result.model!
}

/** Схема `sets` ще відкрита: у ній функція, яку кличе роль запиту. */
const openModel = () =>
  modelOf(
    "CREATE FUNCTION sets.size() RETURNS int LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT 1 $$;\n",
    {
      "sql/public/policies.functions.json": {
        functions: [
          {
            id: uuid(7090),
            function: { schema: "sets", name: "size" },
            callers: ["user"],
          },
        ],
      },
    }
  )

async function usage(url: string, role: string): Promise<boolean> {
  const [row] = await query<{ usage: boolean }>(
    url,
    "SELECT has_schema_privilege($1, 'sets', 'USAGE') AS usage",
    [role]
  )
  return row!.usage
}

/** Кроки плану, що міняють права схеми `sets`, і діагностика дрейфу. */
async function planned(url: string, model: CompiledModel) {
  const outcome = await planOn(url, model)
  if (outcome.status !== "planned") throw new Error(outcome.status)
  const { steps, requiredPermissions } = outcome.artifact
  return {
    schemaSteps: steps
      .map((s) => s.sql)
      .filter((sql) => sql.includes('ON SCHEMA "sets"')),
    drift: outcome.diagnostics
      .filter((d) => d.code === "apply.drift")
      .map((d) => [d.params.sections, d.params.paths]),
    allowed: requiredPermissions.includes("drift"),
  }
}

it("the plan revokes USAGE on the closed schema: the platform's own and a foreign one", async () => {
  const [open, closed] = [
    await openModel(),
    await modelOf(POLICY_FUNCTION() + READ_POLICY()),
  ]
  // Роль зовні цілі: доки ціль із грантом жива, роль не видалити
  await withGroupRole("bridge", {}, (role) =>
    withModelTarget(open, async (url) => {
      // Стан, з якого починає платформа: `USAGE` видало попереднє застосування
      expect(await usage(url, USER)).toBe(true)
      expect(await planned(url, closed)).toEqual({
        schemaSteps: [`REVOKE ALL ON SCHEMA "sets" FROM "${USER}"`],
        drift: [],
        allowed: false,
      })
      expect((await applyOn(url, closed)).status).toBe("committed")
      expect(await usage(url, USER)).toBe(false)
      expect((await planOn(url, closed)).status).toBe("unchanged")

      await query(url, `GRANT USAGE ON SCHEMA sets TO "${role}"`)
      // Свідків дрейфу два, і кожен названо: секція відбитка й шлях моделі
      expect(await planned(url, closed)).toEqual({
        schemaSteps: [`REVOKE ALL ON SCHEMA "sets" FROM "${role}"`],
        drift: [["acl", `units.grant:grant:schema:sets:${role}:usage`]],
        allowed: true,
      })
      expect((await applyOn(url, closed)).status).toBe("committed")
      expect(await usage(url, role)).toBe(false)
    })
  )
}, 240_000)
