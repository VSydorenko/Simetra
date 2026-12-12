import { createHash, randomBytes, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  type CommandContext,
} from "simetra/model"
import {
  INVITATIONS,
  MEMBER_EDITOR_ID,
  MEMBER_FILE,
  ORG_ADMIN_ID,
  PROJECT_WRITER_ID,
  ROLE_FILE,
  TASK_VIEWER_ID,
  adminRoles,
  compileRights,
  grant,
  objects,
  policyDomain,
  role,
  writeRoles,
  type Layer,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import {
  claimsFor,
  commandSteps,
  type CommandStep,
  queryAs,
  type Refusal,
} from "./connection"
import { testProvider } from "./profile"
import {
  assignmentRow,
  deploy,
  describeTransaction,
  inMaintenance,
  insert,
  orgDeltaRow,
  profileLayer,
  type Seed,
} from "./rights-seed"

/**
 * Видача запрошень (спека запрошень §3, §4): правила тригера ефектів на
 * довіднику членства виду з запрошеннями. Тригер `AFTER` бачить остаточний
 * рядок після RLS, механіки й ключів, а ядро `delete` — справжнє, тож доказ —
 * DB-рівня.
 */

/** Відмова тригера ефектів з колонкою — оракул тесту, а не генератора. */
const effect = (column: string): Refusal => ({
  code: "42501",
  message: "command.forbidden",
  detail: "effect",
  column,
})

const MEMBER = "org_member"
const SECTION = "org_member_devices"

// ТЧ довідника членства: скасування учасника, що має рядки ТЧ, — каскад FK
// власника, який тригер ТЧ пропускає (спека прав §6.2: рядок ТЧ без власника
// видаляється лише каскадом).
const MEMBER_SECTION = {
  [MEMBER_FILE]: {
    tabularSections: [
      {
        id: "00000000-0000-4000-8000-000000007601",
        name: "devices",
        physicalName: SECTION,
        attributes: [
          {
            id: "00000000-0000-4000-8000-000000007602",
            name: "label",
            physicalName: "label",
            type: "String",
            length: 50,
          },
        ],
      },
    ],
  },
}

const INVITE_ADMIN_ID = "00000000-0000-4000-8000-000000007610"
const RIGHTS_ADMIN_ID = "00000000-0000-4000-8000-000000007611"

// Адміністратор прав без ролі власника, що може видавати: `create`/`update` учасника й
// `administerRights` на ролях і призначеннях скоупу, `read` задач — рівно права
// ролі `TaskViewer`, яку він видає; `fullAccess` у нього немає. Контейнерна
// роль `ProjectWriter` (`create`/`update` задач у проєкті) — понад його права.
const ISSUERS: Layer = {
  ...adminRoles(),
  [ROLE_FILE("ProjectWriter")]: writeRoles()[ROLE_FILE("ProjectWriter")]!,
  [ROLE_FILE("InviteAdmin")]: role(
    INVITE_ADMIN_ID,
    "InviteAdmin",
    { scopeKind: "org" },
    {
      grants: [
        grant(
          objects(["Catalog", "OrgRoles"], ["Catalog", "OrgRoleAssignments"]),
          ["read", "administerRights"],
          "any"
        ),
        grant(
          objects(["Catalog", "OrgMember"]),
          ["read", "create", "update"],
          "any"
        ),
        grant(objects(["Document", "Task"]), ["read"], "any"),
      ],
    }
  ),
  // Адміністратор прав скоупу без `update` учасника: видачу йому відмовляє
  // право на рядок ядра, а не гейт `administerRights`.
  [ROLE_FILE("RightsAdmin")]: role(
    RIGHTS_ADMIN_ID,
    "RightsAdmin",
    { scopeKind: "org" },
    {
      grants: [
        grant(
          objects(["Catalog", "OrgRoles"], ["Catalog", "OrgRoleAssignments"]),
          ["read", "administerRights"],
          "any"
        ),
        grant(objects(["Catalog", "OrgMember"]), ["read"], "any"),
      ],
    }
  ),
}

const context = (
  action: string,
  object: string,
  root: string
): CommandContext => ({ action, object, root })

describe("invitations: membership rules of the effects trigger", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const steps = (user: string, list: readonly CommandStep[]) =>
    commandSteps(tx.client(), claimsFor("user", key(user)), list, {
      immediate: true,
    })
  const create = (item: Record<string, unknown>): CommandStep => ({
    context: context("create", MEMBER, item.id as string),
    sql: `SELECT public.${MEMBER}_save($1::jsonb, NULL, NULL) AS r`,
    params: [JSON.stringify(item)],
  })
  const remove = (member: string): CommandStep => ({
    context: context("delete", MEMBER, key(member)),
    sql: `SELECT public.${MEMBER}_delete($1, (SELECT version FROM public.${MEMBER} WHERE id = $1)) AS r`,
    params: [key(member)],
  })
  const rows = (sql: string, params: unknown[]) =>
    tx
      .client()
      .query(sql, params)
      .then((r) => r.rows)

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(INVITATIONS, MEMBER_SECTION, ISSUERS, profileLayer())
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    ids.org = result.model!.scopeKinds.find((k) => k.name === "org")!.id
    for (const user of [
      "root",
      "other",
      "outsider",
      "stranger",
      "inviter",
      "editor",
      "rightsAdmin",
    ])
      ids[user] = await signUp(client)
    ids.A = randomUUID()
    await insert(client, "organization", { id: ids.A })
    for (const [name, user] of [
      ["root@A", key("root")],
      ["other@A", key("other")],
      ["pending@A", null],
    ] as const) {
      ids[name] = randomUUID()
      await insert(client, MEMBER, {
        id: ids[name],
        org_id: ids.A,
        user_id: user,
      })
    }
    // Видавці й учасники, що очікують, з призначеннями: власник (`fullAccess`),
    // роль, яку покриває адміністратор прав, і кастомна роль з дельтою.
    ids.custom = randomUUID()
    await insert(client, "org_roles", {
      id: key("custom"),
      org_id: ids.A,
      archetype: TASK_VIEWER_ID,
    })
    ids.delta = randomUUID()
    await insert(client, "org_roles_delta", {
      ...orgDeltaRow(ids.A, key("custom"), 1, ["deny", "task", "read", "any"]),
      id: key("delta"),
    })
    for (const [name, user, deletionMark] of [
      ["inviter@A", key("inviter"), false],
      ["editor@A", key("editor"), false],
      ["rightsAdmin@A", key("rightsAdmin"), false],
      ["owner-pending@A", null, false],
      ["viewer-pending@A", null, false],
      ["custom-pending@A", null, false],
      ["dormant-pending@A", null, false],
      ["marked-pending@A", null, true],
    ] as const) {
      ids[name] = randomUUID()
      await insert(client, MEMBER, {
        id: ids[name],
        org_id: ids.A,
        user_id: user,
        deletion_mark: deletionMark,
      })
    }
    for (const [member, assignment] of [
      ["root@A", { archetype: ORG_ADMIN_ID }],
      ["inviter@A", { archetype: INVITE_ADMIN_ID }],
      ["editor@A", { archetype: MEMBER_EDITOR_ID }],
      ["rightsAdmin@A", { archetype: RIGHTS_ADMIN_ID }],
      ["owner-pending@A", { archetype: ORG_ADMIN_ID }],
      ["viewer-pending@A", { archetype: TASK_VIEWER_ID }],
      ["custom-pending@A", { customRole: key("custom") }],
      // Контейнерне призначення на проєкт, якого ще немає: id контейнера
      // задає клієнт, FK на контейнер немає, тож проєкт може з'явитися пізніше.
      [
        "dormant-pending@A",
        { archetype: PROJECT_WRITER_ID, container: randomUUID() },
      ],
    ] as const) {
      const row = assignmentRow(key(member), assignment)
      ids[`assignment:${member}`] = row.id
      await insert(client, "org_role_assignments", { org_id: ids.A, ...row })
    }
    await insert(client, SECTION, {
      id: randomUUID(),
      parent_id: key("pending@A"),
      org_id: ids.A,
      line_number: 1,
      label: "phone",
    })
    // Відкладені перевірки засіву — зараз: кейси починають з порожньої черги
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  // Спека запрошень §3: ядро `save` ключа користувача не бере, а
  // колонковий грант ролі команд його не відкриває, тож тригер ефектів —
  // останній рубіж для сирого SQL під командою; крок — від власника під
  // контекстом, щоб відмову дав саме тригер. Чужий користувач — додати людину
  // до тенанта за id без згоди; себе вставляє актор, як творець тенанта.
  it("a command inserts a member only without a user or with the actor", async () => {
    const insertAs = (actor: string, user: string | null) => {
      const id = randomUUID()
      return commandSteps(tx.client(), claimsFor("user", key(actor)), [
        {
          context: context("create", MEMBER, id),
          sql: `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ($1, $2, $3)`,
          params: [id, key("A"), user === null ? null : key(user)],
          asOwner: true,
        },
      ])
    }
    expect(await insertAs("root", "outsider")).toEqual({
      completed: [],
      refusal: effect("user_id"),
    })
    const inserted = { completed: [{ rows: [], rowCount: 1 }] }
    expect(await insertAs("outsider", "outsider")).toEqual(inserted)
    expect(await insertAs("root", null)).toEqual(inserted)
    // Запрошення створює звичайне ядро `save` — без ключа користувача.
    const id = randomUUID()
    const pending = await steps("root", [
      create({ id, org_id: key("A") }),
      {
        check: (c) =>
          c
            .query(`SELECT user_id FROM public.${MEMBER} WHERE id = $1`, [id])
            .then((r) => r.rows),
      },
    ])
    expect(pending.refusal).toBeUndefined()
    expect(pending.completed[1]).toEqual([{ user_id: null }])
  })

  // Спека запрошень §4, «Скасування»: `delete` скасовує лише запрошення; рядок з користувачем — чинний
  // учасник, і ядро видалення його не прибирає навіть під `fullAccess`.
  it("delete removes only a pending member, its section rows by cascade", async () => {
    expect(await steps("root", [remove("other@A")])).toEqual({
      completed: [],
      refusal: effect("user_id"),
    })
    const cancelled = await steps("root", [
      remove("pending@A"),
      {
        check: (c) =>
          c
            .query(
              `SELECT (SELECT count(*) FROM public.${MEMBER} WHERE id = $1)::int AS members, (SELECT count(*) FROM public.${SECTION} WHERE parent_id = $1)::int AS sections`,
              [key("pending@A")]
            )
            .then((r) => r.rows),
      },
    ])
    expect(cancelled.refusal).toBeUndefined()
    expect(cancelled.completed[1]).toEqual([{ members: 0, sections: 0 }])
  })

  // Платформна дія змінює лише колонку користувача (спека запрошень §5,
  // крок 7). Дію не дає жоден грант — її виконує функція прийняття від
  // власника, тож кроки — від власника під контекстом.
  it("acceptInvitation changes only the user column", async () => {
    const accept = (set: string): CommandStep => ({
      context: context("acceptInvitation", MEMBER, key("pending@A")),
      sql: `UPDATE public.${MEMBER} SET ${set} WHERE id = $1`,
      params: [key("pending@A")],
      asOwner: true,
    })
    const as = (list: CommandStep[]) =>
      commandSteps(tx.client(), claimsFor("user", key("outsider")), list)
    const outsider = `user_id = '${key("outsider")}'`
    expect(await as([accept(`${outsider}, description = 'x'`)])).toEqual({
      completed: [],
      refusal: effect("description"),
    })
    expect(await as([accept(`user_id = '${key("stranger")}'`)])).toEqual({
      completed: [],
      refusal: effect("user_id"),
    })
    expect(await as([accept(outsider)])).toEqual({
      completed: [{ rows: [], rowCount: 1 }],
    })
  })

  // Поза командою правила не діють: учасника з користувачем вставляє й
  // видаляє режим обслуговування (спека запрошень §3, спека прав §7).
  it("maintenance inserts and deletes a member with a user", async () => {
    const client = tx.client()
    await client.query("SAVEPOINT maintenance")
    try {
      const id = randomUUID()
      await inMaintenance(client, async () => {
        await client.query(
          `INSERT INTO public.${MEMBER} (id, org_id, user_id) VALUES ($1, $2, $3)`,
          [id, key("A"), key("outsider")]
        )
        await client.query(`DELETE FROM public.${MEMBER} WHERE id = $1`, [
          key("other@A"),
        ])
      })
      await client.query("SET CONSTRAINTS ALL IMMEDIATE")
      expect(
        await rows(
          `SELECT id FROM public.${MEMBER} WHERE id IN ($1, $2) ORDER BY id`,
          [id, key("other@A")]
        )
      ).toEqual([{ id }])
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT maintenance")
    }
  })
  // Запис запрошення без функції видачі (вона — задача видачі): хеш
  // посадженого секрету, щоб пошук секрету й хешу в журналі мав що шукати.
  const invite = async (member: string) => {
    const secret = randomBytes(32).toString("base64url")
    const hash = createHash("sha256").update(secret).digest()
    await tx
      .client()
      .query(
        `INSERT INTO simetra.invitations (member, scope_kind_id, scope, secret_hash, assignments, issued_by, expires_at) VALUES ($1, $2, $3, $4, '[]', $5, now() + interval '1 hour')`,
        [member, key("org"), key("A"), hash, key("root")]
      )
    return { secret, hash }
  }
  const invitationOf = (member: string) =>
    rows(
      `SELECT count(*)::int AS n FROM simetra.invitations WHERE member = $1`,
      [member]
    )
  const journalOf = (member: string) =>
    rows(
      `SELECT event, reason, scope_kind_id, scope, member, actor FROM simetra.invitation_journal WHERE member = $1 ORDER BY seq`,
      [member]
    )
  /** Сценарій у точці збереження: запис і журнал не переживають кейсу. */
  const isolated = async (name: string, fn: () => Promise<void>) => {
    const client = tx.client()
    await client.query(`SAVEPOINT ${name}`)
    try {
      await fn()
    } finally {
      await client.query(`ROLLBACK TO SAVEPOINT ${name}`)
    }
  }

  // Існування (спека запрошень §2): скасування учасника, що очікує, прибирає
  // його запис — секрет більше нічого не відкриває; журнал називає, хто
  // скасував. Учасник без запрошення нічого не скасовує — рядка немає.
  it("deleting a pending member removes its invitation, journal cancelled/deleted", async () => {
    await isolated("existence_delete", async () => {
      await invite(key("pending@A"))
      const removed = await steps("root", [
        remove("pending@A"),
        { check: () => invitationOf(key("pending@A")) },
        { check: () => journalOf(key("pending@A")) },
      ])
      expect(removed.refusal).toBeUndefined()
      expect(removed.completed.slice(1)).toEqual([
        [{ n: 0 }],
        [
          {
            event: "cancelled",
            reason: "deleted",
            scope_kind_id: key("org"),
            scope: key("A"),
            member: key("pending@A"),
            actor: key("root"),
          },
        ],
      ])
    })
    const bare = await steps("root", [
      remove("pending@A"),
      { check: () => journalOf(key("pending@A")) },
    ])
    expect(bare).toEqual({ completed: [expect.anything(), []] })
  })

  // Режим обслуговування заповнює користувача повз запрошення: запис
  // зникає (`cancelled`/`filled`), актора немає. Зміна іншої колонки
  // запису не чіпає.
  it("filling the user in maintenance removes the invitation, journal cancelled/filled", async () => {
    await isolated("existence_fill", async () => {
      const client = tx.client()
      await invite(key("pending@A"))
      await inMaintenance(client, () =>
        client.query(
          `UPDATE public.${MEMBER} SET description = 'kept' WHERE id = $1`,
          [key("pending@A")]
        )
      )
      expect(await invitationOf(key("pending@A"))).toEqual([{ n: 1 }])
      expect(await journalOf(key("pending@A"))).toEqual([])
      await inMaintenance(client, () =>
        client.query(`UPDATE public.${MEMBER} SET user_id = $2 WHERE id = $1`, [
          key("pending@A"),
          key("outsider"),
        ])
      )
      expect(await invitationOf(key("pending@A"))).toEqual([{ n: 0 }])
      expect(await journalOf(key("pending@A"))).toEqual([
        {
          event: "cancelled",
          reason: "filled",
          scope_kind_id: key("org"),
          scope: key("A"),
          member: key("pending@A"),
          actor: null,
        },
      ])
    })
  })

  // Під прийняттям цього ж учасника запис прибирає функція прийняття (спека
  // запрошень §5, крок 10), а не тригер: інакше крок 10 не знайшов би запису.
  it("filling the user under acceptInvitation of the member keeps the invitation", async () => {
    await isolated("existence_accept", async () => {
      await invite(key("pending@A"))
      const accepted = await commandSteps(
        tx.client(),
        claimsFor("user", key("outsider")),
        [
          {
            context: context("acceptInvitation", MEMBER, key("pending@A")),
            sql: `UPDATE public.${MEMBER} SET user_id = $2 WHERE id = $1`,
            params: [key("pending@A"), key("outsider")],
            asOwner: true,
          },
          { check: () => invitationOf(key("pending@A")) },
          { check: () => journalOf(key("pending@A")) },
        ]
      )
      expect(accepted).toEqual({
        completed: [{ rows: [], rowCount: 1 }, [{ n: 1 }], []],
      })
    })
  })

  // Пропуск вузький: прийняття іншого учасника не тримає запис цього —
  // заповнення під чужим коренем скасовує запрошення, як поза прийняттям.
  // Іншу мітку об'єкта контекст не прийме: пара дії й об'єкта поза списком
  // дій відмовляє ще до тригера.
  it("filling the user under acceptInvitation of another member removes the invitation", async () => {
    await isolated("existence_accept_other", async () => {
      await invite(key("pending@A"))
      const filled = await commandSteps(
        tx.client(),
        claimsFor("user", key("outsider")),
        [
          {
            context: context("acceptInvitation", MEMBER, key("other@A")),
            sql: `UPDATE public.${MEMBER} SET user_id = $2 WHERE id = $1`,
            params: [key("pending@A"), key("outsider")],
            asOwner: true,
          },
          { check: () => invitationOf(key("pending@A")) },
          { check: () => journalOf(key("pending@A")) },
        ]
      )
      expect(filled).toEqual({
        completed: [
          { rows: [], rowCount: 1 },
          [{ n: 0 }],
          [
            {
              event: "cancelled",
              reason: "filled",
              scope_kind_id: key("org"),
              scope: key("A"),
              member: key("pending@A"),
              actor: key("outsider"),
            },
          ],
        ],
      })
    })
  })

  // Спека запрошень §2: таблиці запрошень закриті для кожної ролі застосунку — каталогом
  // привілеїв, а не пробою (відмова `USAGE` схеми маскувала б прямі
  // гранти); журнал читає лише функція аналізу, тригерна функція —
  // нікому.
  it("application roles have no grants on the invitation tables", async () => {
    const api = PROVIDER_API_ROLES[testProvider()]
    const roles = [api.user, api.anonymous, api.service, PLATFORM_ROLES.command]
      .filter((role): role is string => typeof role === "string")
      .sort()
    const privileges = await rows(
      `SELECT r.role, t.name,
              has_table_privilege(r.role, t.name, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS tables
         FROM unnest($1::text[]) AS r(role)
        CROSS JOIN unnest(ARRAY['simetra.invitations', 'simetra.invitation_journal']) AS t(name)
        ORDER BY 1, 2`,
      [roles]
    )
    expect(privileges).toEqual(
      roles.flatMap((role) =>
        ["simetra.invitation_journal", "simetra.invitations"].map((name) => ({
          role,
          name,
          tables: false,
        }))
      )
    )
    const functions = await rows(
      `SELECT r.role,
              has_function_privilege(r.role, 'simetra.invitation_journal_of(uuid, uuid)', 'EXECUTE') AS journal,
              has_function_privilege(r.role, 'public.${MEMBER}_simetra_invitation()', 'EXECUTE') AS existence
         FROM unnest($1::text[]) AS r(role) ORDER BY 1`,
      [roles]
    )
    expect(functions).toEqual(
      roles.map((role) => ({
        role,
        journal: role === api.user || role === PLATFORM_ROLES.command,
        existence: false,
      }))
    )
  })

  // Спека запрошень §2: журнал скоупу читає лише адміністратор прав цього скоупу; рядок без
  // скоупу (невдала спроба з невідомим секретом) не читає ніхто. Рядки
  // пишуть справжні тригери існування; ні секрету, ні його хешу у виході
  // немає.
  it("invitation_journal_of returns the scope journal only to its rights administrator", async () => {
    await isolated("journal_gate", async () => {
      const client = tx.client()
      const second = randomUUID()
      await insert(client, MEMBER, {
        id: second,
        org_id: key("A"),
        user_id: null,
      })
      const planted = [await invite(key("pending@A")), await invite(second)]
      await inMaintenance(client, async () => {
        await client.query(`DELETE FROM public.${MEMBER} WHERE id = $1`, [
          second,
        ])
        await client.query(
          `UPDATE public.${MEMBER} SET user_id = $2 WHERE id = $1`,
          [key("pending@A"), key("outsider")]
        )
      })
      await client.query(
        `INSERT INTO simetra.invitation_journal (event, reason, actor) VALUES ('failed', 'unknown', $1)`,
        [key("root")]
      )
      const read = async (user: string, scope: string | null) => {
        const result = await queryAs<Record<string, unknown>>(
          client,
          "user",
          claimsFor("user", key(user)),
          `SELECT * FROM simetra.invitation_journal_of($1, $2)`,
          [key("org"), scope]
        )
        if (!("rows" in result)) throw new Error(`${user}: ${result.code}`)
        return result.rows
      }
      const admin = await read("root", key("A"))
      expect(admin.map((r) => [r.event, r.reason, r.member, r.scope])).toEqual([
        ["cancelled", "filled", key("pending@A"), key("A")],
        ["cancelled", "deleted", second, key("A")],
      ])
      expect(await read("other", key("A"))).toEqual([])
      expect(await read("root", null)).toEqual([])
      const text = JSON.stringify(admin)
      const leaked = planted.some(
        ({ secret, hash }) =>
          text.includes(secret) ||
          text.includes(hash.toString("hex")) ||
          text.includes(hash.toString("base64"))
      )
      expect(leaked).toBe(false)
    })
  })

  // Журнал довгоживучого скоупу читається зі стелею, як журнал прав: 1000
  // новіших рядків, найстаріший — поза виходом.
  it("invitation_journal_of returns at most the 1000 newest rows", async () => {
    await isolated("journal_limit", async () => {
      const client = tx.client()
      await client.query(
        `INSERT INTO simetra.invitation_journal (event, reason, scope_kind_id, scope, member, actor, at)
         SELECT 'cancelled', 'deleted', $1, $2, gen_random_uuid(), $3, now() - g * interval '1 second'
           FROM generate_series(1, 1001) AS g`,
        [key("org"), key("A"), key("root")]
      )
      const all = (
        await rows(
          `SELECT member FROM simetra.invitation_journal WHERE scope_kind_id = $1 AND scope = $2 ORDER BY at DESC, seq DESC`,
          [key("org"), key("A")]
        )
      ).map((r: { member: string }) => r.member)
      expect(all).toHaveLength(1001)
      const result = await queryAs<{ member: string }>(
        client,
        "user",
        claimsFor("user", key("root")),
        `SELECT member FROM simetra.invitation_journal_of($1, $2)`,
        [key("org"), key("A")]
      )
      if (!("rows" in result)) throw new Error(`root: ${result.code}`)
      expect(result.rows.map((r) => r.member)).toEqual(all.slice(0, 1000))
    })
  })

  // --- Видача (спека запрошень §4) -----------------------------------------

  /** Справжній секрет T3: 32 байти base64url; у базу йде лише `sha256`. */
  const secret = () => {
    const text = randomBytes(32).toString("base64url")
    return { text, hash: createHash("sha256").update(text).digest() }
  }
  const issue = (member: string, hash: Buffer): CommandStep => ({
    context: context("update", MEMBER, key(member)),
    sql: `SELECT public.${MEMBER}_invitation_issue($1, $2) AS r`,
    params: [key(member), hash],
  })
  const stored = (member: string): CommandStep => ({
    check: (c) =>
      c
        .query(
          `SELECT secret_hash, scope_kind_id, scope, assignments, issued_by, expires_at = now() + interval '72 hours' AS expires, to_jsonb(expires_at) AS expires_at FROM simetra.invitations WHERE member = $1`,
          [key(member)]
        )
        .then((r) => r.rows),
  })
  const noRight: Refusal = {
    code: "42501",
    message: "command.forbidden",
    detail: "no-right",
  }
  const rightsContext: Refusal = {
    code: "42501",
    message: "command.forbidden",
    detail: "rights-context",
  }
  const notPending: Refusal = {
    code: "P0001",
    message: "invitation.not-pending",
  }
  /** Версія рядка — з таблиці: версії рядків бази — не лічильник рядка. */
  const versionOf = async (table: string, id: string) =>
    Number(
      (await rows(`SELECT version FROM public.${table} WHERE id = $1`, [id]))[0]
        .version
    )
  /** Чи несе текст секрет чи його хеш у будь-якому з кодувань. */
  const leaks = (text: string, ...secrets: { text: string; hash: Buffer }[]) =>
    secrets.some(
      (s) =>
        text.includes(s.text) ||
        text.includes(s.hash.toString("hex")) ||
        text.includes(s.hash.toString("base64")) ||
        text.includes(s.hash.toString("base64url"))
    )

  // Видача й повторна видача: запис несе лише хеш, набір видачі — живі
  // призначення учасника, строк — літерал проєкту; повторна видача замінює
  // хеш і пише `reissued`. Ні журнал, ні функція журналу не несуть секрету
  // чи хешу.
  it("issues and reissues an invitation, the secret only as its hash", async () => {
    const first = secret()
    const second = secret()
    const member = "viewer-pending@A"
    const result = await steps("root", [
      issue(member, first.hash),
      stored(member),
      issue(member, second.hash),
      stored(member),
      {
        check: (c) =>
          c
            .query(
              `SELECT to_jsonb(j) AS row FROM simetra.invitation_journal j WHERE member = $1 ORDER BY seq`,
              [key(member)]
            )
            .then((r) => r.rows.map((x: { row: unknown }) => x.row)),
      },
      {
        check: async (c) => {
          const read = await queryAs<Record<string, unknown>>(
            c,
            "user",
            claimsFor("user", key("root")),
            `SELECT * FROM simetra.invitation_journal_of($1, $2)`,
            [key("org"), key("A")]
          )
          if (!("rows" in read)) throw new Error(`journal: ${read.code}`)
          return read.rows
        },
      },
    ])
    expect(result.refusal).toBeUndefined()
    const [issued, afterFirst, reissued, afterSecond, journal, gated] =
      result.completed as [
        { rows: { r: string }[] },
        Record<string, unknown>[],
        { rows: { r: string }[] },
        Record<string, unknown>[],
        Record<string, unknown>[],
        Record<string, unknown>[],
      ]
    const version = await versionOf(
      "org_role_assignments",
      key(`assignment:${member}`)
    )
    const row = (hash: Buffer) => ({
      secret_hash: hash,
      scope_kind_id: key("org"),
      scope: key("A"),
      assignments: [{ id: key(`assignment:${member}`), version }],
      issued_by: key("root"),
      expires: true,
      expires_at: expect.any(String),
    })
    expect(afterFirst).toEqual([row(first.hash)])
    expect(afterSecond).toEqual([row(second.hash)])
    // Ядро повертає строк запису — той, що T3 віддасть разом із секретом.
    expect(JSON.parse(issued.rows[0]!.r)).toEqual({
      expiresAt: afterFirst[0]!.expires_at,
    })
    expect(JSON.parse(reissued.rows[0]!.r)).toEqual({
      expiresAt: afterSecond[0]!.expires_at,
    })
    expect(
      journal.map((r) => [r.event, r.reason, r.scope, r.member, r.actor])
    ).toEqual([
      ["issued", null, key("A"), key(member), key("root")],
      ["reissued", null, key("A"), key(member), key("root")],
    ])
    expect(gated.map((r) => r.event)).toEqual(["reissued", "issued"])
    expect(
      leaks(JSON.stringify([journal, gated, issued, reissued]), first, second)
    ).toBe(false)
  })

  // Набір видачі несе відбиток дельт кастомної ролі (спека запрошень §4, крок 3): зміна дельти в
  // режимі обслуговування версії ролі не змінює, але змінює відбиток.
  it("binds the issue set to the delta rows of a custom role", async () => {
    const member = "custom-pending@A"
    const issued = async () => {
      const result = await steps("root", [
        issue(member, secret().hash),
        stored(member),
      ])
      expect(result.refusal).toBeUndefined()
      return (result.completed[1] as { assignments: unknown }[])[0]!
        .assignments as {
        id: string
        customRole: { id: string; version: number; deltas: string }
      }[]
    }
    await isolated("issue_deltas", async () => {
      const before = await issued()
      const client = tx.client()
      await inMaintenance(client, () =>
        client.query(
          `UPDATE public.org_roles_delta SET effect = 'allow' WHERE id = $1`,
          [key("delta")]
        )
      )
      const after = await issued()
      expect(before).toEqual([
        {
          id: key(`assignment:${member}`),
          version: await versionOf(
            "org_role_assignments",
            key(`assignment:${member}`)
          ),
          customRole: {
            id: key("custom"),
            version: await versionOf("org_roles", key("custom")),
            deltas: expect.stringMatching(/^[0-9a-f]{64}$/),
          },
        },
      ])
      expect(after).toEqual([
        {
          ...before[0]!,
          customRole: {
            ...before[0]!.customRole,
            deltas: expect.not.stringMatching(before[0]!.customRole.deltas),
          },
        },
      ])
    })
  })

  // Видається лише учасник, що очікує: заповнений чи позначений рядок —
  // свій код; текст відмови хешу не несе.
  it("refuses a member that is not pending", async () => {
    for (const member of ["other@A", "marked-pending@A"]) {
      const s = secret()
      const result = await steps("root", [issue(member, s.hash)])
      expect(result).toEqual({ completed: [], refusal: notPending })
      expect(leaks(JSON.stringify(result), s)).toBe(false)
    }
  })

  // Видавати може лише адміністратор прав скоупу: `update` учасника без
  // `administerRights` — `no-right`, як і без права на рядок.
  it("refuses an issuer without administerRights or the update right", async () => {
    for (const user of ["editor", "stranger", "other"]) {
      expect(
        await steps(user, [issue("viewer-pending@A", secret().hash)])
      ).toEqual({ completed: [], refusal: noRight })
    }
  })

  // Навпаки: `administerRights` скоупу без `update` учасника — `no-right`
  // від права на рядок ядра (RLS замка й перевірка права `update`), гейт
  // адміністратора прав цей актор проходить.
  it("refuses an issuer with administerRights but without the update right", async () => {
    expect(
      await steps("rightsAdmin", [issue("viewer-pending@A", secret().hash)])
    ).toEqual({ completed: [], refusal: noRight })
  })

  // Спека запрошень §4, крок 4: видавець поручається за набір видачі ⊆ своїх прав початку
  // транзакції; стан «до» — порожній, тож перша видача учасника з роллю
  // власника адміністратором прав без неї — `escalation`.
  it("judges the issue set against the issuer's rights", async () => {
    const pass = { completed: [expect.anything()] }
    expect(
      await steps("root", [issue("owner-pending@A", secret().hash)])
    ).toEqual(pass)
    expect(
      await steps("inviter", [issue("viewer-pending@A", secret().hash)])
    ).toEqual(pass)
    expect(
      await steps("inviter", [issue("owner-pending@A", secret().hash)])
    ).toEqual({
      completed: [expect.anything()],
      refusal: {
        code: "42501",
        message: "command.forbidden",
        detail: "escalation",
      },
    })
  })

  // Спека запрошень §4, крок 4, для кастомної ролі: набір судиться з дельтами — `deny` знімає право
  // архетипу, і видача проходить; `allow` понад права видавця — `escalation`.
  it("judges the delta rows of a custom role in the issue set", async () => {
    expect(
      await steps("inviter", [issue("custom-pending@A", secret().hash)])
    ).toEqual({ completed: [expect.anything()] })
    await isolated("issue_allow_delta", async () => {
      const client = tx.client()
      await inMaintenance(client, () =>
        client.query(
          `UPDATE public.org_roles_delta SET effect = 'allow', action = 'update' WHERE id = $1`,
          [key("delta")]
        )
      )
      expect(
        await steps("inviter", [issue("custom-pending@A", secret().hash)])
      ).toEqual({
        completed: [expect.anything()],
        refusal: {
          code: "42501",
          message: "command.forbidden",
          detail: "escalation",
        },
      })
    })
  })

  // Спека запрошень §4, крок 4, для контейнерного призначення, контейнера якого ще немає: суд видачі —
  // суд ключа `assignment`, без фільтра існування контейнера. Інакше
  // проєкт, створений пізніше з тим самим id, дав би прийнятому права, за які
  // видавець не поручався (набір видачі існування контейнера не несе).
  it("judges a container assignment whose container does not exist yet", async () => {
    expect(
      await steps("inviter", [issue("dormant-pending@A", secret().hash)])
    ).toEqual({
      completed: [expect.anything()],
      refusal: {
        code: "42501",
        message: "command.forbidden",
        detail: "escalation",
      },
    })
  })

  // Спека запрошень §4, крок 4, на повторній видачі: запис уже є (посаджено), видача адміністратором
  // прав без ролі власника йде гілкою `reissued`, і стан «до» ключа той самий
  // порожній — `escalation`, а не «до = після».
  it("judges a reissue against the issuer's rights", async () => {
    await isolated("reissue_escalation", async () => {
      await invite(key("owner-pending@A"))
      expect(
        await steps("inviter", [
          issue("owner-pending@A", secret().hash),
          {
            check: (c) =>
              c
                .query(
                  `SELECT event FROM simetra.invitation_journal WHERE member = $1 ORDER BY seq`,
                  [key("owner-pending@A")]
                )
                .then((r) => r.rows),
          },
        ])
      ).toEqual({
        completed: [expect.anything(), [{ event: "reissued" }]],
        refusal: {
          code: "42501",
          message: "command.forbidden",
          detail: "escalation",
        },
      })
    })
  })

  // Спека запрошень §4, крок 4, у пакеті: адміністратор прав (не власник) створює учасника, дає йому
  // роль власника й видає запрошення одним пакетом — `escalation`. Ключ
  // `assignment` того самого пакета відмовляє теж, тож кейс тримає пакетний
  // шлях загалом, а не лише ключ `invitation`.
  it("refuses a batch by an issuer that creates a member with the owner role", async () => {
    const member = randomUUID()
    const assignment = randomUUID()
    ids["inviter-batch@A"] = member
    expect(
      await steps("inviter", [
        create({ id: member, org_id: key("A") }),
        {
          context: context(
            "administerRights",
            "org_role_assignments",
            assignment
          ),
          sql: "SELECT public.org_role_assignments_save($1::jsonb, NULL, NULL) AS r",
          params: [
            JSON.stringify({
              id: assignment,
              org_id: key("A"),
              subject: member,
              archetype: ORG_ADMIN_ID,
            }),
          ],
        },
        issue("inviter-batch@A", secret().hash),
      ])
    ).toEqual({
      completed: [expect.anything(), expect.anything(), expect.anything()],
      refusal: {
        code: "42501",
        message: "command.forbidden",
        detail: "escalation",
      },
    })
  })

  // Видача йде в `run`, тож буває в одному пакеті зі створенням учасника й
  // його призначення; набір видачі бачить призначення пакета.
  it("issues in one batch with creating the member and its assignment", async () => {
    const member = randomUUID()
    const assignment = randomUUID()
    ids["batch@A"] = member
    const result = await steps("root", [
      create({ id: member, org_id: key("A") }),
      {
        context: context(
          "administerRights",
          "org_role_assignments",
          assignment
        ),
        sql: "SELECT public.org_role_assignments_save($1::jsonb, NULL, NULL) AS r",
        params: [
          JSON.stringify({
            id: assignment,
            org_id: key("A"),
            subject: member,
            archetype: TASK_VIEWER_ID,
          }),
        ],
      },
      issue("batch@A", secret().hash),
      stored("batch@A"),
    ])
    expect(result.refusal).toBeUndefined()
    const saved = JSON.parse(
      (result.completed[1] as { rows: { r: string }[] }).rows[0]!.r
    ) as { version: string }
    expect(
      (result.completed[3] as { assignments: unknown }[])[0]!.assignments
    ).toEqual([{ id: assignment, version: Number(saved.version) }])
  })

  // Спека запрошень §4, кроки 2–3: видачу виконує лише роль команд — ядро й функцію запису; роль
  // запиту й сервісна до них не дістаються навіть прямим SQL.
  it("gives the issue functions to the command role only", async () => {
    const api = PROVIDER_API_ROLES[testProvider()]
    const roles = [api.user, api.anonymous, api.service, PLATFORM_ROLES.command]
      .filter((role): role is string => typeof role === "string")
      .sort()
    expect(
      await rows(
        `SELECT r.role,
                has_function_privilege(r.role, 'public.${MEMBER}_invitation_issue(uuid, bytea)', 'EXECUTE') AS issue,
                has_function_privilege(r.role, 'simetra.invitation_put(uuid, bytea)', 'EXECUTE') AS put
           FROM unnest($1::text[]) AS r(role) ORDER BY 1`,
        [roles]
      )
    ).toEqual(
      roles.map((role) => {
        const command = role === PLATFORM_ROLES.command
        return { role, issue: command, put: command }
      })
    )
  })

  // Спека запрошень §4, крок 2, на рівні бази: прямий виклик ядра в сесії з claim `act` — секрет
  // ліг би в контекст агента; відмовляє функція запису.
  it("refuses to issue in a session with an act claim", async () => {
    const result = await commandSteps(
      tx.client(),
      { ...claimsFor("user", key("root")), act: { sub: "agent" } },
      [issue("viewer-pending@A", secret().hash)]
    )
    expect(result).toEqual({ completed: [], refusal: noRight })
  })

  // Функція запису судить `administerRights` сама (захист у глибину від
  // сирого SQL під роллю команд): учасник без призначень дає порожній набір,
  // і ⊆ судити нічого, тож без цього гейта видав би будь-хто з `update`.
  it("refuses a direct put by an actor without administerRights", async () => {
    const result = await steps("editor", [
      {
        context: context("update", MEMBER, key("pending@A")),
        sql: "SELECT simetra.invitation_put($1, $2) AS r",
        params: [key("pending@A"), secret().hash],
      },
    ])
    expect(result).toEqual({ completed: [], refusal: rightsContext })
  })

  /** Прямий виклик функції запису під контекстом `action` на учасника. */
  const put = (member: string, action = "update"): CommandStep => ({
    context: context(action, MEMBER, key(member)),
    sql: "SELECT simetra.invitation_put($1, $2) AS r",
    params: [key(member), secret().hash],
  })

  // Кожна відмова функції запису — від власника (усі інші умови пройдено),
  // тож відмову дає рівно ця умова. Дія контексту — лише `update`.
  it("refuses a direct put under an action other than update", async () => {
    expect(
      await steps("root", [put("viewer-pending@A", "acceptInvitation")])
    ).toEqual({ completed: [], refusal: rightsContext })
  })

  // Транзакцію закріплено за іншим актором (його заголовок знімка) — та
  // сама відмова, що в тригера знімка: права початку були б чужі. Виняток із
  // «рівно однієї умови»: під чужим заголовком функції фактів не повертають
  // нічого, тож відмовляє й перевірка `administerRights` функції запису —
  // кейс тримає перевірку заголовка й перевірку `administerRights` разом.
  it("refuses a direct put in a transaction of another actor", async () => {
    expect(
      await steps("root", [
        {
          check: (c) =>
            c.query(
              `INSERT INTO simetra.rights_tx_header (xid, fact, actor) VALUES (txid_current(), 'scopes', $1)`,
              [key("inviter")]
            ),
        },
        put("viewer-pending@A"),
      ])
    ).toEqual({ completed: [expect.anything()], refusal: rightsContext })
  })

  // Повз ядро: учасник із користувачем — не той, що очікує, і функція запису
  // відмовляє сама, а не покладається на `invitation.not-pending` ядра.
  it("refuses a direct put for a member that is not pending", async () => {
    expect(await steps("root", [put("other@A")])).toEqual({
      completed: [],
      refusal: rightsContext,
    })
  })

  // Запис іншого виду з тим самим id учасника (id задає клієнт) не
  // замінюється: інакше один секрет витіснив би запрошення іншого виду.
  it("refuses a direct put over a record of another kind", async () => {
    expect(
      await steps("root", [
        {
          check: (c) =>
            c.query(
              `INSERT INTO simetra.invitations (member, scope_kind_id, scope, secret_hash, assignments, issued_by, expires_at) VALUES ($1, $2, $3, $4, '[]', $5, now() + interval '1 hour')`,
              [
                key("viewer-pending@A"),
                randomUUID(),
                key("A"),
                secret().hash,
                key("root"),
              ]
            ),
        },
        put("viewer-pending@A"),
      ])
    ).toEqual({ completed: [expect.anything()], refusal: rightsContext })
  })

  // Функція запису звіряє контекст сама: прямий виклик під контекстом
  // іншого учасника — `rights-context`.
  it("refuses a direct put outside the context of its member", async () => {
    const result = await steps("root", [
      {
        context: context("update", MEMBER, key("viewer-pending@A")),
        sql: "SELECT simetra.invitation_put($1, $2) AS r",
        params: [key("owner-pending@A"), secret().hash],
      },
    ])
    expect(result).toEqual({
      completed: [],
      refusal: {
        code: "42501",
        message: "command.forbidden",
        detail: "rights-context",
      },
    })
  })
})
