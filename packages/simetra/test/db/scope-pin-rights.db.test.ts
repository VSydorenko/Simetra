import { randomUUID } from "node:crypto"
import type pg from "pg"
import { compile } from "simetra/compiler"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  COMMAND_CORE_ERRORS,
  PLATFORM_ROLES,
  RIGHTS_CLIENT_SNAPSHOT_FUNCTION_NAME,
  ZERO_UUID,
  rightsSnapshotSchema,
  type CommandContext,
} from "simetra/model"
import {
  GLOBAL_ADMIN_ID,
  GLOBAL_CAPPED_ID,
  GLOBAL_USERS_READER_ID,
  INVITATIONS,
  ORG_ADMIN_ID,
  ORG_KIND_ID,
  PROJECT_WRITER_ID,
  PROJECT_FILE,
  ROLE_FILE,
  TASK_VIEWER_ID,
  TENANT_OPERATOR_ID,
  TASK_WRITER_ID,
  adminRoles,
  cappedRoles,
  compileRights,
  globalRightsAdmins,
  grant,
  objects,
  policyDomain,
  role,
  tenantOperator,
  tenantSelfService,
  writeRoles,
  type Layer,
} from "../../src/compiler/__tests__/fixtures/rights"
import { REPORT_LINES_TABLE } from "../../src/compiler/__tests__/fixtures/posting-k3"
import { expectClean, uuid } from "../../src/compiler/__tests__/helpers"
import { signUp } from "./auth"
import {
  claimsFor,
  commandAs,
  commandSteps,
  queryAs,
  queryAsOwner,
  testRoleFor,
  testRoleName,
  withRollback,
  type CommandStep,
  type Refusal,
} from "./connection"
import { invitationSecret } from "./invitation-secret"
import { NOW, postingSession } from "./posting.support"
import {
  type Seed,
  assignmentRow,
  deploy,
  describeTransaction,
  actorClaims,
  insert,
  principalsLayer,
  profileLayer,
  serviceUser,
} from "./rights-seed"
import {
  ORG_KIND,
  TEAM_KIND,
  deployPinDomain,
  pinDomain,
  setOf,
  withPin,
} from "./scope-pin.support"

/**
 * Закріплення скоупу у фактах актора й знімку (Р-F1-4, Р-F1-6, Р-F1-8):
 * «мої скоупи» поточного користувача, носії `fullAccess` актора, писарі
 * знімка, що вставляють скоуп напряму, і функції проведення, що судять право
 * фактами актора. DB-рівень: гілки диспетчера (жива й знімка), RLS, тригер
 * знімка й відкладені запобіжники виконує лише Postgres.
 */

const ANNOUNCEMENT_READER_ID = uuid(9890)

/**
 * Роль рівня `org`, що читає нескоуплене `Announcement`: право нескопленого
 * об'єкта, яке дає лише призначення в скоупі (И-F1-4, И-F1-5).
 */
const announcementReader = (): Layer => ({
  [ROLE_FILE("AnnouncementReader")]: role(
    ANNOUNCEMENT_READER_ID,
    "AnnouncementReader",
    { scopeKind: "org" },
    {
      grants: [grant(objects(["Document", "Announcement"]), ["read"], "any")],
    }
  ),
})

const context = (
  action: string,
  object: string,
  root: string
): CommandContext => ({ action, object, root })

/**
 * Факти актора одним рядком: «мої скоупи», скоупи рядків `rights_mine`,
 * право нескопленого об'єкта, мої учасники, видимі користувачі й утримані
 * контейнери.
 */
const FACTS = [
  `SELECT ${setOf("SELECT s.scope FROM simetra.rights_my_scopes() s")} AS my_scopes,`,
  `  ${setOf("SELECT DISTINCT m.scope FROM simetra.rights_mine() m WHERE m.scope IS NOT NULL")} AS mine,`,
  `  simetra.has_right('read', 'announcement', 'any', NULL::uuid) AS announcement,`,
  `  ${setOf(`SELECT simetra.rights_my_members('${ORG_KIND_ID}'::uuid)`)} AS my_members,`,
  `  ${setOf("SELECT simetra.rights_visible_users()")} AS visible_users,`,
  `  ${setOf("SELECT h.container FROM simetra.rights_container_held('project') h")} AS held`,
].join("\n")

type Facts = Record<string, string[] | boolean>

/** Клієнтський знімок прав, зведений до значень, у яких видно скоуп. */
interface ClientSnapshot {
  rights: { scope: string | null }[]
  members: { scope: string; member: string }[]
  heldContainers: { container: string; scope: string | null }[]
  scopeSets: { scope: string }[]
}

const sorted = (values: Iterable<string>) => [...new Set(values)].sort()

function clientScopes(snapshot: ClientSnapshot) {
  return {
    rights: sorted(snapshot.rights.flatMap((r) => r.scope ?? [])),
    members: sorted(snapshot.members.map((m) => m.member)),
    held: sorted(snapshot.heldContainers.map((h) => h.container)),
    scopeSets: sorted(snapshot.scopeSets.map((s) => s.scope)),
  }
}

/**
 * Запис без зміни рядків у джерело фактів `rights` і `scopes` (`org_member`)
 * від власника під контекстом команди: тригер знімка знімає факти актора
 * з живих тіл під claims кроку, і транзакція отримує `xid`.
 */
