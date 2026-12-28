import pg from "pg"
import { describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import { PLATFORM_ROLES } from "simetra/model"
import {
  GAUGE_WRITER_ID,
  grant,
  objects,
  role,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { loadSqlParser } from "../../../simetra/src/compiler/sql/parse"
import { generatedUnit } from "../../../simetra/src/compiler/sql/units"
import {
  ROLE_FILE,
  claimsFor,
  policyDomain,
  profileLayer,
  queryAs,
  runtimeValuesLayer,
  testRoleFor,
  type Layer,
} from "../../../simetra/test/support"
import {
  applyPlanned,
  planOn,
  query,
  seedRuntimeActor,
  withModelTarget,
} from "./support/db"

/**
 * Перехід наявної бази на `plpgsql`-форму таблиць прав
 * (`docs/architecture/rights.md` «Функції прав»). База потрібна: зміну мови
 * двигун планує як `DROP FUNCTION` + `CREATE`, а нова функція без `REVOKE`
 * відкрита `PUBLIC` за типовим правом Postgres.
 */
const TABLES = [
  "rights_denials",
  "rights_domain",
  "rights_full_access_roles",
  "rights_projection",
  "rights_requires",
  "rights_roles",
  "rights_source_keys",
]

const layered = async (...layers: Layer[]): Promise<CompiledModel> => {
  const result = await compile(
    policyDomain(runtimeValuesLayer(), profileLayer(), ...layers)
  )
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

/** Модель попередньої версії платформи: таблиці прав — функції `sql`. */
async function previousForm(model: CompiledModel): Promise<CompiledModel> {
  const parse = await loadSqlParser()
  let replaced = 0
  const sqlUnits = model.sqlUnits.map((unit) => {
    if (unit.class !== "function" || !TABLES.includes(unit.name)) return unit
    const sql = unit.sql
      .replace("LANGUAGE plpgsql", "LANGUAGE sql")
      .replace("BEGIN\n  RETURN QUERY SELECT", "SELECT")
      .replace(/;\nEND(?=\n\$)/, "")
    replaced++
    return { ...unit, ...generatedUnit(sql, "simetra", parse) }
  })
  expect(replaced).toBe(TABLES.length)
  return { ...model, sqlUnits }
}

const forms = (url: string) =>
  query<{ name: string; language: string; callers: string[] }>(
    url,
    `SELECT p.proname AS name, l.lanname AS language,
       ARRAY(SELECT r FROM unnest(ARRAY['public', '${testRoleFor("user")}', '${testRoleFor("anonymous")}', '${PLATFORM_ROLES.command}']) r
             WHERE has_function_privilege(r, p.oid, 'EXECUTE')) AS callers
     FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
     WHERE p.pronamespace = 'simetra'::regnamespace AND p.proname = ANY ($1)
     ORDER BY 1`,
    [TABLES]
  )
const closedIn = (language: string) =>
  TABLES.map((name) => ({ name, language, callers: [] }))

/** Політики за OID: перестворена політика дістає новий. */
const policies = (url: string) =>
  query(url, "SELECT oid::text, polname FROM pg_policy ORDER BY oid")

const rightsOf = async (url: string, user: string): Promise<string[]> => {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query("BEGIN")
    const result = await queryAs<{ v: string[] }>(
      client,
      "user",
      claimsFor("user", user),
      "SELECT array_agg(m::text ORDER BY m::text) AS v FROM simetra.rights_mine() m"
    )
    if (!("rows" in result)) throw new Error(`rights_mine: ${result.code}`)
    return result.rows[0]!.v
  } finally {
    await client.end()
  }
}

/** База зі старою формою й актором `GaugeWriter`; далі — план і застосування `next`. */
const upgraded = (
  old: CompiledModel,
  next: CompiledModel,
  judge: (before: string[], after: string[]) => void
) =>
  withModelTarget(old, async (url) => {
    const owner = new pg.Client({ connectionString: url })
    await owner.connect()
    const { user } = await seedRuntimeActor(owner).finally(() => owner.end())
    expect(await forms(url)).toEqual(closedIn("sql"))
    const before = await rightsOf(url, user)
    const kept = await policies(url)
    expect(kept.length).toBeGreaterThan(0)

    const plan = await planOn(url, next)
    if (plan.status !== "planned")
      throw new Error(`${plan.status}: ${JSON.stringify(plan.diagnostics)}`)
    expect(plan.artifact.requiredPermissions).toEqual([])
    const applied = await applyPlanned(url, next, plan.artifact)
    expect(applied.status, JSON.stringify(applied.diagnostics)).toBe(
      "committed"
    )

    expect(await forms(url)).toEqual(closedIn("plpgsql"))
    expect(await policies(url)).toEqual(kept)
    judge(before, await rightsOf(url, user))
    expect(await planOn(url, next)).toMatchObject({ status: "unchanged" })
  })

describe("a base with the rights tables of the previous platform version", () => {
  it("moves to the new form: closed functions, the same policies and rights", async () => {
    const model = await layered()
    await upgraded(await previousForm(model), model, (before, after) => {
      expect(before.length).toBeGreaterThan(0)
      expect(after).toEqual(before)
    })
  })

  it("takes a changed role in the same plan", async () => {
    const readOnly = role(
      GAUGE_WRITER_ID,
      "GaugeWriter",
      { scopeKind: "org" },
      { grants: [grant(objects(["Catalog", "Gauge"]), ["read"], "any")] }
    )
    await upgraded(
      await previousForm(await layered()),
      await layered({ [ROLE_FILE("GaugeWriter")]: readOnly }),
      (before, after) => {
        const gauge = (rows: string[]) =>
          rows.filter((r) => /\bgauge\b/.test(r))
        expect(gauge(before).some((r) => r.includes("update"))).toBe(true)
        expect(gauge(after).length).toBeGreaterThan(0)
        expect(after.every((r) => !r.includes("update"))).toBe(true)
      }
    )
  })
})
