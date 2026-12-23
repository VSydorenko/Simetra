import { randomUUID } from "node:crypto"
import pg from "pg"
import {
  PLATFORM_ROLES,
  SESSION_CLAIMS_SETTING,
  type ApiRolePurpose,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { CURRENT_PIN } from "../../src/compiler/platform/names"
import {
  asRole,
  claimsFor,
  commandAs,
  commandSteps,
  queryAs,
  queryAsOwner,
  setLocalSetting,
  testRoleFor,
  testRoleName,
  withRollback,
} from "./connection"
import { signUp } from "./auth"
import { deployMembership, member, organization } from "./membership.support"
import {
  ORG_KIND,
  TEAM_KIND,
  deployPinDomain,
  setOf,
  withPin,
  type PinSeed,
} from "./scope-pin.support"

/**
 * Закріплення скоупу (Р-F1-2, П4-F §5.1): читач `simetra.current_pin()` на
 * справжньому Postgres. DB-рівень, бо відповідь на claims дають розбір `jsonb`,
 * регулярний вираз і `EXECUTE` ролей сесії — компілятор їх не виконує.
 */

const SUB = "00000000-0000-4000-8000-000000000001"
const PIN = "6f1c2a4e-3b5d-4e7f-8a9b-0c1d2e3f4a5b"

type Outcome = { pin: string | null } | { code: string; message: string }

/** Хибне значення ключа `pin`: кодована відмова, а не «без закріплення». */
const REFUSED = { code: "22023", message: "session.pin" }

/**
 * Значення ключа `pin` у claims → відповідь читача. `undefined` — ключа
 * немає. UUID приймається лише в тій формі, що й claim T0 (`z.guid()`):
 * дужки чи форма без дефісів, які прийняв би сам тип `uuid`, — відмова.
 */
const CASES: [label: string, value: unknown, expected: Outcome][] = [
  ["no pin key", undefined, { pin: null }],
  ["a uuid", PIN, { pin: PIN }],
  ["an upper-case uuid", PIN.toUpperCase(), { pin: PIN }],
  ["json null", null, REFUSED],
  ["an empty string", "", REFUSED],
  ["a number", 42, REFUSED],
  ["a boolean", true, REFUSED],
  ["an object", { id: PIN }, REFUSED],
  ["an array", [PIN], REFUSED],
  ["not a uuid", "tenant-a", REFUSED],
  ["a uuid in braces", `{${PIN}}`, REFUSED],
  ["a uuid without hyphens", PIN.replaceAll("-", ""), REFUSED],
  ["a uuid with a trailing newline", `${PIN}\n`, REFUSED],
  ["a uuid with a leading space", ` ${PIN}`, REFUSED],
]

const READ = `SELECT ${CURRENT_PIN} AS pin`

/** Відповідь читача від ролі API в точці збереження: код і текст відмови. */
async function readAs(
  client: pg.Client,
  purpose: ApiRolePurpose,
  claims: Record<string, unknown>
): Promise<Outcome> {
  await client.query("SAVEPOINT read_pin")
  try {
    await asRole(client, purpose, claims)
    const { rows } = await client.query<{ pin: string | null }>(READ)
    return rows[0]!
  } catch (error) {
    if (!(error instanceof pg.DatabaseError) || error.code === undefined)
      throw error
    return { code: error.code, message: error.message }
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT read_pin")
  }
}

describe("the scope pin reader", () => {
  it("reads the pin of the claims under every session role, fail-closed on a bad value, NULL without claims", async () => {
    await withRollback(async (client) => {
      await deployMembership(client)
      // Сесія без claims (налаштування не задане чи порожнє, як після
      // `set_config(…, true)` попередньої транзакції) — `NULL`, не відмова.
      // До точок збереження: після їхнього відкату налаштування вже `''`.
      const unset = await client.query<{ pin: string | null }>(READ)
      await setLocalSetting(client, SESSION_CLAIMS_SETTING, "")
      const empty = await client.query<{ pin: string | null }>(READ)
      expect([unset.rows, empty.rows]).toEqual([
        [{ pin: null }],
        [{ pin: null }],
      ])
      const actual: [string, string, Outcome][] = []
      for (const [label, value] of CASES) {
        actual.push([
          label,
          "user",
          await readAs(client, "user", withPin(claimsFor("user", SUB), value)),
        ])
        actual.push([
          label,
          "anonymous",
          await readAs(
            client,
            "anonymous",
            withPin(claimsFor("anonymous"), value)
          ),
        ])
        const command = await commandAs<{ pin: string | null }>(
          client,
          withPin({ sub: SUB }, value),
          undefined,
          READ
        )
        actual.push([
          label,
          "command",
          "rows" in command
            ? command.rows[0]!
            : { code: command.code, message: command.message },
        ])
      }
      expect(actual).toEqual(
        CASES.flatMap(([label, , expected]) =>
          ["user", "anonymous", "command"].map((role) => [
            label,
            role,
            expected,
          ])
        )
      )
    })
  })
})

// --- Межа тенанта: членство й дослівний вид (Р-F1-3, Р-F1-4) -----------------

/** Id виду, якого проєкт не має: обгортка дає за ним порожню множину. */
const UNKNOWN_KIND = "7c3e1d2a-4b5f-4e6d-8a7b-9c0d1e2f3a4b"

/**
 * Обгортка — поіменна функція платформи для SQL застосунку (Р-F1-10), а id
 * виду — її аргумент: вид членства й невідомий id дають порожню множину
 * (fail-closed) в кожній формі обгортки.
 */
const FOREIGN_KINDS = [
  `${setOf(`SELECT simetra.rights_scope_set('${ORG_KIND}'::uuid)`)} AS org_set`,
  `${setOf(`SELECT simetra.rights_scope_set('${UNKNOWN_KIND}'::uuid)`)} AS unknown_set`,
]

/**
 * Власні виходи джерел межі (И-F1-2) і межа як єдина умова RLS: рядки
 * коренів (лише з роллю).
 */
function boundaryRead(rows: boolean): string {
  return [
    `SELECT ${setOf("SELECT public.org_member_member_scopes()")} AS member_scopes,`,
    `  public.org_member_my_member($1)::text AS my_member_a,`,
    `  public.org_member_my_member($2)::text AS my_member_b,`,
    `  ${setOf(`SELECT simetra.rights_scope_set('${TEAM_KIND}'::uuid)`)} AS team_set,`,
    `  ${FOREIGN_KINDS.join(", ")}`,
    ...(rows
      ? [`, ${setOf("SELECT id FROM public.organization")} AS org_rows`]
      : []),
  ].join("\n")
}

/**
 * Сама функція проєкту, з якою межу без claim звіряє И-F1-10. Кличе її власник
 * з тими самими claims: `EXECUTE` на неї роль запиту не має.
 */
const PROJECT_SET = `SELECT ${setOf("SELECT public.team_ids()")} AS project_set`

type BoundaryOutcome = Record<string, string[] | string | null>

/** Очікуваний вихід за закріпленням: перетин з {pin}, інші види порожні. */
function expectedBoundary(
  seed: PinSeed,
  pin: string | undefined,
  rows: boolean
): BoundaryOutcome {
  const within = (values: string[]) =>
    values.filter((v) => pin === undefined || v === pin).sort()
  const teams = [seed.teamA, seed.teamB].sort()
  return {
    member_scopes: within([seed.a, seed.b]),
    my_member_a: pin === undefined || pin === seed.a ? seed.memberA : null,
    my_member_b: pin === undefined || pin === seed.b ? seed.memberB : null,
    team_set: within(teams),
    // Функцію проєкту закріплення не змінює: межа звужує лише обгорткою.
    project_set: teams,
    org_set: [],
    unknown_set: [],
    ...(rows ? { org_rows: within([seed.a, seed.b]) } : {}),
  }
}

/** Закріплення фікстури: без claim, за A (`org`), за TA (`team`) і за C без членства. */
const pinsOf = (seed: PinSeed): [string, string | undefined][] => [
  ["no pin", undefined],
  ["pinned to org A", seed.a],
  ["pinned to team TA", seed.teamA],
  ["pinned to a scope without membership", randomUUID()],
]

/** Вихід межі під роллю запиту й під `simetra_command` на кожне закріплення. */
async function boundaryOutcomes(
  client: pg.Client,
  seed: PinSeed,
  rows: boolean
): Promise<[string, string, unknown][]> {
  const sql = boundaryRead(rows)
  const params = [seed.a, seed.b]
  const actual: [string, string, unknown][] = []
  for (const [label, pin] of pinsOf(seed)) {
    const claims = withPin(claimsFor("user", seed.user), pin)
    const user = await queryAs<BoundaryOutcome>(
      client,
      "user",
      claims,
      sql,
      params
    )
    const projectSet = async (claims: Record<string, unknown>) =>
      (await queryAsOwner<BoundaryOutcome>(client, claims, PROJECT_SET))[0]
    actual.push([
      label,
      "user",
      "rows" in user
        ? { ...user.rows[0], ...(await projectSet(claims)) }
        : user,
    ])
    const commandClaims = withPin({ sub: seed.user }, pin)
    const command = await commandAs<BoundaryOutcome>(
      client,
      commandClaims,
      undefined,
      sql,
      { params }
    )
    actual.push([
      label,
      "command",
      "rows" in command
        ? { ...command.rows[0], ...(await projectSet(commandClaims)) }
        : command,
    ])
  }
  return actual
}

function expectedOutcomes(
  seed: PinSeed,
  rows: boolean
): [string, string, unknown][] {
  return pinsOf(seed).flatMap(([label, pin]) =>
    ["user", "command"].map((role): [string, string, unknown] => [
      label,
      role,
      expectedBoundary(seed, pin, rows),
    ])
  )
}

describe("the scope pin in the tenant boundary", () => {
  // DB-рівень: перетин дають RLS, `InitPlan` читача й гілки диспетчера на
  // справжньому Postgres — компілятор їх не виконує.
  it("without any Role: the membership functions and the closed verbatim wrapper intersect with the pin", async () => {
    await withRollback(async (client) => {
      const seed = await deployPinDomain(client, "none")
      expect(await boundaryOutcomes(client, seed, false)).toEqual(
        expectedOutcomes(seed, false)
      )
    })
  })

  it("with a Role and no rights catalogs: the membership functions and the closed verbatim wrapper intersect with the pin", async () => {
    await withRollback(async (client) => {
      const seed = await deployPinDomain(client, "role")
      expect(await boundaryOutcomes(client, seed, false)).toEqual(
        expectedOutcomes(seed, false)
      )
    })
  })

  it("with an actor snapshot: the membership functions and the verbatim wrapper intersect with the pin, organization rows narrow to it under the boundary and the pinned rights together, the live branch and the snapshot taken under the pin are pinned", async () => {
    await withRollback(async (client) => {
      const seed = await deployPinDomain(client, "snapshot")
      expect(await boundaryOutcomes(client, seed, true)).toEqual(
        expectedOutcomes(seed, true)
      )
      // Гілка знімка: запис у джерело факту `scopeSets` знімає його з живого
      // тіла під тими самими claims; читання після — з таблиці знімка.
      const snapshotOf = async (pin: string | undefined) =>
        commandSteps(client, withPin({ sub: seed.user }, pin), [
          {
            context: {
              action: "update",
              object: "team_seat",
              root: randomUUID(),
            },
            sql: "UPDATE public.team_seat SET team = team WHERE false",
            asOwner: true,
          },
          {
            sql: `SELECT ${setOf(`SELECT simetra.rights_scope_set('${TEAM_KIND}'::uuid)`)} AS team_set, ${FOREIGN_KINDS.join(", ")}, txid_current_if_assigned() IS NOT NULL AS xid`,
          },
          {
            check: async (owner) =>
              (
                await owner.query<{ taken: string[] }>(
                  `SELECT ${setOf(`SELECT s.scope FROM simetra.rights_tx_scope_sets s WHERE s.xid = txid_current() AND s.scope_kind_id = '${TEAM_KIND}'::uuid`)} AS taken`
                )
              ).rows[0],
          },
        ])
      const teams = [seed.teamA, seed.teamB].sort()
      const taken = (set: string[]) => ({
        completed: [
          { rows: [], rowCount: 0 },
          {
            rows: [{ team_set: set, org_set: [], unknown_set: [], xid: true }],
            rowCount: 1,
          },
          { taken: set },
        ],
      })
      expect([
        await snapshotOf(undefined),
        await snapshotOf(seed.teamA),
        await snapshotOf(seed.a),
      ]).toEqual([taken(teams), taken([seed.teamA]), taken([])])
    })
  })

  // Рядки `organization` під знімком звужують і права (джерела прав теж
  // закріплені), тож без окремої умови межа не доведена. Тестова
  // PERMISSIVE-політика лишає межу виду членства (`member_scopes()`, жива
  // гілка) єдиною умовою RLS — як випадок `team` у `scope-pin-rights`.
  it("with an actor snapshot: the membership-kind boundary alone narrows organization rows to the pin", async () => {
    await withRollback(async (client) => {
      const seed = await deployPinDomain(client, "snapshot")
      const role = testRoleFor("user")!
      const policy = testRoleName("pin_org_read")
      await client.query(
        `CREATE POLICY ${policy} ON public.organization AS PERMISSIVE FOR SELECT TO ${role}, ${PLATFORM_ROLES.command} USING (true)`
      )
      for (const grantee of [role, PLATFORM_ROLES.command]) {
        const { rows } = await client.query<{ granted: boolean }>(
          "SELECT has_table_privilege($1, 'public.organization', 'SELECT') AS granted",
          [grantee]
        )
        if (!rows[0]!.granted)
          await client.query(
            `GRANT SELECT ON public.organization TO ${grantee}`
          )
      }
      const ORGS = `SELECT ${setOf("SELECT o.id FROM public.organization o")} AS orgs`
      const actual: unknown[] = []
      for (const [, pin] of pinsOf(seed)) {
        const user = await queryAs<{ orgs: string[] }>(
          client,
          "user",
          withPin(claimsFor("user", seed.user), pin),
          ORGS
        )
        const command = await commandAs<{ orgs: string[] }>(
          client,
          withPin({ sub: seed.user }, pin),
          undefined,
          ORGS
        )
        actual.push([
          "rows" in user ? user.rows[0]!.orgs : user,
          "rows" in command ? command.rows[0]!.orgs : command,
        ])
      }
      const both = (orgs: string[]) => [[...orgs].sort(), [...orgs].sort()]
      expect(actual).toEqual([
        both([seed.a, seed.b]),
        both([seed.a]),
        both([]),
        both([]),
      ])
    })
  })
})

describe("the verbatim set function itself", () => {
  // DB-рівень: `EXECUTE` тримають ACL функції й типовий грант `PUBLIC`, які
  // знає лише Postgres. З `EXECUTE` роль читала б множину повз закріплення.
  it("no role of the session, nor PUBLIC, has EXECUTE: a direct call is 42501, the wrapper still answers", async () => {
    await withRollback(async (client) => {
      const seed = await deployPinDomain(client, "none")
      const roles = [
        testRoleFor("user"),
        testRoleFor("anonymous"),
        PLATFORM_ROLES.command,
      ]
      const { rows } = await client.query<{ role: string; execute: boolean }>(
        `SELECT r AS role, has_function_privilege(r, 'public.team_ids()', 'EXECUTE') AS execute FROM unnest($1::text[]) WITH ORDINALITY AS t(r, n)
         UNION ALL
         SELECT 'PUBLIC', EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = 'public.team_ids()'::regprocedure AND a.grantee = 0)`,
        [roles]
      )
      expect(rows).toEqual(
        [...roles, "PUBLIC"].map((role) => ({ role, execute: false }))
      )
      const direct = "SELECT public.team_ids()"
      const command = await commandAs(
        client,
        { sub: seed.user },
        undefined,
        direct
      )
      expect([
        await queryAs(client, "user", claimsFor("user", seed.user), direct),
        await queryAs(client, "anonymous", claimsFor("anonymous"), direct),
        "code" in command ? { code: command.code } : command,
      ]).toEqual([{ code: "42501" }, { code: "42501" }, { code: "42501" }])
      // Відмова — саме прямого виклику: обгортка тій самій ролі відповідає.
      const wrapper = `SELECT ${setOf(`SELECT simetra.rights_scope_set('${TEAM_KIND}'::uuid)`)} AS teams`
      expect(
        await queryAs(client, "user", claimsFor("user", seed.user), wrapper)
      ).toEqual({ rows: [{ teams: [seed.teamA, seed.teamB].sort() }] })
    })
  })
})

describe("the closed wrapper in a project without a verbatim kind", () => {
  // Обгортка — поіменна функція платформи для SQL застосунку (Р-F1-10), тож у
  // проєкті з видами скоупу вона є й тоді, коли кожен вид бере множину з
  // членства (`docs/architecture/rights.md` «Політики читання»): вид членства й
  // невідомий id дають порожню множину, а не помилку відсутньої функції.
  // DB-рівень — бо падіння проявилося б лише на застосуванні.
  it("without any Role and only membership kinds: the wrapper exists and gives an empty set for the membership kind and an unknown id", async () => {
    await withRollback(async (client) => {
      await deployMembership(client)
      const user = await signUp(client)
      const org = await organization(client)
      await member(client, org, user)
      const sql = `SELECT ${setOf("SELECT public.org_member_member_scopes()")} AS member_scopes, ${FOREIGN_KINDS.join(", ")}`
      const asUser = await queryAs<BoundaryOutcome>(
        client,
        "user",
        claimsFor("user", user),
        sql
      )
      const asCommand = await commandAs<BoundaryOutcome>(
        client,
        { sub: user },
        undefined,
        sql
      )
      // Множина членства не порожня: порожня обгортка — не наслідок
      // користувача без скоупів.
      const expected = { member_scopes: [org], org_set: [], unknown_set: [] }
      expect([asUser, asCommand]).toEqual([
        { rows: [expected] },
        { rows: [expected] },
      ])
    })
  })
})