const takeSnapshot: CommandStep = {
  context: context("update", "org_member", randomUUID()),
  sql: "UPDATE public.org_member SET org_id = org_id WHERE false",
  asOwner: true,
}
const SNAPSHOT_FACTS =
  "SELECT array_agg(fact::text ORDER BY fact) AS facts FROM simetra.rights_tx_header WHERE xid = txid_current()"

const E = COMMAND_CORE_ERRORS

describe("the scope pin in the facts of the actor", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = (name: string) => {
    const id = ids[name]
    // Невідомий ключ дав би `NULL` і порожні множини без причини
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const claims = (user: string, pin?: string) =>
    withPin(claimsFor("user", key(user)), pin === undefined ? pin : key(pin))

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(
        INVITATIONS,
        writeRoles(),
        adminRoles(),
        cappedRoles(),
        globalRightsAdmins(),
        announcementReader(),
        profileLayer()
      )
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    for (const user of ["u", "g", "other", "joiner", "globalReader"])
      ids[user] = await signUp(client)
    // C — значення без членства й без рядка: закріплення нічого не додає
    for (const org of ["A", "B", "C"]) ids[org] = randomUUID()
    for (const org of ["A", "B"])
      await insert(client, "organization", { id: key(org) })
    ids.PB = randomUUID()
    await insert(client, "project", { id: key("PB"), org_id: key("B") })
    const join = async (
      user: string | null,
      org: string,
      roles: { archetype: string; container?: string }[],
      name = `${user}@${org}`
    ) => {
      ids[name] = randomUUID()
      await insert(client, "org_member", {
        id: key(name),
        org_id: key(org),
        user_id: user === null ? null : key(user),
      })
      for (const r of roles)
        await insert(client, "org_role_assignments", {
          org_id: key(org),
          ...assignmentRow(key(name), r),
        })
    }
    // `u` пише задачі в A і B; лише в B — власник, читач нескопленого
    // `Announcement` і контейнерна роль на проєкті PB.
    await join("u", "A", [{ archetype: TASK_WRITER_ID }])
    await join("u", "B", [
      { archetype: TASK_WRITER_ID },
      { archetype: ORG_ADMIN_ID },
      { archetype: ANNOUNCEMENT_READER_ID },
      { archetype: PROJECT_WRITER_ID, container: key("PB") },
    ])
    // `g` — глобальний і скоупний власник A й B: носії `fullAccess` обох
    // рівнів і видавець запрошення в A.
    const gGlobal = assignmentRow(key("g"), { archetype: GLOBAL_ADMIN_ID })
    ids.gGlobal = gGlobal.id
    await insert(client, "global_role_assignments", gGlobal)
    await join("g", "A", [{ archetype: ORG_ADMIN_ID }])
    await join("g", "B", [{ archetype: ORG_ADMIN_ID }])
    // `other` — учасник B без ролі: видимий користувач лише через B і
    // «без права» для порівняння відмов.
    await join("other", "B", [])
    // `globalReader` — право читання «Користувачів» лише глобальне, членство в
    // A і B рядове: саме ним судиться глобальна гілка межі «Користувачів» (`g`
    // має ще й роль скоупу).
    await join("globalReader", "A", [])
    await join("globalReader", "B", [])
    await insert(
      client,
      "global_role_assignments",
      assignmentRow(key("globalReader"), { archetype: GLOBAL_USERS_READER_ID })
    )
    // Учасник A, якого чекає запрошення для `joiner`.
    await join(null, "A", [{ archetype: TASK_VIEWER_ID }], "pending@A")
    for (const [name, org] of [
      ["tA", "A"],
      ["tB", "B"],
    ] as const) {
      ids[name] = randomUUID()
      await insert(client, "task", {
        id: key(name),
        org_id: key(org),
        date: new Date(),
      })
    }
    // Відкладені перевірки засіву — зараз: кейси починають з порожньої черги
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  const PINS = [undefined, "A", "B", "C"] as const

  /**
   * Очікувані факти `u` за закріпленням: на A зникає все B (і PB), на B — лише
   * A.
   */
  const expectedFacts = (pin: (typeof PINS)[number]): Facts => {
    const scopes = ["A", "B"].filter((org) => pin === undefined || pin === org)
    const inB = scopes.includes("B")
    return {
      my_scopes: sorted(scopes.map(key)),
      mine: sorted(scopes.map(key)),
      announcement: inB,
      my_members: sorted(scopes.map((org) => key(`u@${org}`))),
      // `read@any` на «Користувачах» `u` має лише в B (`OrgAdmin`), тож під
      // закріпленням на A лишається він сам, а на B — усі учасники B
      visible_users: sorted(
        ["u", ...(inB ? ["g", "other", "globalReader"] : [])].map(key)
      ),
      held: inB ? [key("PB")] : [],
    }
  }

  it("facts of the live branch narrow to the pin under the request role and the command role (И-F1-4, И-F1-5)", async () => {
    const actual: [string | undefined, string, unknown][] = []
    for (const pin of PINS) {
      const user = await queryAs<Facts>(
        tx.client(),
        "user",
        claims("u", pin),
        FACTS
      )
      actual.push([pin, "user", "rows" in user ? user.rows[0] : user])
      // Транзакція опису вже має `xid` (засів), тож жива гілка — та, де
      // заголовка знімка немає.
      const command = await commandSteps(tx.client(), claims("u", pin), [
        { sql: FACTS },
        { check: async (c) => (await c.query(SNAPSHOT_FACTS)).rows[0] },
      ])
      actual.push([pin, "command", command])
    }
    expect(actual).toEqual(
      PINS.flatMap((pin) => [
        [pin, "user", expectedFacts(pin)],
        [
          pin,
          "command",
          {
            completed: [
              { rows: [expectedFacts(pin)], rowCount: 1 },
              { facts: null },
            ],
          },
        ],
      ])
    )
  })

  it("facts of the snapshot branch, taken under the pin, narrow to the pin (И-F1-5)", async () => {
    const actual: [string | undefined, unknown][] = []
    for (const pin of PINS)
      actual.push([
        pin,
        await commandSteps(tx.client(), claims("u", pin), [
          takeSnapshot,
          { sql: FACTS },
          { check: async (c) => (await c.query(SNAPSHOT_FACTS)).rows[0] },
        ]),
      ])
    expect(actual).toEqual(
      PINS.map((pin) => [
        pin,
        {
          completed: [
            { rows: [], rowCount: 0 },
            { rows: [expectedFacts(pin)], rowCount: 1 },
            { facts: ["rights", "scopes", "values"] },
          ],
        },
      ])
    )
  })

  // Глобальне право відкриває рівно мої скоупи в межах закріплення: на A —
  // учасників A, на B — учасників B, на C (членства немає) — нікого, крім себе. `other` — лише в B.
  it("a global read right on Users opens exactly the pinned scope in both branches", async () => {
    const VISIBLE = `SELECT ${setOf("SELECT simetra.rights_visible_users()")} AS v`
    const expected = {
      none: ["u", "g", "other", "globalReader"],
      A: ["u", "g", "globalReader"],
      B: ["u", "g", "other", "globalReader"],
      C: ["globalReader"],
    }
    const actual: Record<string, unknown> = {}
    for (const pin of PINS) {
      const actor = claims("globalReader", pin)
      const live = await commandSteps(tx.client(), actor, [
        { sql: VISIBLE },
        { check: async (c) => (await c.query(SNAPSHOT_FACTS)).rows[0] },
      ])
      const snapshot = await commandSteps(tx.client(), actor, [
        takeSnapshot,
        { sql: VISIBLE },
        { check: async (c) => (await c.query(SNAPSHOT_FACTS)).rows[0] },
      ])
      actual[pin ?? "none"] = [live, snapshot]
    }
    expect(actual).toEqual(
      Object.fromEntries(
        Object.entries(expected).map(([pin, users]) => {
          const visible = { rows: [{ v: sorted(users.map(key)) }], rowCount: 1 }
          return [
            pin,
            [
              { completed: [visible, { facts: null }] },
              {
                completed: [
                  { rows: [], rowCount: 0 },
                  visible,
                  { facts: ["rights", "scopes", "values"] },
                ],
              },
            ],
          ]
        })
      )
    )
  })

  it("the client rights snapshot carries nothing of B under a pin on A (И-F1-9)", async () => {
    const read = async (pin?: string) => {
      const result = await queryAs<{ v: ClientSnapshot }>(
        tx.client(),
        "user",
        claims("u", pin),
        `SELECT simetra.${RIGHTS_CLIENT_SNAPSHOT_FUNCTION_NAME}() AS v`
      )
      return "rows" in result ? clientScopes(result.rows[0]!.v) : result
    }
    expect([await read(), await read("A")]).toEqual([
      {
        rights: sorted([key("A"), key("B")]),
        members: sorted([key("u@A"), key("u@B")]),
        held: [key("PB")],
        scopeSets: sorted([key("A"), key("B")]),
      },
      {
        rights: [key("A")],
        members: [key("u@A")],
        held: [],
        scopeSets: [key("A")],
      },
    ])
  })

  it("a command pinned on A refuses a row of B as it refuses an actor without the right, and writes A (И-F1-6)", async () => {
    const create = (user: string, org: string, pin?: string) => {
      const id = randomUUID()
      return commandAs(
        tx.client(),
        claims(user, pin),
        context("create", "task", id),
        "INSERT INTO public.task (id, org_id, date) VALUES ($1, $2, now()) RETURNING id",
        { params: [id, key(org)] }
      ).then((r) => ("rows" in r ? r.rows.length : r))
    }
    const update = (user: string, task: string, pin?: string) =>
      commandAs(
        tx.client(),
        claims(user, pin),
        context("update", "task", key(task)),
        "UPDATE public.task SET date = date WHERE id = $1 RETURNING id",
        { params: [key(task)] }
      ).then((r) => ("rows" in r ? r.rows.length : r))
    // `other` — учасник B без права на задачі: еталон відмови «без права»
    const noRight = [await create("other", "B"), await update("other", "tB")]
    expect(typeof noRight[0]).toBe("object")
    expect([await create("u", "B", "A"), await update("u", "tB", "A")]).toEqual(
      noRight
    )
    expect([
      await create("u", "A", "A"),
      await update("u", "tA", "A"),
      await create("u", "B"),
      await update("u", "tB"),
    ]).toEqual([1, 1, 1, 1])
  })

  // Носії `fullAccess` актора — лише в межах закріплення; глобальний рядок
  // поза ним (Р-F1-7). Чужих носіїв запобіжники рахують без закріплення
  // (Р-F1-8): межа `maxHolders` і останній глобальний `fullAccess` судять
  // так само, як без claim. Кейс — глобальний рівень: запис у B відкидає ще
  // межа тенанта.
  it("the fullAccess holders of the actor narrow to the pin, the global row stays (И-F1-11)", async () => {
    const holders = async (pin?: string) =>
      commandSteps(tx.client(), claims("g", pin), [
        takeSnapshot,
        {
          check: async (c) =>
            (
              await c.query<{ level: string; scope: string }>(
                'SELECT level, scope::text AS scope FROM simetra.rights_tx_holders WHERE xid = txid_current() ORDER BY level, scope::text COLLATE "C"'
              )
            ).rows,
        },
      ]).then((r) => r.completed[1] ?? r)
    const scoped = (orgs: string[]) =>
      sorted(orgs.map(key)).map((scope) => ({ level: "scope", scope }))
    const global = { level: "global", scope: ZERO_UUID }
    expect([await holders(), await holders("A")]).toEqual([
      [global, ...scoped(["A", "B"])],
      [global, ...scoped(["A"])],
    ])
  })

  it("the maxHolders and last fullAccess guards judge under a pin as without it (И-F1-11)", async () => {
    const admin = (id: string) =>
      context("administerRights", "global_role_assignments", id)
    const capped = (pin: string | undefined, subjects: string[]) =>
      commandSteps(
        tx.client(),
        claims("g", pin),
        subjects.map((subject) => {
          const id = randomUUID()
          return {
            context: admin(id),
            sql: "INSERT INTO public.global_role_assignments (id, subject, archetype) VALUES ($1, $2, $3)",
            params: [id, key(subject), GLOBAL_CAPPED_ID],
          }
        }),
        { immediate: true }
      ).then((r) => r.refusal ?? "ok")
    const lastFull = (pin?: string) =>
      commandSteps(
        tx.client(),
        claims("g", pin),
        [
          {
            context: admin(key("gGlobal")),
            sql: "UPDATE public.global_role_assignments SET deletion_mark = true WHERE id = $1",
            params: [key("gGlobal")],
          },
        ],
        { immediate: true }
      ).then((r) => r.refusal ?? "ok")
    const refused = (detail: string): Refusal => ({
      code: E.forbidden.errcode,
      message: E.forbidden.message,
      detail,
    })
    for (const pin of [undefined, "A"])
      expect([
        pin,
        await capped(pin, ["u"]),
        await capped(pin, ["u", "other"]),
        await lastFull(pin),
      ]).toEqual([
        pin,
        "ok",
        refused("max-holders"),
        refused("last-full-access"),
      ])
  })

  // Прийняття пише скоуп у знімок напряму, повз закріплені тіла множин, тож
  // закріплений актор не приймає жодного запрошення, навіть у скоуп
  // закріплення (Р-F1-6).
  it("invitation accept refuses a pinned actor, even pinned on the scope of the invitation (И-F1-7)", async () => {
    const s = invitationSecret()
    const issued = await commandSteps(tx.client(), claims("g"), [
      {
        context: context("update", "org_member", key("pending@A")),
        sql: "SELECT public.org_member_invitation_issue($1, $2) AS r",
        params: [key("pending@A"), s.hash],
      },
      {
        check: async (c) =>
          (
            await c.query(
              "SELECT to_jsonb(i) AS row FROM simetra.invitations i WHERE i.member = $1",
              [key("pending@A")]
            )
          ).rows[0],
      },
    ])
    expect(issued.refusal).toBeUndefined()
    const client = tx.client()
    await client.query("SAVEPOINT planted")
    try {
      // Запис — як закомічений попередньою транзакцією: видача взяла знімок
      // видавця, і прийняття в тій самій транзакції відмовило б раніше.
      await client.query(
        "INSERT INTO simetra.invitations SELECT * FROM jsonb_populate_record(NULL::simetra.invitations, $1::jsonb)",
        [JSON.stringify((issued.completed[1] as { row: unknown }).row)]
      )
      const accept = (pin?: string) =>
        commandSteps(
          client,
          claims("joiner", pin),
          [
            {
              sql: "SELECT simetra.invitation_accept($1) AS r",
              params: [s.hash],
            },
          ],
          { immediate: true }
        ).then((r) =>
          r.refusal === undefined
            ? (r.completed[0] as { rows: { r: unknown }[] }).rows[0]!.r
            : r.refusal
        )
      expect([await accept("A"), await accept("B"), await accept()]).toEqual([
        { outcome: "failed", reason: "actor" },
        { outcome: "failed", reason: "actor" },
        {
          outcome: "accepted",
          scopeKind: ORG_KIND_ID,
          scope: key("A"),
          member: key("pending@A"),
        },
      ])
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT planted")
    }
  })
})

