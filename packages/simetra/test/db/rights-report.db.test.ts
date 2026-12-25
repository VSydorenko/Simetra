import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type pg from "pg"
import {
  COMMAND_SETTING,
  PLATFORM_ROLES,
  SESSION_CLAIMS_SETTING,
} from "simetra/model"
import {
  GLOBAL_ADMIN_ID,
  ORG_ADMIN_ID,
  ORG_KIND_ID,
  RIGHTS_ADMIN_ID,
  TASK_VIEWER_ID,
  adminRoles,
  compileRights,
  policyDomain,
  writeRoles,
} from "../../src/compiler/__tests__/fixtures/rights"
import {
  PLATFORM_USER_ID,
  REPORT_ALL_ID,
  REPORT_DENIED_ID,
  REPORT_READER_ID,
  REPORT_USER_ID,
  reportRoles,
  rightsReports,
} from "../../src/compiler/__tests__/fixtures/rights-report"
import { SNAPSHOT_TABLES } from "../../src/compiler/rights/actor-snapshot"
import { signUp } from "./auth"
import { asRole, commandAs, queryAs, setLocalSetting } from "./connection"
import {
  type Delta,
  type Seed,
  actorClaims,
  assignmentRow,
  deploy,
  describeTransaction,
  inMaintenance,
  insert,
  insertOrphan,
  orgDeltaRow,
  principalsLayer,
  profileLayer,
  serviceUser,
} from "./rights-seed"

/**
 * Право `use` звіту (спека звітів §6): об'єкт має мітку, але не має таблиці.
 * DB-рівень: факти рахує Postgres з рядків призначень і дельт — живих і зі
 * знімка транзакції, а ескалацію судить тригер на COMMIT.
 */

const HOURS = "hours_report"
const PLATFORM = "platform_report"
const ZERO = "00000000-0000-0000-0000-000000000000"

/**
 * Що має користувач: скоупи з `use` скоупленого звіту, `use` нескоупленого і
 * `read` задач — доказ, що роль без `use` діє.
 */
interface Facts {
  hours: string[]
  platform: boolean
  task: boolean
}

const EXPECTED: Record<string, Facts> = {
  user: { hours: ["A"], platform: false, task: false },
  both: { hours: ["A", "B"], platform: false, task: false },
  service: { hours: ["A"], platform: false, task: false },
  all: { hours: ["A"], platform: false, task: true },
  denied: { hours: [], platform: false, task: true },
  reader: { hours: [], platform: false, task: true },
  full: { hours: ["A"], platform: false, task: true },
  admin: { hours: [], platform: false, task: true },
  useAdmin: { hours: ["A"], platform: false, task: true },
  bAdmin: { hours: [], platform: false, task: true },
  global: { hours: [], platform: true, task: false },
  globalFull: { hours: [], platform: true, task: false },
  target: { hours: [], platform: false, task: false },
}

const ASSIGNED: [user: string, org: string, archetype: string][] = [
  ["user", "A", REPORT_USER_ID],
  ["both", "A", REPORT_USER_ID],
  ["both", "B", REPORT_USER_ID],
  ["service", "A", REPORT_USER_ID],
  ["all", "A", REPORT_ALL_ID],
  ["denied", "A", REPORT_DENIED_ID],
  ["reader", "A", REPORT_READER_ID],
  ["full", "A", ORG_ADMIN_ID],
  ["admin", "A", RIGHTS_ADMIN_ID],
  ["useAdmin", "A", RIGHTS_ADMIN_ID],
  ["useAdmin", "A", REPORT_USER_ID],
  ["bAdmin", "B", RIGHTS_ADMIN_ID],
]

type Mode = "live" | "snapshot" | "emptied snapshot"

