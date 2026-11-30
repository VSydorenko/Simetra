import { createHash, randomBytes, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  type CommandContext,
} from "simetra/model"
import {
  INVITATIONS,
  MEMBER_FILE,
  ORG_ADMIN_ID,
  compileRights,
  policyDomain,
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
      policyDomain(INVITATIONS, MEMBER_SECTION, profileLayer())
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    ids.org = result.model!.scopeKinds.find((k) => k.name === "org")!.id
    for (const user of ["root", "other", "outsider", "stranger"])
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
    await insert(client, "org_role_assignments", {
      org_id: ids.A,
      ...assignmentRow(key("root@A"), { archetype: ORG_ADMIN_ID }),
    })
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

  // І6 (спека запрошень §3): ядро `save` ключа користувача не бере, а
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

  // І8: `delete` скасовує лише запрошення; рядок з користувачем — чинний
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

  // І10: таблиці запрошень закриті для кожної ролі застосунку — каталогом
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

  // І10: журнал скоупу читає лише адміністратор прав цього скоупу; рядок без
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
})