// Творець кореня вставляє новий корінь у знімок напряму (`rights_tx_scopes`),
// повз закріплені тіла множин; новий корінь ніколи не дорівнює закріпленню,
// тож закріплений актор кореня не створює (Р-F1-6) — ні з творцем, ні на виді
// без творця (`Branch`, глобальний `create` оператора).
describe("the scope pin and the root creator", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(tenantSelfService(), tenantOperator(), profileLayer())
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    ids.creator = await signUp(client)
    ids.operator = await signUp(client)
    await insert(
      client,
      "global_role_assignments",
      assignmentRow(key("operator"), { archetype: TENANT_OPERATOR_ID })
    )
    ids.A = randomUUID()
    await insert(client, "organization", { id: key("A") })
    await insert(client, "org_member", {
      id: randomUUID(),
      org_id: key("A"),
      user_id: key("creator"),
    })
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  /** Ядро кореня — шлях команди. */
  const core = (root: string, member: string): CommandStep => ({
    context: context("create", "organization", root),
    sql: "SELECT public.organization_create_root($1::jsonb, '{}'::jsonb, $2::uuid) AS r",
    params: [JSON.stringify({ id: root }), member],
  })
  /**
   * Функція гранту напряму після сирого кореня власника (маркер ставить
   * тригер ефектів): її власна відмова — єдина перевірка закріплення.
   */
  const direct = (root: string, member: string): CommandStep[] => [
    {
      context: context("create", "organization", root),
      sql: "INSERT INTO public.organization (id) VALUES ($1)",
      params: [root],
      asOwner: true,
    },
    {
      sql: "SELECT simetra.org_id_root_creator($1::uuid, $2::uuid, '{}'::jsonb)",
      params: [root, member],
    },
  ]
  /** Ядро кореня виду без творця: `p_member` і `p_member_id` — `NULL`. */
  const branch = (root: string): CommandStep => ({
    context: context("create", "branch", root),
    sql: "SELECT public.branch_create_root($1::jsonb, NULL, NULL) AS r",
    params: [JSON.stringify({ id: root })],
  })
  const run = (
    pin: string | undefined,
    steps: (r: string, m: string) => CommandStep | CommandStep[],
    user = "creator"
  ) =>
    commandSteps(
      tx.client(),
      withPin(claimsFor("user", key(user)), pin),
      [steps(randomUUID(), randomUUID())].flat(),
      { immediate: true }
    ).then((r) => r.refusal ?? "ok")

  it("refuses a pinned actor through the kernel and the grant function; without a pin both create (И-F1-7)", async () => {
    const RIGHTS_CONTEXT: Refusal = {
      code: E.forbidden.errcode,
      message: E.forbidden.message,
      detail: E.forbidden.rightsContext,
    }
    expect([
      await run(undefined, core),
      await run(undefined, direct),
      await run(key("A"), core),
      await run(key("A"), direct),
    ]).toEqual(["ok", "ok", RIGHTS_CONTEXT, RIGHTS_CONTEXT])
  })

  // Гілка ядра без творця функції гранту не кличе: відмова закріпленню —
  // у самому ядрі, інакше глобальний `create` дав би закріпленому агентові
  // новий корінь поза закріпленням.
  it("refuses a pinned actor on a kind without a root creator; without a pin the kernel creates (И-F1-7)", async () => {
    expect([
      await run(undefined, branch, "operator"),
      await run(key("A"), branch, "operator"),
    ]).toEqual([
      "ok",
      {
        code: E.forbidden.errcode,
        message: E.forbidden.message,
        detail: E.forbidden.rightsContext,
      },
    ])
  })
})

