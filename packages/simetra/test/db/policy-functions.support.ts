import { randomUUID } from "node:crypto"
import pg from "pg"
import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  SESSION_CLAIMS_SETTING,
  type ApiRolePurpose,
} from "simetra/model"
import {
  acceptDebt,
  catalog,
  customTable,
  metaFiles,
  project,
  uuid,
} from "../../src/compiler/__tests__/helpers"
import { pinnedSettingsClause } from "../../src/compiler/sql/head-settings"
import { signUp } from "./auth"
import {
  asStackSuperuser,
  claimsFor,
  commandAs,
  queryAs,
  setLocalSetting,
  testRoleName,
  withRollback,
} from "./connection"
import { deploy, insert } from "./rights-seed"

/**
 * Прямий виклик функції політики (спека декларацій функцій §5.8, ADR-0194) —
 * тіло файлу `policy-functions.db.test.ts`. Функція — `SECURITY DEFINER`, і
 * роль запиту має на неї `EXECUTE`, тож без закритої схеми RPC віддав би все,
 * що вона вибирає. Рівень бази тут потрібен, бо гарантія — поведінка Postgres:
 * збережена політика функцію виконує, хоч `USAGE` на схему роль не має, а
 * запит назвати її не може. Модель розгортається в транзакції тесту, тож
 * відкат прибирає все, що вона створила.
 */

const USER_ROLE = PROVIDER_API_ROLES.user
/** Зовнішня роль (ADR-0160): її створює й відкочує транзакція тесту. */
const EXTERNAL_ROLE = testRoleName("policy_ext")
const SESSION_ROLES = `${USER_ROLE}, ${PLATFORM_ROLES.command}, ${EXTERNAL_ROLE}`

/** Явна функція ідентичності провайдера чи платформи. */
const ACTOR = "(SELECT simetra.current_user_id())"

const column = (n: number, physicalName: string, type = "UUID") => ({
  id: uuid(n),
  name: physicalName.replace(/_(.)/g, (_, c: string) => c.toUpperCase()),
  physicalName,
  type,
  notNull: true,
})

/** Функція політики `sets.f`: документи команд актора. */
const POLICY_FUNCTION = `CREATE FUNCTION sets.f() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT d.id FROM public.docs d JOIN public.members m ON m.team_id = d.team_id WHERE m.user_id = ${ACTOR} $$;\n`

/**
 * Прийняті `docs` (під RLS) і `members` (членства, без RLS), дослівний борг:
 * функція, політика-викликач обох ролей із сесією й зовнішньої
 * ролі і `SELECT` їм на `docs`.
 * «Користувачі» дають функцію поточного користувача.
 */
const files = () =>
  acceptDebt(
    metaFiles({
      "project.meta.json": project(),
      "catalogs/Users/Users.meta.json": catalog("Users", {
        role: "users",
        scope: "none",
      }),
      "custom-tables/Docs/Docs.meta.json": customTable("Docs", {
        physicalName: "docs",
        rowLevelSecurity: "enabled",
        columns: [column(7101, "id"), column(7102, "team_id")],
        primaryKey: { name: "docs_pkey", columns: ["id"] },
      }),
      "custom-tables/Members/Members.meta.json": customTable("Members", {
        physicalName: "members",
        columns: [
          column(7111, "id"),
          column(7112, "team_id"),
          column(7113, "user_id"),
        ],
        primaryKey: { name: "members_pkey", columns: ["id"] },
      }),
      "sql/sets/policy-functions.sql": POLICY_FUNCTION,
      "sql/public/policies.sql":
        `CREATE POLICY docs_read ON public.docs FOR SELECT TO ${SESSION_ROLES} USING (id IN (SELECT sets.f()));\n` +
        `GRANT SELECT ON TABLE public.docs TO ${SESSION_ROLES};\n` +
        `GRANT USAGE ON SCHEMA public TO ${EXTERNAL_ROLE};\n`,
    })
  )

/** Ключі `sql` від ролі API `purpose` з `sub` актора, або код відмови. */
async function keysAs(
  client: pg.Client,
  purpose: ApiRolePurpose,
  actor: string | undefined,
  sql: string
): Promise<string[] | string> {
  const result = await queryAs(client, purpose, claimsFor(purpose, actor), sql)
  if ("code" in result) return result.code
  return (result.rows as { id: string }[]).map((r) => r.id).sort()
}

/** Те саме від ролі команд, без контексту команди. */
async function keysAsCommand(
  client: pg.Client,
  actor: string,
  sql: string
): Promise<string[] | string> {
  const result = await commandAs<{ id: string }>(
    client,
    claimsFor("user", actor),
    undefined,
    sql
  )
  if ("code" in result) return result.code
  return result.rows.map((r) => r.id).sort()
}

