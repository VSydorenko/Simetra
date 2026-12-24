import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type pg from "pg"
import type { CompiledModel } from "simetra/compiler"
import {
  COMMAND_SETTING,
  PLATFORM_ROLES,
  SESSION_CLAIMS_SETTING,
} from "simetra/model"
import { accessPolicyNames } from "../../src/compiler/access-units"
import {
  BULLETIN_TABLE,
  EVERYONE_ID,
  GLOBAL_ADMIN_ID,
  ORG_ADMIN_ID,
  ORG_KIND_ID,
  ORG_MEMBER_ROLE_ID,
  PROJECT_LEAD_ID,
  PROJECT_READER_ID,
  RIGHTS_ADMIN_ID,
  RIGHTS_ONLY_ADMIN_ID,
  ROLE_FILE,
  TASK_VIEWER_ID,
  TEAM_KIND_ID,
  TEAM_RIGHTS_ADMIN_ID,
  adminRoles,
  analysisRoles,
  compileRights,
  policyDomain,
  role,
  secondScopeKind,
  signalTopicDomain,
  singleTenantRights,
  writeRoles,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import {
  commandSteps,
  queryAs,
  queryAsOwner,
  type CommandStep,
  restoreOwnerRole,
  setLocalSetting,
  claimsFor,
} from "./connection"
import {
  type Assignment,
  type Delta,
  type Seed,
  actorClaims,
  assignmentRow,
  deploy,
  describeTransaction,
  inMaintenance,
  insert,
  orgDeltaRow,
  principalsLayer,
  profileLayer,
  serviceUser,
} from "./rights-seed"

/**
 * Функції аналізу прав (`docs/architecture/rights-administration.md`
 * «Аналіз прав») на живих призначеннях, дельтах і рядках: що вони повернуть під
 * роллю запиту користувача і чи пояснення видимості збігається з тим, що
 * пропускає RLS, — вирішує Postgres; компілятор бачить лише текст. Одне
 * розгортання на опис; кейси, що пишуть, відкочують свою точку збереження.
 */

const ZERO = "00000000-0000-0000-0000-000000000000"

/**
 * Звірка пояснення з RLS — десятки запитів на користувача й рядок. Типові 5 с
 * на кейс під навантаженням спільного стеку не вистачає, а кейс, що впав за
 * часом, лишає свої запити на спільному клієнті опису й ламає наступний кейс.
 */
const EQUIVALENCE_TIMEOUT = 30_000

/** Рядок `rights_explain`. */
interface Explained {
  row: string
  policy: string
  kind: "permissive" | "restrictive"
  extent: string | null
  has_right: boolean | null
  carrier_match: boolean | null
  roles: string[]
}

/**
 * Правило видимості (`docs/architecture/rights.md` «Функції прав»): кожен
 * `restrictive` рядок має `carrier_match` (AND) і хоч один `permissive` —
 * `has_right AND carrier_match` (OR). Порожнє пояснення — «не видно».
 */
const visible = (rows: readonly Explained[]) =>
  rows
    .filter((r) => r.kind === "restrictive")
    .every((r) => r.carrier_match === true) &&
  rows.some(
    (r) =>
      r.kind === "permissive" &&
      r.has_right === true &&
      r.carrier_match === true
  )

/**
 * Службові користувачі (спека М9 §5.2): факт рівня A (`sOn`), факт рівня B з
 * рядком учасника й в A (`sOff`), глобальний факт з рядком учасника в A
 * (`sG`). Рядки учасників поза рівнем факту — риштування режиму
 * обслуговування: правило членства інакше їх не пропустило б.
 */
const SERVICE = ["sOn", "sOff", "sG"] as const

/** Ключі засіву: користувачі (без `@`), учасники `користувач@скоуп`, рядки. */
const USERS = [
  "admin",
  "bAdmin",
  "blind",
  "m1",
  "m2",
  "m3",
  "m4",
  "m5",
  "m6",
  "u8",
  "g",
  "tAdmin",
  "u9",
  ...SERVICE,
] as const

/** Задачі засіву: ключ, організація, виконавець, проєкт, регіон. */
const TASKS = [
  ["t1", "A", "m1@A", "P1", "r2"],
  ["t2", "A", "m2@A", "P2", "r2"],
  ["t3", "A", "m3@A", "P2", "r2"],
  ["t4", "A", "m1@A", "P2", "r1"],
  ["tB", "B", "m5@B", null, "rB"],
] as const
const TASKS_A = TASKS.filter(([, org]) => org === "A").map(([key]) => key)

/**
 * Організації A і B, команда `T` з id організації A
 * (`docs/architecture/rights.md` «Функції прав»). Учасники A: admin
 * (`RightsAdmin`), blind (`RightsOnlyAdmin` — адміністрування без `read` на
 * задачах), m1 і u8 (`OrgMember`), m2 (кастомна роль на `OrgMember`: `deny
 * read@any` і `allow update@own` на задачах — лише власні), m3 (лише `deny
 * read@any` і регіон r1 — власні й вимір), m4 (лише `ProjectReader` на P1 —
 * контейнер), m6 (без ролей в A, `OrgMember` у B), g (без ролей в A, глобальна
 * `GlobalAdmin`). Учасники B: bAdmin (`RightsAdmin`), m5 (`OrgMember`).
 * Команда: tAdmin (`TeamRightsAdmin`) і u8, чий id учасника команди дорівнює id
 * учасника A. u9 без членства. ab — адміністратор прав A і водночас `OrgMember`
 * у B: бачить рядки B, але адмініструє лише A (гейт пояснення за скоупом
 * рядка). Функцій множини дослівно засів не має: `carrier_match` ніде не
 * `NULL`.
 */
async function seed(client: pg.Client): Promise<Seed> {
  const ids: Seed = {}
  const create = async (
    key: string,
    table: string,
    values: Record<string, unknown> = {}
  ) => {
    ids[key] ??= randomUUID()
    await insert(client, table, { id: ids[key], ...values })
  }
  const assign = (member: string, a: Assignment) =>
    insert(client, "org_role_assignments", {
      org_id: ids[member.split("@")[1]!],
      ...assignmentRow(ids[member]!, a),
    })
  const customRole = async (key: string, deltas: Delta[]) => {
    await create(key, "org_roles", {
      org_id: ids.A,
      archetype: ORG_MEMBER_ROLE_ID,
    })
    for (const [i, delta] of deltas.entries())
      await insert(
        client,
        "org_roles_delta",
        orgDeltaRow(ids.A!, ids[key]!, i + 1, delta)
      )
  }

  const humans = USERS.filter(
    (user) => !(SERVICE as readonly string[]).includes(user)
  )
  for (const user of [...humans, "ab"]) ids[user] = await signUp(client)
  await create("A", "organization")
  await create("B", "organization")
  /** Учасник `user@org` службового — у режимі обслуговування. */
  const serviceMember = async (user: string, org: string) => {
    ids[`${user}@${org}`] ??= randomUUID()
    await inMaintenance(client, () =>
      insert(client, "org_member", {
        id: ids[`${user}@${org}`],
        org_id: ids[org],
        user_id: ids[user],
      })
    )
  }
  for (const [user, kind, org] of [
    ["sOn", "machine", "A"],
    ["sOff", "machine", "B"],
    ["sG", "system", undefined],
  ] as const) {
    if (org !== undefined) ids[`${user}@${org}`] = randomUUID()
    ids[user] = await serviceUser(
      client,
      kind,
      org === undefined
        ? "global"
        : {
            kind: ORG_KIND_ID,
            scope: ids[org]!,
            member: ids[`${user}@${org}`]!,
          }
    )
  }
  await serviceMember("sOn", "A")
  await serviceMember("sOff", "B")
  await serviceMember("sOff", "A")
  await serviceMember("sG", "A")
  await create("P1", "project", { org_id: ids.A })
  await create("P2", "project", { org_id: ids.A })
  await create("r1", "region", { org_id: ids.A })
  await create("r2", "region", { org_id: ids.A })
  await create("rB", "region", { org_id: ids.B })
  for (const [user, org] of [
    ["admin", "A"],
    ["blind", "A"],
    ["m1", "A"],
    ["m2", "A"],
    ["m3", "A"],
    ["m4", "A"],
    ["m6", "A"],
    ["u8", "A"],
    ["g", "A"],
    ["ab", "A"],
    ["ab", "B"],
    ["bAdmin", "B"],
    ["m5", "B"],
    ["m6", "B"],
  ] as const)
    await create(`${user}@${org}`, "org_member", {
      org_id: ids[org],
      user_id: ids[user],
    })

  await customRole("custom", [
    ["deny", "task", "read", "any"],
    ["allow", "task", "update", "own"],
  ])
  await customRole("denyRead", [["deny", "task", "read", "any"]])
  await assign("admin@A", { archetype: RIGHTS_ADMIN_ID })
  await assign("blind@A", { archetype: RIGHTS_ONLY_ADMIN_ID })
  await assign("m1@A", { archetype: ORG_MEMBER_ROLE_ID })
  await assign("u8@A", { archetype: ORG_MEMBER_ROLE_ID })
  await assign("m2@A", { customRole: ids.custom })
  await assign("m3@A", { customRole: ids.denyRead })
  await assign("m4@A", { archetype: PROJECT_READER_ID, container: ids.P1 })
  await assign("ab@A", { archetype: RIGHTS_ADMIN_ID })
  await assign("ab@B", { archetype: ORG_MEMBER_ROLE_ID })
  await assign("bAdmin@B", { archetype: RIGHTS_ADMIN_ID })
  await assign("m5@B", { archetype: ORG_MEMBER_ROLE_ID })
  await assign("m6@B", { archetype: ORG_MEMBER_ROLE_ID })
  await insert(
    client,
    "global_role_assignments",
    assignmentRow(ids.g!, { archetype: GLOBAL_ADMIN_ID })
  )
  await insert(client, "member_region", {
    org_id: ids.A,
    member_id: ids["m3@A"],
    region_id: ids.r1,
  })

  // Корінь команди з id організації A, учасник команди u8 — з id
  // учасника A: лише вид скоупу розрізняє запити (`docs/architecture/rights.md`
  // «Функції прав»).
  await insert(client, "team", { id: ids.A })
  ids["u8@T"] = ids["u8@A"]!
  for (const user of ["tAdmin", "u8"])
    await create(`${user}@T`, "team_member", {
      team_id: ids.A,
      user_id: ids[user],
    })
  await insert(client, "team_role_assignments", {
    team_id: ids.A,
    ...assignmentRow(ids["tAdmin@T"]!, { archetype: TEAM_RIGHTS_ADMIN_ID }),
  })

  const now = new Date()
  for (const [key, org, assignee, project, region] of TASKS)
    await create(key, "task", {
      org_id: ids[org],
      date: now,
      assignee_id: ids[assignee],
      project_id: project === null ? null : ids[project],
      region_id: ids[region],
    })
  await create("b1", BULLETIN_TABLE, { org_id: ids.A, text: "note" })
  return ids
}

/**
 * Запити аналізу від імені користувача засіву й звірка пояснення з RLS —
 * спільні для описів файлу; `key` — id ключа засіву опису.
 */
function analysisQueries(
  tx: ReturnType<typeof describeTransaction>,
  key: (name: string) => string
) {
  /** Рядки запиту під роллю запиту користувача від імені `user`. */
  const as = async <T extends pg.QueryResultRow>(
    user: string,
    sql: string,
    params: unknown[] = []
  ): Promise<T[]> => {
    const result = await queryAs<T>(
      tx.client(),
      "user",
      actorClaims(key(user)),
      sql,
      params
    )
    if (!("rows" in result)) throw new Error(`${user}: ${result.code}`)
    return result.rows
  }

  /** Пояснення рядків `rows` об'єкта `object` для `subject` від імені `caller`. */
  const explain = (
    caller: string,
    object: string,
    rows: readonly string[],
    subject: string
  ) =>
    as<Explained>(
      caller,
      "SELECT r.id::text AS row, e.* FROM unnest($1::uuid[]) AS r(id) CROSS JOIN LATERAL simetra.rights_explain($2, r.id, $3) e",
      [rows, object, subject]
    )

  /** Які з рядків `rows` таблиці `table` бачить `user` під роллю запиту. */
  const seenBy = async (user: string, table: string, rows: readonly string[]) =>
    new Set(
      (
        await as<{ id: string }>(
          user,
          `SELECT id::text AS id FROM public.${table} WHERE id = ANY ($1::uuid[])`,
          [rows]
        )
      ).map((r) => r.id)
    )

  /**
   * Еквівалентність пояснення й RLS: для кожного `u` з `users` і рядка
   * `rows`, який бачить `caller`, правило видимості над
   * `rights_explain(…, u)` ⇔ рядок видно `u` під роллю запиту; рядок, якого
   * `caller` не бачить, пояснення не має
   * (`docs/architecture/rights-administration.md` «Аналіз прав»). Повертає
   * кількість непорожніх пояснень. Межу дослівної функції множини пояснення
   * знає лише для самого викликача (для іншого — `NULL`,
   * `docs/architecture/rights.md` «Відомі обмеження»), тож на дослівному виді
   * `users` — лише `[caller]`.
   */
  const equivalence = async (
    caller: string,
    object: string,
    table: string,
    rows: readonly string[],
    users: readonly string[] = USERS
  ) => {
    const callerSees = await seenBy(caller, table, rows)
    let explained = 0
    for (const user of users) {
      const all = await explain(caller, object, rows, key(user))
      // Невідомого збігу тут бути не може: `NULL` правило видимості мовчки
      // рахувало б «не видно».
      expect
        .soft(
          all.filter((r) => r.carrier_match === null || r.has_right === null)
        )
        .toEqual([])
      const seen = await seenBy(user, table, rows)
      for (const row of rows) {
        const rowsOf = all.filter((r) => r.row === row)
        if (rowsOf.length > 0) explained++
        if (callerSees.has(row))
          expect.soft(visible(rowsOf), `${user} → ${row}`).toBe(seen.has(row))
        else expect.soft(rowsOf, `${user} → ${row} (hidden)`).toEqual([])
      }
    }
    return explained
  }

  return { as, explain, seenBy, equivalence }
}

describe("rights analysis", () => {
  const tx = describeTransaction()
  let ids: Seed = {}

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(
        writeRoles(),
        adminRoles(),
        secondScopeKind(),
        analysisRoles(),
        profileLayer(),
        principalsLayer()
      )
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    // Зміни призначень «адміністратором» — у контексті команди з JWT-актором,
    // як у `rights-guards`: інакше тригер прав відмовить.
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${PLATFORM_ROLES.command}`
    )
    ids = await seed(client)
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)

  afterAll(() => tx.close())

  const key = (name: string) => {
    // Невідомий ключ дав би `NULL` замість id — і порожню відповідь без причини.
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const claims = (user: string) => actorClaims(key(user))
  const { as, explain, seenBy, equivalence } = analysisQueries(tx, key)

  const member = (user: string, kind: string, scope: string, m: string) =>
    as(user, "SELECT * FROM simetra.rights_member($1, $2, $3)", [
      kind,
      scope,
      m,
    ])
  const who = (
    user: string,
    action: string,
    object: string,
    kind: string,
    scope: string
  ) =>
    as<{
      user_id: string | null
      member: string | null
      role_id: string
      container: string | null
    }>(user, "SELECT * FROM simetra.rights_who($1, $2, $3, $4)", [
      action,
      object,
      kind,
      scope,
    ])
  const journal = (user: string, kind: string, scope: string) =>
    as<{ row_id: string; scope_kind_id: string; actor: string | null }>(
      user,
      "SELECT * FROM simetra.rights_journal_of($1, $2, 100)",
      [kind, scope]
    )
  const usersOf = (rows: readonly { user_id: string | null }[]) =>
    [...new Set(rows.map((r) => r.user_id))].sort()
  const keys = (names: string[]) => names.map(key).sort()

  /**
   * Зміна призначення `user` у контексті команди (`administerRights` на
   * кореневому рядку `root`); `then` бачить її після відкладених перевірок і
   * журналу, усе відкочується разом.
   */
  const inCommand = async <T>(
    user: string,
    [object, root]: [string, string],
    statement: string,
    then: () => Promise<T>
  ): Promise<T> => {
    const client = tx.client()
    await client.query("SAVEPOINT analysis_command")
    try {
      await setLocalSetting(
        client,
        SESSION_CLAIMS_SETTING,
        JSON.stringify(claims(user))
      )
      await setLocalSetting(
        client,
        COMMAND_SETTING,
        JSON.stringify({ action: "administerRights", object, root })
      )
      await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
      await client.query(statement)
      await restoreOwnerRole(client)
      await client.query("SET CONSTRAINTS ALL IMMEDIATE")
      return await then()
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT analysis_command")
    }
  }
  /** Нове призначення `TaskViewer` учаснику m6 в A від імені `user`. */
  const orgChange = <T>(user: string, then: (id: string) => Promise<T>) => {
    const id = randomUUID()
    return inCommand(
      user,
      ["org_role_assignments", id],
      `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ('${id}', '${key("A")}', '${key("m6@A")}', '${TASK_VIEWER_ID}')`,
      () => then(id)
    )
  }

  it("analysis-gate: no administerRights in the request scope — empty", async () => {
    const calls = (scope: string, m: string, task: string, user: string) =>
      [
        [
          "SELECT * FROM simetra.rights_member($1, $2, $3)",
          [ORG_KIND_ID, key(scope), key(m)],
        ],
        [
          "SELECT * FROM simetra.rights_who('read', 'task', $1, $2)",
          [ORG_KIND_ID, key(scope)],
        ],
        [
          "SELECT * FROM simetra.rights_explain('task', $1, $2)",
          [key(task), key(user)],
        ],
        [
          "SELECT * FROM simetra.rights_journal_of($1, $2, 100)",
          [ORG_KIND_ID, key(scope)],
        ],
      ] as const
    for (const [sql, params] of calls("A", "m1@A", "t1", "m1")) {
      expect.soft(await as("m1", sql, [...params]), `m1: ${sql}`).toEqual([])
      // Контроль: той самий виклик адміністратора A непорожній.
      expect
        .soft((await as("admin", sql, [...params])).length, `admin: ${sql}`)
        .toBeGreaterThan(0)
    }
    for (const [sql, params] of calls("B", "m5@B", "tB", "m5"))
      expect
        .soft(await as("admin", sql, [...params]), `admin → B: ${sql}`)
        .toEqual([])
  })

  it("member-rights: delta rows are via delta, archetype rows via archetype", async () => {
    const rows = await member("admin", ORG_KIND_ID, key("A"), key("m2@A"))
    expect.soft(rows).toContainEqual(
      expect.objectContaining({
        object: "task",
        action: "update",
        extent: "own",
        custom_role: key("custom"),
        via: "delta",
      })
    )
    expect.soft(rows).toContainEqual(
      expect.objectContaining({
        object: "task",
        action: "read",
        extent: "own",
        role_id: ORG_MEMBER_ROLE_ID,
        via: "archetype",
      })
    )
    expect
      .soft(
        rows.filter(
          (r) =>
            r.object === "task" && r.action === "read" && r.extent === "any"
        )
      )
      .toEqual([])
  })

  it("who: members with the right; everyUser in the global form", async () => {
    expect
      .soft(usersOf(await who("admin", "read", "task", ORG_KIND_ID, key("A"))))
      .toEqual(keys(["ab", "admin", "m1", "m2", "m3", "m4", "u8"]))
    // Нескоуплені «Користувачі» на рівні скоупу — лише ролі цього рівня.
    expect
      .soft(usersOf(await who("admin", "read", "users", ORG_KIND_ID, key("A"))))
      .toEqual(keys(["m1", "m2", "m3", "u8"]))
    // Глобальна форма — рівно глобальні власники й рядок `everyUser`: рядки
    // рівня `org` (m1, m2, m3, u8 читають «Користувачів») сюди не просочуються.
    const global = await who("g", "read", "users", ZERO, ZERO)
    expect
      .soft(
        [
          ...new Set(
            global.map((r) => JSON.stringify([r.user_id, r.member, r.role_id]))
          ),
        ].sort()
      )
      .toEqual(
        [
          [key("g"), null, GLOBAL_ADMIN_ID],
          [null, null, EVERYONE_ID],
        ]
          .map((r) => JSON.stringify(r))
          .sort()
      )
  })

  it(
    "explain-equivalence: the explanation agrees with RLS for every user",
    async () => {
      // Засів дає кожен шлях доступу: без цієї матриці RLS і пояснення могли б
      // погодитися на «нічого не видно», і звірка нічого б не доводила.
      const rows = TASKS_A.map(key)
      for (const [user, expected] of [
        ["m1", ["t1", "t2", "t3", "t4"]],
        ["m2", ["t2"]],
        ["m3", ["t3", "t4"]],
        ["m4", ["t1"]],
        ["m6", []],
        ["m5", []],
      ] as const)
        expect
          .soft([...(await seenBy(user, "task", rows))].sort(), user)
          .toEqual(keys([...expected]))
      expect(
        await equivalence("admin", "task", "task", TASKS_A.map(key))
      ).toBeGreaterThan(0)
    },
    EQUIVALENCE_TIMEOUT
  )

  // Пояснення ≡ RLS викликача: видимість рядка викликачем судять
  // функції зі знімком, тож роль чи членство, узяті в транзакції, до COMMIT
  // пояснення не відкривають.
  it("explains only rows visible by the snapshot", async () => {
    const explainStep = (subject: string): CommandStep => ({
      check: async (client) =>
        (
          await client.query(
            "SELECT count(*)::int AS n FROM simetra.rights_explain('task', $1, $2)",
            [key("t1"), key(subject)]
          )
        ).rows[0]!.n,
    })
    const steps = (user: string, list: readonly CommandStep[]) =>
      commandSteps(tx.client(), claims(user), list)
    // `blind` адмініструє права A без `read` на задачах і самопризначає
    // `TaskViewer`
    const id = randomUUID()
    const assigned = await steps("blind", [
      {
        context: {
          action: "administerRights",
          object: "org_role_assignments",
          root: id,
        },
        sql: "INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ($1, $2, $3, $4)",
        params: [id, key("A"), key("blind@A"), TASK_VIEWER_ID],
      },
      explainStep("m1"),
    ])
    expect(assigned.refusal).toBeUndefined()
    expect(assigned.completed.slice(1)).toEqual([0])
    // Контроль: та сама роль з початку транзакції — пояснення є
    const client = tx.client()
    await client.query("SAVEPOINT explain_control")
    try {
      await insert(client, "org_role_assignments", {
        org_id: key("A"),
        ...assignmentRow(key("blind@A"), { archetype: TASK_VIEWER_ID }),
      })
      const control = await steps("blind", [explainStep("m1")])
      expect(control.completed[0]).toBeGreaterThan(0)
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT explain_control")
    }
    // Межа тенанта: `u9` без членства бере запрошення A з `RightsAdmin`
    await client.query("SAVEPOINT explain_invite")
    try {
      const invite = randomUUID()
      await insert(client, "org_member", { id: invite, org_id: key("A") })
      await insert(client, "org_role_assignments", {
        org_id: key("A"),
        ...assignmentRow(invite, { archetype: RIGHTS_ADMIN_ID }),
      })
      await client.query("SET CONSTRAINTS ALL IMMEDIATE")
      await client.query("SET CONSTRAINTS ALL DEFERRED")
      const accepted = await steps("u9", [
        {
          context: { action: "update", object: "org_member", root: invite },
          sql: "UPDATE public.org_member SET user_id = $1 WHERE id = $2",
          params: [key("u9"), invite],
          asOwner: true,
        },
        explainStep("m1"),
        {
          // Наживо `u9` уже адміністратор прав A з читанням задач
          check: async (client) =>
            (
              await client.query(
                "SELECT count(*)::int AS n FROM simetra.rights_mine_live() m WHERE m.object = 'task' AND m.action = 'read'"
              )
            ).rows[0]!.n,
        },
      ])
      expect(accepted.refusal).toBeUndefined()
      const [claim, explained, live] = accepted.completed
      expect((claim as { rowCount: number }).rowCount).toBe(1)
      expect(explained).toBe(0)
      expect(live).toBeGreaterThan(0)
      // Контроль: `admin` з тією самою роллю з початку отримує пояснення
      expect(
        (await steps("admin", [explainStep("m1")])).completed[0]
      ).toBeGreaterThan(0)
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT explain_invite")
    }
  })

  it("explain-oracle: rows and users outside the caller's scope — empty", async () => {
    expect
      .soft(await explain("admin", "task", [key("tB")], key("m5")))
      .toEqual([])
    expect
      .soft(await explain("admin", "task", [randomUUID()], key("m1")))
      .toEqual([])
    // ab бачить tB (`OrgMember` у B) і m5 належить B, але адмініструє ab лише
    // A: гейт пояснення береться зі скоупу рядка, а не з будь-якого скоупу.
    expect.soft(await explain("ab", "task", [key("tB")], key("m5"))).toEqual([])
    expect
      .soft((await explain("bAdmin", "task", [key("tB")], key("m5"))).length)
      .toBeGreaterThan(0)
    // m5 належить лише B: факти про нього в A адміністратор A не дізнається.
    expect
      .soft(await explain("admin", "task", [key("t1")], key("m5")))
      .toEqual([])
  })

  it("cross-kind: an administrator of team with the same scope id sees nothing of org", async () => {
    expect
      .soft(await who("tAdmin", "read", "task", TEAM_KIND_ID, key("A")))
      .toEqual([])
    // Контроль: гейт `team` пройдено — свої права учасників команди видно.
    expect
      .soft(
        usersOf(
          await who(
            "tAdmin",
            "administerRights",
            "team_role_assignments",
            TEAM_KIND_ID,
            key("A")
          )
        )
      )
      .toEqual(keys(["tAdmin"]))
    expect
      .soft(await member("tAdmin", TEAM_KIND_ID, key("A"), key("u8@A")))
      .toEqual([])
    expect
      .soft(
        (await member("tAdmin", TEAM_KIND_ID, key("A"), key("tAdmin@T"))).length
      )
      .toBeGreaterThan(0)
    await orgChange("admin", async (id) => {
      const team = await journal("tAdmin", TEAM_KIND_ID, key("A"))
      expect
        .soft(team.filter((r) => r.scope_kind_id !== TEAM_KIND_ID))
        .toEqual([])
      expect.soft(team.map((r) => r.row_id)).not.toContain(id)
      expect
        .soft(
          (await journal("admin", ORG_KIND_ID, key("A"))).map((r) => r.row_id)
        )
        .toContain(id)
    })
    const id = randomUUID()
    await inCommand(
      "tAdmin",
      ["team_role_assignments", id],
      `INSERT INTO public.team_role_assignments (id, team_id, subject, archetype) VALUES ('${id}', '${key("A")}', '${key("u8@T")}', '${TEAM_RIGHTS_ADMIN_ID}')`,
      async () => {
        expect
          .soft(
            (await journal("tAdmin", TEAM_KIND_ID, key("A"))).map(
              (r) => r.row_id
            )
          )
          .toContain(id)
      }
    )
  })

  it("public-read: one public_read row, no existence or validity oracle", async () => {
    const expected = [
      {
        row: key("b1"),
        policy: accessPolicyNames({ name: BULLETIN_TABLE }).publicRead,
        kind: "permissive",
        extent: null,
        has_right: true,
        carrier_match: true,
        roles: [],
      },
    ]
    expect
      .soft(await explain("admin", "bulletin", [key("b1")], key("m1")))
      .toEqual(expected)
    expect
      .soft(await explain("admin", "bulletin", [randomUUID()], key("m1")))
      .toEqual([])
    // `carrier_match` `authenticated` — дійсність `p_user` (#318), тож
    // адміністратор A не дізнається, чи існує й чи дійсний користувач лише з B:
    // учасник B і випадковий uuid дають ту саму порожню відповідь.
    expect
      .soft(await explain("admin", "bulletin", [key("b1")], key("m5")))
      .toEqual([])
    expect
      .soft(await explain("admin", "bulletin", [key("b1")], randomUUID()))
      .toEqual([])
  })

  it(
    "explain-users: the explanation of Users agrees with RLS",
    async () => {
      expect(
        await equivalence("g", "users", "users", USERS.map(key))
      ).toBeGreaterThan(0)
      // `m6` має право в B, а в A — рядове членство: пояснення рядка учасника A
      // непорожнє, право названо, а не пускає саме межа. Без цього збіг «не
      // видно» дало б і порожнє пояснення.
      const rowsOf = await explain("g", "users", [key("m1")], key("m6"))
      expect(
        rowsOf
          .filter((r) => r.kind === "restrictive")
          .map((r) => r.carrier_match)
      ).toEqual([false])
      expect(
        rowsOf.some((r) => r.extent === "any" && r.has_right === true)
      ).toBe(true)
    },
    EQUIVALENCE_TIMEOUT
  )

  it("journal-of: a change in A is in A's journal only", async () => {
    await orgChange("admin", async (id) => {
      const rows = await journal("admin", ORG_KIND_ID, key("A"))
      expect
        .soft(rows)
        .toContainEqual(
          expect.objectContaining({ row_id: id, actor: key("admin") })
        )
      expect.soft(await journal("bAdmin", ORG_KIND_ID, key("A"))).toEqual([])
      expect
        .soft(
          (await journal("bAdmin", ORG_KIND_ID, key("B"))).map((r) => r.row_id)
        )
        .not.toContain(id)
    })
  })

  it(
    "explain-caller-visibility: no read on the object — nothing to explain",
    async () => {
      // blind проходить гейт A: порожнеча нижче — від видимості рядка, не від гейта.
      expect
        .soft(
          (await member("blind", ORG_KIND_ID, key("A"), key("m1@A"))).length
        )
        .toBeGreaterThan(0)
      for (const user of USERS)
        expect
          .soft(
            await explain("blind", "task", TASKS_A.map(key), key(user)),
            user
          )
          .toEqual([])
      expect(
        (await explain("admin", "task", [key("t1")], key("m1"))).length
      ).toBeGreaterThan(0)
    },
    EQUIVALENCE_TIMEOUT
  )
})

/**
 * І6: пояснення ≡ RLS і для службового викликача, коли вид скоупу має
 * дослівну функцію множини (`org_ids` над `org_member`). Лише тоді межа
 * судить службового актора фактом рівня (`scope.service`,
 * `rights_service_scope`), а пояснення — тією самою межею у гілці
 * перевірки видимості викликача (`explain-units`). Функція застосунку дає
 * `sOff` (факт рівня B) і `sG` (глобальний факт) скоуп A за рядком учасника,
 * засіяним у режимі обслуговування, і з `OrgAdmin` вони проходять гейт
 * аналізу в A; RLS рядок A від них ховає. `sOn` (факт рівня A) і людина
 * `root` — плече, де рядок видно. Межу відповіді дає лише Postgres.
 */
describe("rights analysis of service callers on a verbatim set function", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  let model: CompiledModel | undefined
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const { as, seenBy, equivalence } = analysisQueries(tx, key)

  beforeAll(async () => {
    const result = await compileRights(
      signalTopicDomain(profileLayer(), principalsLayer())
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    model = result.model!
    const client = await tx.open()
    await deploy(client, model)
    for (const org of ["A", "B"]) {
      ids[org] = randomUUID()
      await insert(client, "organization", { id: ids[org] })
    }
    for (const user of ["sOn@A", "sOff@B"]) ids[user] = randomUUID()
    ids.root = await signUp(client)
    ids.sOn = await serviceUser(client, "machine", {
      kind: ORG_KIND_ID,
      scope: key("A"),
      member: key("sOn@A"),
    })
    ids.sOff = await serviceUser(client, "machine", {
      kind: ORG_KIND_ID,
      scope: key("B"),
      member: key("sOff@B"),
    })
    ids.sG = await serviceUser(client, "system", "global")
    for (const [user, org] of [
      ["root", "A"],
      ["sOn", "A"],
      ["sOff", "B"],
      ["sOff", "A"],
      ["sG", "A"],
    ] as const) {
      const member = `${user}@${org}`
      ids[member] ??= randomUUID()
      await inMaintenance(client, () =>
        insert(client, "org_member", {
          id: key(member),
          org_id: key(org),
          user_id: key(user),
        })
      )
      if (org === "A")
        await insert(client, "org_role_assignments", {
          org_id: key("A"),
          ...assignmentRow(key(member), { archetype: ORG_ADMIN_ID }),
        })
    }
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)

  afterAll(() => tx.close())

  it(
    "explain-equivalence: a service caller sees and explains only its fact level",
    async () => {
      // Без `scope.service` межа службового — рівно функція застосунку, і
      // гілка викликача не відрізнялася б від межі без умови рівня.
      const access = model!.contracts.access.find(
        (a) => a.table.name === "organization"
      )
      expect(access?.scope?.service).toBe(true)
      const A = key("A")
      for (const [user, sees] of [
        ["root", true],
        ["sOn", true],
        ["sOff", false],
        ["sG", false],
      ] as const) {
        // Передумови: функція застосунку дає скоуп A, гейт аналізу пройдено
        // — порожнеча нижче лише від межі рівня факту. Функцію множини кличе
        // лише власник, тож її читає він з claims користувача.
        expect
          .soft(
            await queryAsOwner(
              tx.client(),
              actorClaims(key(user)),
              "SELECT $1::uuid IN (SELECT public.org_ids()) AS v",
              [A]
            ),
            `${user}: org_ids`
          )
          .toEqual([{ v: true }])
        expect
          .soft(
            await as(
              user,
              "SELECT EXISTS (SELECT 1 FROM simetra.rights_mine() m WHERE m.action = 'administerRights' AND m.object = 'org_role_assignments' AND m.scope = $1) AS v",
              [A]
            ),
            `${user}: administerRights`
          )
          .toEqual([{ v: true }])
        expect
          .soft((await seenBy(user, "organization", [A])).has(A), user)
          .toBe(sees)
        expect
          .soft(
            (await equivalence(
              user,
              "organization",
              "organization",
              [A],
              [user]
            )) > 0,
            `${user}: explained`
          )
          .toBe(sees)
      }
    },
    EQUIVALENCE_TIMEOUT
  )
})

/**
 * Нескоуплений контейнер — лише в однотенантному проєкті: у проєкті
 * з видами скоупу носій контейнера мусить бути скоуплений
 * (`rights.carrier-cross-tenant`). Призначення контейнера лежать у
 * глобальному довіднику, і їх бачить глобальний запит аналізу. Рівня скоупу
 * в такому проєкті немає взагалі, тож кейс доводить лише глобальне плече; що форма скоупу цих рядків не бачить, у проєкті з видами скоупу
 * недосяжно перевірити — нескоупленого контейнера там не буває.
 */
describe("rights analysis of an unscoped container", () => {
  const tx = describeTransaction()
  const ids: Seed = {}

  beforeAll(async () => {
    const result = await compileRights(
      singleTenantRights({
        [ROLE_FILE("GlobalAdmin")]: role(
          GLOBAL_ADMIN_ID,
          "GlobalAdmin",
          "global",
          {
            fullAccess: true,
          }
        ),
      })
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    for (const user of ["g", "lead"]) ids[user] = await signUp(client)
    ids.P1 = randomUUID()
    await insert(client, "project", { id: ids.P1 })
    await insert(
      client,
      "global_role_assignments",
      assignmentRow(ids.g!, { archetype: GLOBAL_ADMIN_ID })
    )
    await insert(
      client,
      "global_role_assignments",
      assignmentRow(ids.lead!, {
        archetype: PROJECT_LEAD_ID,
        container: ids.P1,
      })
    )
  }, 120_000)

  afterAll(() => tx.close())

  const as = async (sql: string, params: unknown[]) => {
    const result = await queryAs<pg.QueryResultRow>(
      tx.client(),
      "user",
      claimsFor("user", ids.g),
      sql,
      params
    )
    if (!("rows" in result)) throw new Error(result.code)
    return result.rows
  }

  it("unscoped-container: the global request sees the container rows", async () => {
    const container = expect.objectContaining({
      object: "task",
      action: "read",
      role_id: PROJECT_LEAD_ID,
      container: ids.P1,
    })
    expect
      .soft(
        await as("SELECT * FROM simetra.rights_member($1, $1, $2)", [
          ZERO,
          ids.lead,
        ])
      )
      .toContainEqual(container)
    // Точна множина: глобальний власник і власник контейнера, нічого більше.
    const who = (
      await as("SELECT * FROM simetra.rights_who('read', 'task', $1, $1)", [
        ZERO,
      ])
    ).map((r) => JSON.stringify([r.user_id, r.role_id, r.container]))
    expect.soft([...new Set(who)].sort()).toEqual(
      [
        [ids.g, GLOBAL_ADMIN_ID, null],
        [ids.lead, PROJECT_LEAD_ID, ids.P1],
      ]
        .map((r) => JSON.stringify(r))
        .sort()
    )
  })
})