// Функції проведення (`<doc>_post_movements`, `<doc>_unpost_movements`) —
// definer без межі тенанта: право вони судять фактами актора, закріпленими в
// «моїх скоупах», а ядро, що ставить їм контекст, читає документ під
// закріпленою межею. `w` проводить, `c` скасовує проведення в A і A2.
describe("the scope pin and the posting of a document", () => {
  const session = postingSession("scope_pin")
  const { key, scenario, insertRow, draftReport, post } = session
  let tx: pg.Client

  beforeAll(async () => {
    ;({ tx } = await session.setup())
  }, 120_000)
  afterAll(() => session.teardown(), 60_000)

  const doc = (id: string) => ({ action: "", object: "task_report", root: id })
  /**
   * Ядро з версією, яку прочитав власник: підзапит версії від актора під
   * межею дав би `NULL`, і ядро відмовило б входом, а не межею.
   */
  const kernel = async (
    fn: string,
    action: string,
    id: string
  ): Promise<CommandStep> => {
    const { rows } = await tx.query<{ version: string }>(
      "SELECT version::text FROM public.task_report WHERE id = $1",
      [id]
    )
    return {
      context: { ...doc(id), action },
      sql: `SELECT public.task_report_${fn}($1::uuid, $2)`,
      params: [id, rows[0]!.version],
    }
  }
  const movements = (fn: string, action: string, id: string): CommandStep => ({
    context: { ...doc(id), action },
    sql: `SELECT * FROM public.task_report_${fn}_movements($1::uuid)`,
    params: [id],
  })
  /** Звіт тенанта `org` з одним рядком, що дає рух. */
  async function report(org: string): Promise<string> {
    const draft = await draftReport(0, key(org), { text: "t" })
    await insertRow(REPORT_LINES_TABLE, {
      id: randomUUID(),
      org_id: key(org),
      parent_id: draft.id,
      line_number: 1,
      spent: "1",
    })
    return draft.id
  }
  const run = (user: string, pin: string | undefined, step: CommandStep) =>
    commandSteps(
      tx,
      withPin(claimsFor("user", key(user)), pin === undefined ? pin : key(pin)),
      // Без «COMMIT»: прямий виклик рухів без ядра не проводить документ, і
      // відкладений FK реєстратора відмовив би після кроку.
      [step]
    ).then((r) => r.refusal ?? "ok")
  const NO_RIGHT: Refusal = {
    code: E.forbidden.errcode,
    message: E.forbidden.message,
    detail: E.forbidden.noRight,
  }

  // Ядро команд бере ті самі закріплені функції, тож запис поза
  // закріпленням відмовляє тією самою кодованою помилкою, що й без права
  // (П4-F §5.1); `w2` — учасник A без ролі.
  it("the save kernel pinned on A refuses a document of A2 as it refuses an actor without the right (И-F1-6)", async () => {
    await scenario(async () => {
      const save = (
        user: string,
        pin: string | undefined,
        id: string,
        org: string,
        version: string | null
      ) =>
        run(user, pin, {
          context: {
            ...doc(id),
            action: version === null ? "create" : "update",
          },
          sql: "SELECT public.task_report_save($1::jsonb, $2, NULL)",
          params: [
            JSON.stringify(
              version === null
                ? { id, org_id: key(org), date: NOW, text: "t" }
                : { id, text: "u" }
            ),
            version,
          ],
        })
      const versionOf = async (id: string) =>
        (
          await tx.query<{ version: string }>(
            "SELECT version::text FROM public.task_report WHERE id = $1",
            [id]
          )
        ).rows[0]!.version
      const inA = await report("A")
      const inA2 = await report("A2")
      expect({
        createA2: await save("w", "A", randomUUID(), "A2", null),
        createNoRight: await save("w2", undefined, randomUUID(), "A", null),
        updateA2: await save("w", "A", inA2, "A2", await versionOf(inA2)),
        updateNoRight: await save(
          "w2",
          undefined,
          inA,
          "A",
          await versionOf(inA)
        ),
        createA: await save("w", "A", randomUUID(), "A", null),
        updateA: await save("w", "A", inA, "A", await versionOf(inA)),
      }).toEqual({
        createA2: NO_RIGHT,
        createNoRight: NO_RIGHT,
        updateA2: NO_RIGHT,
        updateNoRight: NO_RIGHT,
        createA: "ok",
        updateA: "ok",
      })
    })
  })

  it("a poster pinned on A posts and unposts a document of A, never of A2 (addendum: M6 posting)", async () => {
    await scenario(async () => {
      const inA = await report("A")
      const inA2 = await report("A2")
      const posted = await report("A2")
      await post("task_report", "task_report", posted)
      const outcome = {
        // Без закріплення — контроль: прямий виклик у A2 проходить
        unpinned: await run("w", undefined, movements("post", "post", inA2)),
        postA2: await run("w", "A", await kernel("post", "post", inA2)),
        postMovementsA2: await run("w", "A", movements("post", "post", inA2)),
        unpostA2: await run("c", "A", await kernel("unpost", "unpost", posted)),
        unpostMovementsA2: await run(
          "c",
          "A",
          movements("unpost", "unpost", posted)
        ),
        postA: await run("w", "A", await kernel("post", "post", inA)),
      }
      expect(outcome).toEqual({
        unpinned: "ok",
        postA2: NO_RIGHT,
        postMovementsA2: NO_RIGHT,
        unpostA2: NO_RIGHT,
        unpostMovementsA2: NO_RIGHT,
        postA: "ok",
      })
    })
  })
})

