import { randomUUID } from "node:crypto"
import pg from "pg"
import { compile } from "simetra/compiler"
import { SESSION_CLAIMS_SETTING, type ApiRolePurpose } from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  grant,
  objects,
  role,
  systemCatalog,
} from "../../src/compiler/__tests__/fixtures/rights"
import {
  SCOPE_FUNCTIONS_FILE,
  attribute,
  catalog,
  expectClean,
  metaFiles,
  project,
  uuid,
} from "../../src/compiler/__tests__/helpers"
import { pinnedSettingsClause } from "../../src/compiler/sql/head-settings"
import { CURRENT_PIN } from "../../src/compiler/platform/names"
import { signUp } from "./auth"
import {
  asRole,
  claimsFor,
  commandAs,
  commandSteps,
  queryAs,
  setLocalSetting,
  withRollback,
} from "./connection"
import { deployMembership, member, organization } from "./membership.support"
import { testProvider } from "./profile"
import { assignmentRow, deploy, insert } from "./rights-seed"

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

const withPin = (claims: Record<string, unknown>, value: unknown) =>
  value === undefined ? claims : { ...claims, pin: value }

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

const ORG_KIND = uuid(80)
const TEAM_KIND = uuid(90)
const READER_ID = uuid(94)

/**
 * Рівень прав фікстури межі: `none` — без жодної `Role` (функцій прав немає,
 * обгортку дослівного виду дає генератор членства); `role` — роль кожного
 * користувача без довідників прав (функції прав є, знімка немає);
 * `snapshot` — глобальні довідники прав і глобальна роль читання коренів, тож
 * є знімок актора, обгортка — диспетчер, а рядки читаються.
 */
type PinRights = "none" | "role" | "snapshot"

/**
 * Вид `org` з функцією членства й вид `team` з дослівною функцією над
 * `TeamSeat`. Роль читання коренів — глобальна: глобальний рівень поза
 * закріпленням (Р-F1-7), тож рядки скоуплених довідників обмежує лише межа
 * тенанта, і право її не маскує.
 */
function pinDomain(rights: PinRights): Map<string, string> {
  const users = { kind: "Catalog", name: "Users" }
  const files = metaFiles({
    "project.meta.json": project({
      database: { provider: testProvider() },
      scopeKinds: [
        {
          id: ORG_KIND,
          name: "org",
          physicalName: "org_id",
          root: { object: { kind: "Catalog", name: "Organization" } },
          setFunction: "membership",
        },
        {
          id: TEAM_KIND,
          name: "team",
          physicalName: "team_id",
          root: { object: { kind: "Catalog", name: "Team" } },
          setFunction: { schema: "public", name: "team_ids" },
        },
      ],
    }),
    "catalogs/Organization/Organization.meta.json": catalog("Organization", {
      scope: "org",
    }),
    "catalogs/Team/Team.meta.json": catalog("Team", { scope: "team" }),
    "catalogs/Users/Users.meta.json": catalog("Users", {
      role: "users",
      scope: "none",
    }),
    "catalogs/OrgMember/OrgMember.meta.json": catalog("OrgMember", {
      scope: "org",
      membership: { user: "user" },
      attributes: [
        attribute("user", { physicalName: "user_id", type: "Ref", ref: users }),
      ],
    }),
    "catalogs/TeamSeat/TeamSeat.meta.json": catalog("TeamSeat", {
      scope: "none",
      ownership: ["user"],
      attributes: [
        attribute("user", { physicalName: "user_id", type: "Ref", ref: users }),
        attribute("team", { physicalName: "team", type: "UUID" }),
      ],
    }),
    ...(rights === "role"
      ? {
          "roles/SeatReader/SeatReader.meta.json": role(
            uuid(91),
            "SeatReader",
            "everyUser",
            {
              grants: [
                grant(objects(["Catalog", "TeamSeat"]), ["read"], "own"),
              ],
            }
          ),
        }
      : {}),
    ...(rights === "snapshot"
      ? {
          "catalogs/OrgRoles/OrgRoles.meta.json": systemCatalog(
            uuid(92),
            "OrgRoles",
            "org_roles",
            "rightsRoles",
            "org"
          ),
          "catalogs/OrgRoleAssignments/OrgRoleAssignments.meta.json":
            systemCatalog(
              uuid(93),
              "OrgRoleAssignments",
              "org_role_assignments",
              "roleAssignments",
              "org"
            ),
          "roles/OrgReader/OrgReader.meta.json": role(
            READER_ID,
            "OrgReader",
            { scopeKind: "org" },
            {
              grants: [
                grant(objects(["Catalog", "Organization"]), ["read"], "any"),
              ],
            }
          ),
        }
      : {}),
  })
  files.set(
    SCOPE_FUNCTIONS_FILE,
    `CREATE FUNCTION public.team_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT s.team FROM public.team_seat s WHERE s.user_id = (SELECT simetra.current_user_id()) $$;`
  )
  return files
}