describe("the right to use a report", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = (name: string) => {
    const id = ids[name]
    // Невідомий ключ дав би `NULL` і порожню відповідь без причини.
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  /** Рядок членства `user` в `org`, як його пише власник поза командою. */
  const memberRow = (user: string, org: string) => ({
    id: key(`${user}@${org}`),
    org_id: key(org),
    user_id: key(user),
  })
  const nameOf = (id: string) =>
    Object.keys(ids).find((name) => ids[name] === id) ?? id
  const savepoint = async <T>(body: (client: pg.Client) => Promise<T>) => {
    const client = tx.client()
    await client.query("SAVEPOINT report_case")
    try {
      return await body(client)
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT report_case")
      await client.query("RELEASE SAVEPOINT report_case")
    }
  }

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(
        writeRoles(),
        adminRoles(),
        rightsReports(),
        reportRoles(),
        profileLayer(),
        principalsLayer()
      )
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    // Призначення кейсів ескалації йде напряму, а не ядром: суд той самий.
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${PLATFORM_ROLES.command}`
    )
    for (const org of ["A", "B"]) {
      ids[org] = randomUUID()
      await insert(client, "organization", { id: key(org) })
    }
    ids["service@A"] = randomUUID()
    for (const user of Object.keys(EXPECTED))
      ids[user] =
        user === "service"
          ? await serviceUser(client, "machine", {
              kind: ORG_KIND_ID,
              scope: key("A"),
              member: key("service@A"),
            })
          : await signUp(client)
    const join = async (user: string, org: string) => {
      const member = `${user}@${org}`
      ids[member] ??= randomUUID()
      // Рядок членства службового користувача пише лише обслуговування.
      await inMaintenance(client, () =>
        insert(client, "org_member", memberRow(user, org))
      )
    }
    const joined = new Set(ASSIGNED.map(([user, org]) => `${user}@${org}`))
    // `all` у B — учасник без ролі: `rights_who` у B його не називає, хоч
    // `use` в A він має.
    for (const member of [...joined, "target@A", "all@B"]) {
      const [user, org] = member.split("@")
      await join(user!, org!)
    }
    for (const [user, org, archetype] of ASSIGNED)
      await insert(client, "org_role_assignments", {
        org_id: key(org),
        ...assignmentRow(key(`${user}@${org}`), { archetype }),
      })
    for (const [user, archetype] of [
      ["global", PLATFORM_USER_ID],
      ["globalFull", GLOBAL_ADMIN_ID],
    ] as const)
      await insert(
        client,
        "global_role_assignments",
        assignmentRow(key(user), { archetype })
      )
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)

  afterAll(() => tx.close())

  /** Факти користувача від ролі запиту чи команд у вказаному стані знімка. */
  const factsOf = (user: string, role: "user" | "command", mode: Mode) =>
    savepoint(async (client) => {
      const claims = actorClaims(key(user))
      await setLocalSetting(
        client,
        SESSION_CLAIMS_SETTING,
        JSON.stringify(claims)
      )
      if (mode !== "live") {
        await setLocalSetting(
          client,
          COMMAND_SETTING,
          JSON.stringify({
            action: "update",
            object: "users",
            root: randomUUID(),
          })
        )
        // Тригер оператора бере знімок і на нулі рядків.
        await client.query("UPDATE public.users SET id = id WHERE false")
      }
      const { rows: taken } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM simetra.${SNAPSHOT_TABLES.header.name} WHERE xid = txid_current() AND fact = 'rights'`
      )
      expect(taken[0]!.n, "the rights snapshot is taken").toBe(
        mode === "live" ? 0 : 1
      )
      if (mode === "emptied snapshot")
        await client.query(
          `DELETE FROM simetra.${SNAPSHOT_TABLES.typed.name} WHERE xid = txid_current()`
        )
      if (role === "user") await asRole(client, "user", claims)
      else await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
      const { rows } = await client.query<{
        any_hours: string[]
        any_platform: string[]
        mine: [string, string, string, string | null][]
        has_hours: boolean
        platform: boolean
        task: boolean
      }>(
        `SELECT ARRAY(SELECT s::text FROM simetra.rights_any('use', '${HOURS}') s) AS any_hours,
           ARRAY(SELECT s::text FROM simetra.rights_any('use', '${PLATFORM}') s) AS any_platform,
           (SELECT coalesce(json_agg(json_build_array(m.object, m.action, m.extent, m.scope)), '[]')
              FROM simetra.rights_mine() m WHERE m.object IN ('${HOURS}', '${PLATFORM}')) AS mine,
           simetra.has_right('use', '${HOURS}', 'any', NULL::uuid) AS has_hours,
           simetra.has_right('use', '${PLATFORM}', 'any', NULL::uuid) AS platform,
           simetra.has_right('read', 'task', 'any', NULL::uuid) AS task`
      )
      const row = rows[0]!
      const hours = row.any_hours.map(nameOf).sort()
      // Усі функції фактів відповідають однаково: рядки `rights_mine` — рівно
      // ті самі скоупи, а нескоуплений звіт скоупу не має.
      expect(row.any_platform).toEqual([])
      expect(row.has_hours).toBe(hours.length > 0)
      expect(
        row.mine
          .map(([object, action, extent, scope]) =>
            [object, action, extent, scope && nameOf(scope)].join("|")
          )
          .sort()
      ).toEqual([
        ...hours.map((org) => `${HOURS}|use|any|${org}`),
        ...(row.platform ? [`${PLATFORM}|use|any|`] : []),
      ])
      return { hours, platform: row.platform, task: row.task }
    })

  it.each([
    ["user", "live"],
    ["command", "live"],
    ["user", "snapshot"],
    ["command", "snapshot"],
  ] as const)("facts under the %s role, %s", async (role, mode) => {
    const actual: Record<string, Facts> = {}
    for (const user of Object.keys(EXPECTED))
      actual[user] = await factsOf(user, role, mode)
    expect(actual).toEqual(EXPECTED)
  })

  it("the snapshot answers from its own rows, not from the live tables", async () => {
    expect(await factsOf("user", "command", "snapshot")).toEqual(EXPECTED.user)
    expect(await factsOf("user", "command", "emptied snapshot")).toEqual({
      hours: [],
      platform: false,
      task: false,
    })
  })

  // Довідники платформи судить правило запису, а не фільтр у фактах
  // (`docs/architecture/rights-administration.md` «Прийняті джерела: що
  // запобіжник не бачить», абзац про `serviceLevelFilter`; саме правило —
  // «Ролі, дельти й рядки членства»): рядка в чужому скоупі службовий
  // користувач не дістає.
  it("a service user keeps use in its own scope only", async () => {
    ids["service@B"] = randomUUID()
    ids["user@B"] = randomUUID()
    const grantInB = (client: pg.Client, user: string) =>
      insert(client, "org_role_assignments", {
        org_id: key("B"),
        ...assignmentRow(key(`${user}@B`), { archetype: REPORT_USER_ID }),
      })
    // Без правила рядок відкрив би B: режим обслуговування його знімає.
    await savepoint(async (client) => {
      await inMaintenance(client, () =>
        insert(client, "org_member", memberRow("service", "B"))
      )
      await grantInB(client, "service")
      expect((await factsOf("service", "user", "live")).hours).toEqual([
        "A",
        "B",
      ])
    })
    // Той самий запис для людини проходить, тож відмовляє саме правило.
    await savepoint(async (client) => {
      await insert(client, "org_member", memberRow("user", "B"))
      await grantInB(client, "user")
      expect((await factsOf("user", "user", "live")).hours).toEqual(["A", "B"])
    })
    await savepoint(async (client) => {
      await expect(
        insert(client, "org_member", memberRow("service", "B"))
      ).rejects.toMatchObject({ code: "42501", detail: "effect" })
    })
  })

  // Кейс 15 спеки звітів §5.7. Роль і дельта пишуться в кейсі: домен дельти
  // судить COMMIT, і відмова має належати саме цьому кейсу.
  it.each<[string, string, Delta, string[], string[]]>([
    [
      "a delta gives use",
      TASK_VIEWER_ID,
      ["allow", HOURS, "use", "any"],
      [],
      ["A"],
    ],
    [
      "a delta takes use away",
      REPORT_ALL_ID,
      ["deny", HOURS, "use", "any"],
      ["A"],
      [],
    ],
  ])("%s", async (_, archetype, delta, before, after) => {
    const holding = (deltas: Delta[]) =>
      savepoint(async (client) => {
        const role = randomUUID()
        await insert(client, "org_roles", {
          id: role,
          org_id: key("A"),
          archetype,
        })
        for (const [i, d] of deltas.entries())
          await insert(
            client,
            "org_roles_delta",
            orgDeltaRow(key("A"), role, i + 1, d)
          )
        await insert(client, "org_role_assignments", {
          org_id: key("A"),
          ...assignmentRow(key("target@A"), { customRole: role }),
        })
        await client.query("SET CONSTRAINTS ALL IMMEDIATE")
        await client.query("SET CONSTRAINTS ALL DEFERRED")
        return [
          await factsOf("target", "user", "live"),
          await factsOf("target", "user", "snapshot"),
        ]
      })
    const both = (hours: string[]) => {
      const facts = { hours, platform: false, task: true }
      return [facts, facts]
    }
    expect(await holding([])).toEqual(both(before))
    expect(await holding([delta])).toEqual(both(after))
  })

  /** Призначення ролі учаснику `target` від імені `actor`, до суду COMMIT. */
  const assign = (
    actor: string,
    role: { archetype: string } | { custom: string }
  ) => {
    const id = randomUUID()
    const [column, value] =
      "archetype" in role
        ? ["archetype", role.archetype]
        : ["custom_role", role.custom]
    return commandAs(
      tx.client(),
      actorClaims(key(actor)),
      { action: "administerRights", object: "org_role_assignments", root: id },
      `INSERT INTO public.org_role_assignments (id, org_id, subject, ${column}) VALUES ($1, $2, $3, $4)`,
      {
        params: [id, key("A"), key("target@A"), value],
        after: "SET CONSTRAINTS ALL IMMEDIATE",
      }
    )
  }
  const ESCALATION = { code: "42501", detail: "escalation" }

  it("an administrator without use cannot assign a role that has it", async () => {
    // Решту прав адміністратор призначає, тож відмова — саме про `use`.
    expect(await assign("admin", { archetype: TASK_VIEWER_ID })).toHaveProperty(
      "rows"
    )
    expect(await assign("admin", { archetype: REPORT_USER_ID })).toMatchObject(
      ESCALATION
    )
    expect(
      await assign("useAdmin", { archetype: REPORT_USER_ID })
    ).toHaveProperty("rows")
  })

  it("an administrator without use cannot assign a custom role whose delta gives it", async () => {
    await savepoint(async (client) => {
      const role = randomUUID()
      // Роль з попередньої транзакції: судиться лише призначення.
      await insertOrphan(client, "org_roles", {
        id: role,
        org_id: key("A"),
        archetype: TASK_VIEWER_ID,
      })
      expect(await assign("admin", { custom: role })).toHaveProperty("rows")
      await insertOrphan(
        client,
        "org_roles_delta",
        orgDeltaRow(key("A"), role, 1, ["allow", HOURS, "use", "any"])
      )
      expect(await assign("admin", { custom: role })).toMatchObject(ESCALATION)
      expect(await assign("useAdmin", { custom: role })).toHaveProperty("rows")
    })
  })

  it("rights_who names exactly the users with use at the level of the request", async () => {
    const who = async (
      caller: string,
      label: string,
      kind: string,
      scope: string
    ) => {
      const result = await queryAs<{ user_id: string | null }>(
        tx.client(),
        "user",
        actorClaims(key(caller)),
        "SELECT * FROM simetra.rights_who('use', $1, $2, $3)",
        [label, kind, scope]
      )
      if (!("rows" in result)) return result
      return [
        ...new Set(result.rows.map((r) => r.user_id && nameOf(r.user_id))),
      ].sort()
    }
    const holders = (has: (facts: Facts) => boolean) =>
      Object.keys(EXPECTED)
        .filter((user) => has(EXPECTED[user]!))
        .sort()
    for (const [caller, org] of [
      ["admin", "A"],
      ["bAdmin", "B"],
    ] as const) {
      const expected = holders((f) => f.hours.includes(org))
      expect(expected).not.toEqual([])
      expect(await who(caller, HOURS, ORG_KIND_ID, key(org)), org).toEqual(
        expected
      )
    }
    expect(await who("globalFull", PLATFORM, ZERO, ZERO)).toEqual([
      "global",
      "globalFull",
    ])
  })
})