// Фікстури межі (`scope-pin.support`): `role` — ролі без довідників прав,
// тож публічні функції фактів — тіла поточного користувача без гілки знімка;
// `snapshot` — гілка знімка функцій членства читає `rights_tx_scopes`,
// заповнені з «моїх скоупів».
describe("the scope pin on the pin-domain fixtures", () => {
  /** Множини поточного користувача й клієнтський знімок одним рядком. */
  const CURRENT_FACTS = [
    `SELECT ${setOf("SELECT s.scope FROM simetra.rights_my_scopes() s")} AS my_scopes,`,
    `  ${setOf(`SELECT simetra.rights_my_members('${ORG_KIND}'::uuid)`)} AS my_members,`,
    `  simetra.${RIGHTS_CLIENT_SNAPSHOT_FUNCTION_NAME}() AS snapshot`,
  ].join("\n")
  type CurrentFacts = {
    my_scopes: string[]
    my_members: string[]
    snapshot: ClientSnapshot
  }
  const summary = (facts: CurrentFacts) => ({
    my_scopes: facts.my_scopes,
    my_members: facts.my_members,
    snapshot: {
      members: clientScopes(facts.snapshot).members,
      scopeSets: clientScopes(facts.snapshot).scopeSets,
    },
  })

  it("without rights catalogs the facts of the current user narrow to the pin (И-F1-5, И-F1-9)", async () => {
    await withRollback(async (client) => {
      const seed = await deployPinDomain(client, "role")
      const C = randomUUID()
      const actual: unknown[] = []
      for (const pin of [undefined, seed.a, C]) {
        const user = await queryAs<CurrentFacts>(
          client,
          "user",
          withPin(claimsFor("user", seed.user), pin),
          CURRENT_FACTS
        )
        const command = await commandAs<CurrentFacts>(
          client,
          withPin({ sub: seed.user }, pin),
          undefined,
          CURRENT_FACTS
        )
        actual.push(
          ["rows" in user ? summary(user.rows[0]!) : user],
          ["rows" in command ? summary(command.rows[0]!) : command]
        )
      }
      const expected = (orgs: string[], members: string[], teams: string[]) => {
        const facts = {
          my_scopes: sorted(orgs),
          my_members: sorted(members),
          snapshot: {
            members: sorted(members),
            scopeSets: sorted([...orgs, ...teams]),
          },
        }
        return [[facts], [facts]]
      }
      expect(actual).toEqual([
        ...expected(
          [seed.a, seed.b],
          [seed.memberA, seed.memberB],
          [seed.teamA, seed.teamB]
        ),
        ...expected([seed.a], [seed.memberA], []),
        ...expected([], [], []),
      ])
    })
  })

  it("the snapshot branch of the membership functions gives nothing of B under a pin on A (И-F1-2, xid branch)", async () => {
    await withRollback(async (client) => {
      const seed = await deployPinDomain(client, "snapshot")
      const read = (pin: string | undefined) =>
        commandSteps(client, withPin({ sub: seed.user }, pin), [
          takeSnapshot,
          {
            sql: `SELECT ${setOf("SELECT public.org_member_member_scopes()")} AS member_scopes, public.org_member_my_member($1)::text AS my_member_b`,
            params: [seed.b],
          },
          { check: async (c) => (await c.query(SNAPSHOT_FACTS)).rows[0] },
        ])
      const taken = (scopes: string[], memberB: string | null) => ({
        completed: [
          { rows: [], rowCount: 0 },
          {
            rows: [{ member_scopes: sorted(scopes), my_member_b: memberB }],
            rowCount: 1,
          },
          { facts: ["rights", "scopes"] },
        ],
      })
      expect([await read(undefined), await read(seed.a)]).toEqual([
        taken([seed.a, seed.b], seed.memberB),
        taken([seed.a], null),
      ])
    })
  })

  /** Тестова PERMISSIVE-політика на `team`: рядки звужує лише межа тенанта. */
  async function openTeamRows(client: pg.Client): Promise<void> {
    const role = testRoleFor("user")!
    const policy = testRoleName("pin_team_read")
    await client.query(
      `CREATE POLICY ${policy} ON public.team AS PERMISSIVE FOR SELECT TO ${role}, ${PLATFORM_ROLES.command} USING (true)`
    )
    for (const grantee of [role, PLATFORM_ROLES.command]) {
      const { rows } = await client.query<{ granted: boolean }>(
        "SELECT has_table_privilege($1, 'public.team', 'SELECT') AS granted",
        [grantee]
      )
      if (!rows[0]!.granted)
        await client.query(`GRANT SELECT ON public.team TO ${grantee}`)
    }
  }

  // Метадані не відкривають рядків виду з дослівною функцією множини через
  // RLS: роль рівня скоупу дає права лише через «мої скоупи» (членство), а
  // глобальна й «кожного користувача» на скоуплені об'єкти не грантують.
  // Тож тестова PERMISSIVE-політика лишає межу (обгортку
  // `rights_scope_set`) єдиною умовою RLS на рядках `team`.
  it("the verbatim-kind boundary alone narrows team rows to the pin (И-F1-2, И-F1-3, И-F1-4 rows)", async () => {
    await withRollback(async (client) => {
      const seed = await deployPinDomain(client, "none")
      await openTeamRows(client)
      const TEAMS = `SELECT ${setOf("SELECT t.id FROM public.team t")} AS teams`
      const actual: unknown[] = []
      for (const pin of [undefined, seed.teamA, seed.a, randomUUID()]) {
        const user = await queryAs<{ teams: string[] }>(
          client,
          "user",
          withPin(claimsFor("user", seed.user), pin),
          TEAMS
        )
        const command = await commandAs<{ teams: string[] }>(
          client,
          withPin({ sub: seed.user }, pin),
          undefined,
          TEAMS
        )
        actual.push([
          "rows" in user ? user.rows[0]!.teams : user,
          "rows" in command ? command.rows[0]!.teams : command,
        ])
      }
      const both = (teams: string[]) => [sorted(teams), sorted(teams)]
      expect(actual).toEqual([
        both([seed.teamA, seed.teamB]),
        both([seed.teamA]),
        both([]),
        both([]),
      ])
    })
  })

  // Місце без команди: `team_ids()` застосунку віддає `NULL` поряд зі справжнім
  // скоупом. DB-рівень: форму частини `rights` дає `jsonb` Postgres, рядки — RLS.
  // Дві форми обгортки: закрита функція (`role`) і диспетчер знімка актора, у
  // якого множина йде ще й через таблицю знімка транзакції. Без закріплення:
  // його перетин сам відсіяв би `NULL`.
  it.each(["role", "snapshot"] as const)(
    "a NULL from the verbatim set function is no scope: the client snapshot passes its schema with the real scope only, rows of another scope stay hidden (rights: %s)",
    async (rights) => {
      await withRollback(async (client) => {
        const { teamA } = await deployPinDomain(client, rights)
        await openTeamRows(client)
        const user = await signUp(client)
        for (const team of [teamA, null])
          await client.query(
            "INSERT INTO public.team_seat (id, description, user_id, team) VALUES (gen_random_uuid(), 'Seat', $1, $2)",
            [user, team]
          )
        const own = await queryAsOwner<{ value: string | null }>(
          client,
          claimsFor("user", user),
          "SELECT f.value FROM public.team_ids() AS f(value) ORDER BY f.value NULLS LAST"
        )
        expect(own).toEqual([{ value: teamA }, { value: null }])

        const READ = [
          `SELECT ${setOf("SELECT t.id FROM public.team t")} AS teams,`,
          `  simetra.${RIGHTS_CLIENT_SNAPSHOT_FUNCTION_NAME}() AS snapshot`,
        ].join("\n")
        const expectRealScopeOnly = (row: unknown) => {
          const { teams, snapshot } = row as {
            teams: string[]
            snapshot: unknown
          }
          expect(rightsSnapshotSchema.parse(snapshot).scopeSets).toEqual([
            { scopeKind: TEAM_KIND, scope: teamA },
          ])
          expect(teams).toEqual([teamA])
        }
        const live = await queryAs(
          client,
          "user",
          claimsFor("user", user),
          READ
        )
        expectRealScopeOnly("rows" in live ? live.rows[0] : live)
        const command = await commandAs(client, { sub: user }, undefined, READ)
        expectRealScopeOnly("rows" in command ? command.rows[0] : command)
        if (rights !== "snapshot") return

        const { completed } = await commandSteps(client, { sub: user }, [
          {
            context: context("update", "team_seat", randomUUID()),
            sql: "UPDATE public.team_seat SET team = team WHERE false",
            asOwner: true,
          },
          { sql: READ },
          {
            check: async (owner) =>
              (
                await owner.query(
                  "SELECT scope FROM simetra.rights_tx_scope_sets WHERE xid = txid_current()"
                )
              ).rows,
          },
        ])
        expect(completed).toHaveLength(3)
        expectRealScopeOnly((completed[1] as { rows: unknown[] }).rows[0])
        expect(completed[2]).toEqual([{ scope: teamA }])
      })
    }
  )
})