/** Те саме від зовнішньої ролі. */
async function keysAsExternal(
  client: pg.Client,
  actor: string,
  sql: string
): Promise<string[] | string> {
  await client.query("SAVEPOINT as_external")
  try {
    await setLocalSetting(
      client,
      SESSION_CLAIMS_SETTING,
      JSON.stringify(claimsFor("user", actor))
    )
    await client.query(`SET LOCAL ROLE ${testRoleName("policy_ext")}`)
    const { rows } = await client.query<{ id: string }>(sql)
    return rows.map((r) => r.id).sort()
  } catch (error) {
    if (error instanceof pg.DatabaseError && typeof error.code === "string")
      return error.code
    throw error
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT as_external")
  }
}

/** Команди A і B з документом у кожній; `member` — у A, `outsider` — ніде. */
async function seed(client: pg.Client) {
  const [teamA, teamB] = [randomUUID(), randomUUID()]
  const ids = {
    member: await signUp(client),
    outsider: await signUp(client),
    docA: randomUUID(),
    docB: randomUUID(),
  }
  await insert(client, "members", {
    id: randomUUID(),
    team_id: teamA,
    user_id: ids.member,
  })
  await insert(client, "docs", { id: ids.docA, team_id: teamA })
  await insert(client, "docs", { id: ids.docB, team_id: teamB })
  return ids
}

/** Спільне тіло на профілі прогону: реєструє файл профілю. */
export function describePolicyFunctionCalls(): void {
  describe("a direct call of a policy function in Postgres", () => {
    // `EXECUTE` доведено окремо: інакше `42501` могло б дати відкликане право
    // на функцію, а не закрита схема, і політика не працювала б.
    // Мутація: `buildSchemaUsageUnits` дає `USAGE` на закриту схему — прямий
    // виклик повертає ключі.
    it("the policy works, every role in TO holds EXECUTE, and the direct call is 42501 for each role", async () => {
      const result = await compile(await files())
      expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual(
        []
      )
      await withRollback(async (client) => {
        await asStackSuperuser(client, () =>
          client.query(`CREATE ROLE ${EXTERNAL_ROLE} NOLOGIN`)
        )
        await deploy(client, result.model!)
        const ids = await seed(client)
        const table = "SELECT id FROM public.docs"
        const call = "SELECT id FROM sets.f() AS id"
        expect({
          memberReads: await keysAs(client, "user", ids.member, table),
          outsiderReads: await keysAs(client, "user", ids.outsider, table),
          memberCalls: await keysAs(client, "user", ids.member, call),
          outsiderCalls: await keysAs(client, "user", ids.outsider, call),
          anonymousCalls: await keysAs(client, "anonymous", undefined, call),
          commandReads: await keysAsCommand(client, ids.member, table),
          commandCalls: await keysAsCommand(client, ids.member, call),
          externalReads: await keysAsExternal(client, ids.member, table),
          externalCalls: await keysAsExternal(client, ids.member, call),
        }).toEqual({
          memberReads: [ids.docA],
          outsiderReads: [],
          memberCalls: "42501",
          outsiderCalls: "42501",
          anonymousCalls: "42501",
          commandReads: [ids.docA],
          commandCalls: "42501",
          externalReads: [ids.docA],
          externalCalls: "42501",
        })
        // Те саме право для кожної ролі: `EXECUTE` — за `TO`, `USAGE` — нікому.
        const { rows } = await client.query(
          `SELECT r AS role,
             has_function_privilege(r, p.oid, 'EXECUTE') AS execute,
             has_schema_privilege(r, p.pronamespace, 'USAGE') AS usage
           FROM pg_proc p, unnest($1::text[]) r
           WHERE p.pronamespace = 'sets'::regnamespace ORDER BY r`,
          [
            [
              USER_ROLE,
              PLATFORM_ROLES.command,
              EXTERNAL_ROLE,
              PROVIDER_API_ROLES.anonymous,
            ],
          ]
        )
        expect(rows).toEqual(
          [
            { role: USER_ROLE, execute: true, usage: false },
            { role: PLATFORM_ROLES.command, execute: true, usage: false },
            { role: EXTERNAL_ROLE, execute: true, usage: false },
            {
              role: PROVIDER_API_ROLES.anonymous,
              execute: false,
              usage: false,
            },
          ].sort((a, b) => (a.role < b.role ? -1 : 1))
        )
      })
    })
  })
}