/** Ключі засіву фікстури межі. */
interface PinSeed {
  user: string
  a: string
  b: string
  memberA: string
  memberB: string
  teamA: string
  teamB: string
}

/**
 * Користувач — учасник `org` A і B та місця в командах TA і TB; скоупу C
 * (закріплення без членства) у базі немає.
 */
async function deployPinDomain(
  client: pg.Client,
  rights: PinRights
): Promise<PinSeed> {
  const result = await compile(pinDomain(rights))
  expectClean(result, { allow: ["rights.scope-kind-unread"] })
  const model = result.model!
  expect(model.contracts.roles.length > 0).toBe(rights !== "none")
  expect(model.contracts.rightsCatalogs.length > 0).toBe(rights === "snapshot")
  await deploy(client, model)
  const user = await signUp(client)
  const a = await organization(client)
  const b = await organization(client)
  const team = async () => {
    const id = randomUUID()
    await client.query(
      "INSERT INTO public.team (id, description) VALUES ($1, 'Team')",
      [id]
    )
    await client.query(
      "INSERT INTO public.team_seat (id, description, user_id, team) VALUES (gen_random_uuid(), 'Seat', $1, $2)",
      [user, id]
    )
    return id
  }
  const seed = {
    user,
    a,
    b,
    memberA: await member(client, a, user),
    memberB: await member(client, b, user),
    teamA: await team(),
    teamB: await team(),
  }
  // Роль читання коренів `org` в A і B: права рівня скоупу ще не закріплені
  // (задача 3), тож рядки коренів звужує лише межа тенанта.
  if (rights === "snapshot")
    for (const [org, holder] of [
      [a, seed.memberA],
      [b, seed.memberB],
    ] as const)
      await insert(client, "org_role_assignments", {
        org_id: org,
        ...assignmentRow(holder, { archetype: READER_ID }),
      })
  return seed
}

/** Множина — текстом у порядку байтів, як `sort()` JS. */
const setOf = (query: string) =>
  `ARRAY(SELECT x::text FROM (${query}) AS q(x) ORDER BY x::text COLLATE "C")`

/**
 * Власні виходи джерел межі (И-F1-2) і межа як єдина умова RLS: рядки
 * коренів (лише з роллю). `project_set` — сама функція проєкту, з якою межу
 * без claim звіряє И-F1-10.
 */
function boundaryRead(rows: boolean): string {
  return [
    `SELECT ${setOf("SELECT public.org_member_member_scopes()")} AS member_scopes,`,
    `  public.org_member_my_member($1)::text AS my_member_a,`,
    `  public.org_member_my_member($2)::text AS my_member_b,`,
    `  ${setOf(`SELECT simetra.rights_scope_set('${TEAM_KIND}'::uuid)`)} AS team_set,`,
    `  ${setOf("SELECT public.team_ids()")} AS project_set`,
    ...(rows
      ? [`, ${setOf("SELECT id FROM public.organization")} AS org_rows`]
      : []),
  ].join("\n")
}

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
    actual.push([label, "user", "rows" in user ? user.rows[0] : user])
    const command = await commandAs<BoundaryOutcome>(
      client,
      withPin({ sub: seed.user }, pin),
      undefined,
      sql,
      { params }
    )
    actual.push([
      label,
      "command",
      "rows" in command ? command.rows[0] : command,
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

  it("with an actor snapshot: the boundary alone narrows the rows, the live branch and the snapshot taken under the pin are pinned", async () => {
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
            sql: `SELECT ${setOf(`SELECT simetra.rights_scope_set('${TEAM_KIND}'::uuid)`)} AS team_set, txid_current_if_assigned() IS NOT NULL AS xid`,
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
          { rows: [{ team_set: set, xid: true }], rowCount: 1 },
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
})