// Службовий актор (спека М9 §5.2, спека ключів §5.4): без `pin` межа
// дослівного виду — лише скоуп його факту, а службова сесія з `pin` — не
// сесія (спека ключів §5.4): `current_user_id()` — `NULL` під обома ролями, тож
// закріплення нічого не відкриває. Межа тут — закрита обгортка під умовою
// рівня факту (`scopeSetSelect`): функція виду дає службовому TA і TB, факт —
// лише TA. Людина з тими самими місцями — контроль, що закріплення справді
// діє.
describe("the scope pin and a service actor", () => {
  it("a service actor sees only the scope of its fact without a pin and is no user with a pin, under the request role and the command role", async () => {
    await withRollback(async (client) => {
      const files = pinDomain("snapshot")
      const project = JSON.parse(files.get(PROJECT_FILE)!) as object
      files.set(
        PROJECT_FILE,
        JSON.stringify({ ...project, ...principalsLayer()[PROJECT_FILE] })
      )
      const compiled = await compile(files)
      expectClean(compiled, { allow: ["rights.scope-kind-unread"] })
      const seed = await deployPinDomain(client, "snapshot", compiled.model!)
      const service = await serviceUser(client, "machine", {
        kind: TEAM_KIND,
        scope: seed.teamA,
        member: randomUUID(),
      })
      for (const team of [seed.teamA, seed.teamB])
        await client.query(
          "INSERT INTO public.team_seat (id, description, user_id, team) VALUES (gen_random_uuid(), 'Seat', $1, $2)",
          [service, team]
        )
      // Тестова PERMISSIVE-політика лишає межу єдиною умовою RLS на `team`,
      // як у випадку межі дослівного виду вище.
      const role = testRoleFor("user")!
      const policy = testRoleName("pin_service_team_read")
      await client.query(
        `CREATE POLICY ${policy} ON public.team AS PERMISSIVE FOR SELECT TO ${role}, ${PLATFORM_ROLES.command} USING (true)`
      )
      for (const grantee of [role, PLATFORM_ROLES.command]) {
        const { rows } = await client.query<{ granted: boolean }>(
          "SELECT has_table_privilege($1, 'public.team', 'SELECT') AS granted",
          [grantee]
        )
        if (!rows[0]!.granted)
          await client.query(`GRANT SELECT ON public.team TO ${grantee}`)
      }
      const READ = `SELECT ${setOf("SELECT t.id FROM public.team t")} AS teams, simetra.current_user_id() AS me`
      type Read = { teams: string[]; me: string | null }
      const readOf = async (claims: Record<string, unknown>) => {
        const asUser = await queryAs<Read>(client, "user", claims, READ)
        const asCommand = await commandAs<Read>(client, claims, undefined, READ)
        return [
          "rows" in asUser ? asUser.rows[0]! : asUser,
          "rows" in asCommand ? asCommand.rows[0]! : asCommand,
        ]
      }
      const pins = [undefined, seed.teamA, seed.teamB, seed.a, randomUUID()]
      const serviceActual: unknown[] = []
      const humanActual: unknown[] = []
      for (const pin of pins) {
        serviceActual.push(await readOf(withPin(actorClaims(service), pin)))
        humanActual.push(
          (await readOf(withPin(claimsFor("user", seed.user), pin))).map((r) =>
            "teams" in r ? r.teams : r
          )
        )
      }
      const both = (teams: string[], me: string | null) => [
        { teams: sorted(teams), me },
        { teams: sorted(teams), me },
      ]
      // Без закріплення — лише скоуп факту; із закріпленням — не сесія.
      expect(serviceActual).toEqual([
        both([seed.teamA], service),
        both([], null),
        both([], null),
        both([], null),
        both([], null),
      ])
      const teams = (list: string[]) => [sorted(list), sorted(list)]
      expect(humanActual).toEqual([
        teams([seed.teamA, seed.teamB]),
        teams([seed.teamA]),
        teams([seed.teamB]),
        teams([]),
        teams([]),
      ])
    })
  })
})
