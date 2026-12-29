import type pg from "pg"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  COMMAND_CORE_ERRORS,
  PLATFORM_ROLES,
  type CommandContext,
} from "simetra/model"
import { compileWithCodeNames } from "../../src/compiler/__tests__/fixtures/name-scope"
import {
  MEMBER_EDITOR_ID,
  NOTE_OWN_CREATOR_ID,
  NOTE_WRITER_ID,
  CLIENT_OWNER_ID,
  CLIENT_USERS_READER_ID,
  clientOwner,
  TICKET_CHECKLIST_TABLE,
  TICKET_TABLE,
  adminRoles,
  authorCarrier,
  commandCoreLayer,
  ticketTree,
  compileRights,
  noteOwnCreator,
  policyDomain,
  singleTenantRights,
  ticketNoticeHandler,
  withSql,
  writeRoles,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import {
  type Refusal,
  commandAs,
  commandSteps,
  queryAs,
  claimsFor,
} from "./connection"
import {
  OUTSIDE_COLUMN,
  OUTSIDE_MARK,
  addOutsideColumn,
  wholeRowSql,
} from "./outside-column.support"
import {
  deploy,
  type Seed,
  assignmentRow,
  describeTransaction,
  insert,
  profileLayer,
  seedCommandCore,
} from "./rights-seed"

/**
 * Ядро довідника `<t>_save` / `<t>_mark_deletion` на справжньому Postgres
 * (спека П4 §6.6, §6.7, §6.10). Що бачить замок
 * `FOR UPDATE` під RLS, чи дає ключ `23505`, що пропускає колонковий грант і
 * від чиєї ролі виконується обробник — вирішує Postgres, компілятор бачить
 * лише текст тіла. Роль команд має лише згенеровані гранти: доказ — контракт
 * ролі, а не повний DML фікстури. Кожен виклик — у точці збереження
 * `commandAs`, тож порядок кейсів нічого не змінює.
 */

const E = COMMAND_CORE_ERRORS
const INVALID = (detail: string): Refusal => ({
  code: E.invalid.errcode,
  message: E.invalid.message,
  detail,
})
const FORBIDDEN = (detail: string): Refusal => ({
  code: E.forbidden.errcode,
  message: E.forbidden.message,
  detail,
})
const NO_RIGHT = FORBIDDEN(E.forbidden.noRight)
const NEW_CARRIER = FORBIDDEN(E.forbidden.newCarrier)
const CONTEXT: Refusal = {
  code: E.context.errcode,
  message: E.context.message,
  detail: E.context.detail,
}
const CONFLICT = (detail: string, hint?: string): Refusal => ({
  code: E.conflict.errcode,
  message: E.conflict.message,
  detail,
  ...(hint === undefined ? {} : { hint }),
})
/** Відмова саме гранту: текст Postgres без деталі тригера чи ядра. */
const GRANT_DENIAL = {
  code: "42501",
  message: expect.stringMatching(/^permission denied for (table|column) /),
} as unknown as Refusal

const LINES = TICKET_CHECKLIST_TABLE

/** Результат ядра: розібраний JSON (функція повертає `text`) чи відмова. */
type Outcome = Record<string, unknown> | Refusal

async function outcomeOf(
  result: { rows: { r: string }[] } | Refusal
): Promise<Outcome> {
  if (!("rows" in result)) return result
  return JSON.parse(result.rows[0]!.r) as Record<string, unknown>
}

describe("catalog command core", () => {
  const tx = describeTransaction()
  let ids: Seed = {}
  const notices: string[] = []

  beforeAll(async () => {
    const result = await compileWithCodeNames(
      withSql(
        policyDomain(
          writeRoles(),
          adminRoles(),
          commandCoreLayer(),
          ticketTree(),
          ticketNoticeHandler().layer,
          profileLayer()
        ),
        ticketNoticeHandler()
      )
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    // Лише згенеровані гранти: повного DML-гранту таблиць немає.
    ids = await seedCommandCore(client)
    // Довідник без ТЧ, який дає змінювати роль домену: `OrgMember` під
    // `MemberEditor` (`adminRoles`). Засів ядра його не дає — сітка прав
    // ділить засів і цієї ролі не компілює. Ціль — запрошений рядок без
    // призначень: його зміна не зачіпає носіїв прав
    ids.me = await signUp(client)
    for (const [member, user] of [
      ["me@A", ids.me],
      ["invite@A", null],
    ] as const) {
      ids[member] = randomUUID()
      await insert(client, "org_member", {
        id: ids[member],
        org_id: ids.A,
        user_id: user,
      })
    }
    await insert(client, "org_role_assignments", {
      org_id: ids.A,
      ...assignmentRow(ids["me@A"]!, { archetype: MEMBER_EDITOR_ID }),
    })
    client.on("notice", (message) => {
      if (message.message?.startsWith("ticket-handler:") === true)
        notices.push(message.message)
    })
  }, 120_000)

  afterAll(() => tx.close())

  const key = (name: string) => {
    // Невідомий ключ дав би `NULL` замість id — і зелений кейс без причини
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const claims = (user: string) => claimsFor("user", key(user))

  /** Поточна версія рядка — читає власник, RLS її не ховає. */
  const versionById = async (id: string) =>
    (
      await tx
        .client()
        .query<{ v: string }>(
          `SELECT version::text AS v FROM public.${TICKET_TABLE} WHERE id = $1`,
          [id]
        )
    ).rows[0]!.v
  const versionOf = (row: string) => versionById(key(row))

  type Version = null | "current" | string
  interface Call {
    user: string
    item: Record<string, unknown>
    /** `null` — створення; `current` — версія рядка з бази; інакше — як є. */
    version: Version
    /** Перевизначення контексту: за замовчуванням дія гілки й id рядка. */
    context?: Partial<CommandContext>
    after?: string
    /** База CAS за полями (`p_expected_values`) як є; немає — `NULL`. */
    expected?: unknown
  }

  const contextOf = (
    action: string,
    root: string,
    override: Partial<CommandContext> = {}
  ): CommandContext => ({
    action,
    object: TICKET_TABLE,
    root,
    ...override,
  })

  const save = async (call: Call) => {
    const id = call.item.id as string
    const version =
      call.version === "current" ? await versionById(id) : call.version
    return commandAs<{ r: string }>(
      tx.client(),
      claims(call.user),
      contextOf(call.version === null ? "create" : "update", id, call.context),
      `SELECT public.${TICKET_TABLE}_save($1::jsonb, $2::bigint, $3::jsonb) AS r`,
      {
        params: [
          JSON.stringify(call.item),
          version,
          call.expected === undefined ? null : JSON.stringify(call.expected),
        ],
        ...(call.after === undefined ? {} : { after: call.after }),
      }
    )
  }

  const mark = async (user: string, row: string, markValue: boolean | null) =>
    outcomeOf(
      await commandAs<{ r: string }>(
        tx.client(),
        claims(user),
        contextOf("markDeletion", key(row)),
        `SELECT public.${TICKET_TABLE}_mark_deletion($1::uuid, $2::bigint, $3::boolean) AS r`,
        { params: [key(row), await versionOf(row), markValue] }
      )
    )

  const run = async (call: Call) => outcomeOf(await save(call))
  const fresh = () => randomUUID()
  const newTicket = (values: Record<string, unknown> = {}) => ({
    id: fresh(),
    org_id: key("A"),
    ...values,
  })

  // Кожен рядок — один виклик ядра і точна відмова: код, повідомлення,
  // деталь (і підказка, коли вона є). Причина кожного — у назві.
  const CASES: [string, () => Promise<Outcome>, () => Promise<Refusal>][] = [
    // Конфлікт версії несе поточну версію в `HINT` (спека П4 §6.10)
    [
      "conflict: stale version",
      () =>
        run({
          user: "tw",
          item: { id: key("K1"), description: "x" },
          version: "999",
        }),
      async () => CONFLICT(E.conflict.version, await versionOf("K1")),
    ],
    [
      "conflict: create with a visible id",
      () =>
        run({ user: "tw", item: newTicket({ id: key("K1") }), version: null }),
      async () => CONFLICT(E.conflict.exists),
    ],
    // Невидимий рядок тенанта B: ядро його не бачить, `23505` на ключі —
    // `no-right`, а не `exists` (Рт4)
    [
      "conflict: create with the id of a tenant B row",
      () =>
        run({ user: "tw", item: newTicket({ id: key("KB") }), version: null }),
      async () => NO_RIGHT,
    ],
    // Межа `scope_insert` (спека П4 §6.7): контейнер P1 свій, скоуп — чужий.
    // `subject` і масиви порожні: інакше відмовила б умова скоупу `pair`.
    [
      "tenant boundary: ProjectTicketWriter creates in tenant B",
      () =>
        run({
          user: "tp",
          item: newTicket({ org_id: key("B"), project_id: key("P1") }),
          version: null,
        }),
      async () => NO_RIGHT,
    ],
    // Чужий і відсутній рядок — та сама відмова (Рт4)
    [
      "foreign row: update a tenant B row",
      () =>
        run({
          user: "tw",
          item: { id: key("KB"), description: "x" },
          version: "1",
        }),
      async () => NO_RIGHT,
    ],
    [
      "foreign row: update a random id",
      () =>
        run({
          user: "tw",
          item: { id: fresh(), description: "x" },
          version: "1",
        }),
      async () => NO_RIGHT,
    ],
    // Конфлікт бачить лише той, хто має право: замок `FOR UPDATE` не дає
    // рядка ролі без `update`, тож версію ядро не звіряє
    [
      "reader: stale version without update is no-right",
      () =>
        run({
          user: "rd",
          item: { id: key("K1"), description: "x" },
          version: "999",
        }),
      async () => NO_RIGHT,
    ],
    // Обсяги: стан «після» поза обсягом ролі
    [
      "own: assignee changed to a foreign member",
      () =>
        run({
          user: "to",
          item: { id: key("K2"), assignee_id: key("tw@A") },
          version: "current",
        }),
      async () => NEW_CARRIER,
    ],
    [
      "dimension: region changed to a foreign value",
      () =>
        run({
          user: "tr",
          item: { id: key("KR"), region_id: key("r2") },
          version: "current",
        }),
      async () => NEW_CARRIER,
    ],
    [
      "container: project changed to a foreign container",
      () =>
        run({
          user: "tp",
          item: { id: key("KR"), project_id: key("P2") },
          version: "current",
        }),
      async () => NEW_CARRIER,
    ],
    // Носій `NULL` — відмова ядра, не сирий `42501` RLS (`IS NOT TRUE`)
    [
      "dimension: create with an empty region",
      () => run({ user: "tr", item: newTicket(), version: null }),
      async () => NO_RIGHT,
    ],
    [
      "dimension: region cleared on update",
      () =>
        run({
          user: "tr",
          item: { id: key("KR"), region_id: null },
          version: "current",
        }),
      async () => NEW_CARRIER,
    ],
    // ТЧ: id рядка іншого власника — видимий (явна перевірка) і невидимий
    // (`23505` на ключі ТЧ) — одна відмова (спека П4 §6.6)
    [
      "tabular: a visible row of another owner",
      () =>
        run({
          user: "tw",
          item: { id: key("K1"), tabular: { [LINES]: [{ id: key("K2.l1") }] } },
          version: "current",
        }),
      async () => NO_RIGHT,
    ],
    [
      "tabular: an invisible row of tenant B",
      () =>
        run({
          user: "tw",
          item: { id: key("K1"), tabular: { [LINES]: [{ id: key("KB.l1") }] } },
          version: "current",
        }),
      async () => NO_RIGHT,
    ],
    [
      "tabular: duplicate id",
      () => {
        const line = fresh()
        return run({
          user: "tw",
          item: {
            id: key("K1"),
            tabular: { [LINES]: [{ id: line }, { id: line }] },
          },
          version: "current",
        })
      },
      async () => INVALID(`tabular.${LINES}`),
    ],
    // Форма входу ТЧ: невідома ТЧ і `tabular` у довідника без ТЧ — відмова
    // з ключем, а не мовчазний пропуск
    [
      "shape: unknown tabular section",
      () =>
        run({
          user: "tw",
          item: { id: key("K1"), tabular: { no_such: [] } },
          version: "current",
        }),
      async () => INVALID("tabular.no_such"),
    ],
    [
      "shape: tabular on a catalog without tabular sections",
      async () => {
        // Не `TaskComment`: у домені прав він має ТЧ `attachments`, і
        // `tabular: {}` там — чинна порожня зміна, а не відмова форми
        const id = key("invite@A")
        const { rows } = await tx
          .client()
          .query<{ v: string }>(
            "SELECT version::text AS v FROM public.org_member WHERE id = $1",
            [id]
          )
        return outcomeOf(
          await commandAs<{ r: string }>(
            tx.client(),
            claims("me"),
            { action: "update", object: "org_member", root: id },
            "SELECT public.org_member_save($1::jsonb, $2::bigint, NULL::jsonb) AS r",
            { params: [JSON.stringify({ id, tabular: {} }), rows[0]!.v] }
          )
        )
      },
      async () => INVALID("tabular"),
    ],
    // Ключі поза гілкою (спека П4 §6.6) — відмова раніше за грант. На `Ticket`
    // колонка переходу — сама позначка видалення.
    ...(
      [
        ["deletion_mark", true],
        ["version", "5"],
        ["created_by_id", "tw"],
        ["predefined_name", "main"],
        ["no_such_key", 1],
      ] as const
    ).map(
      ([column, value]): [
        string,
        () => Promise<Outcome>,
        () => Promise<Refusal>,
      ] => [
        `keys: ${column} on update`,
        () =>
          run({
            user: "tw",
            item: {
              id: key("K1"),
              [column]: column === "created_by_id" ? key("tw") : value,
            },
            version: "current",
          }),
        async () => INVALID(column),
      ]
    ),
    [
      "keys: deletion_mark on create",
      () =>
        run({
          user: "tw",
          item: newTicket({ deletion_mark: true }),
          version: null,
        }),
      async () => INVALID("deletion_mark"),
    ],
    // `Ref` на невидимий рядок свого тенанта — те саме, що випадковий UUID
    [
      "ref: header parent invisible to TicketOwnWriter",
      () =>
        run({
          user: "to",
          item: { id: key("K3"), parent_id: key("K1") },
          version: "current",
        }),
      async () => INVALID("parent_id"),
    ],
    [
      "ref: header parent is a random id",
      () =>
        run({
          user: "to",
          item: { id: key("K3"), parent_id: fresh() },
          version: "current",
        }),
      async () => INVALID("parent_id"),
    ],
    [
      "ref: tabular row points to an invisible ticket",
      () =>
        run({
          user: "to",
          item: {
            id: key("K2"),
            tabular: { [LINES]: [{ id: fresh(), related_id: key("K1") }] },
          },
          version: "current",
        }),
      async () => INVALID(`tabular.${LINES}.related_id`),
    ],
    [
      "ref: tabular row points to a random id",
      () =>
        run({
          user: "to",
          item: {
            id: key("K2"),
            tabular: { [LINES]: [{ id: fresh(), related_id: fresh() }] },
          },
          version: "current",
        }),
      async () => INVALID(`tabular.${LINES}.related_id`),
    ],
    // Пара перевіряється над рядком «після»: відсутній ключ пари — збережене
    // значення, не `NULL`. Лише `id` — ціль за старим типом; лише тип —
    // новий тип зі старим `id`. `KL` і `KL.l1` — (project, P1), PB — тенанта B
    ...(
      [
        ["header", undefined],
        ["tabular", `tabular.${LINES}.`],
      ] as const
    ).flatMap(
      ([where, prefix]): [
        string,
        () => Promise<Outcome>,
        () => Promise<Refusal>,
      ][] =>
        (
          [
            ["only the id, to a tenant B project", { subject_id: "PB" }],
            ["only the type, with the stored id", { subject_type: "region" }],
          ] as const
        ).map(([name, change]) => [
          `ref: ${where} pair — ${name}`,
          () => {
            // Ключ засіву розв'язується лише під час кейсу: CASES будується
            // при збиранні тестів, раніше за `beforeAll` із засівом
            const value =
              "subject_id" in change
                ? { subject_id: key(change.subject_id) }
                : change
            return run({
              user: "tw",
              item:
                prefix === undefined
                  ? { id: key("KL"), ...value }
                  : {
                      id: key("KL"),
                      tabular: {
                        [LINES]: [
                          { id: key("KL.l1"), ...value },
                          { id: key("KL.l2") },
                        ],
                      },
                    },
              version: "current",
            })
          },
          async () => INVALID(`${prefix ?? ""}subject_id`),
        ])
    ),
    [
      "ref: polymorphic label outside allowed types",
      () =>
        run({
          user: "tw",
          item: newTicket({ subject_type: "ticket", subject_id: key("K1") }),
          version: null,
        }),
      async () => INVALID("subject_type"),
    ],
    // Масив без FK: кожен елемент — видимий рядок того самого скоупу;
    // невидимий — другим, щоб «лише перший елемент» не пройшов
    [
      "scope refs: watchers with a tenant B member second",
      () =>
        run({
          user: "tw",
          item: newTicket({ watchers: [key("tw@A"), key("tb@B")] }),
          version: null,
        }),
      async () => INVALID("watchers"),
    ],
    // Старе `[NULL]`: новизна через `<> ALL` дала б `NULL` і пропустила б
    // учасника тенанта B (новизна — `IS NOT TRUE`)
    [
      "scope refs: watchers [null] → [null, tenant B member]",
      () =>
        run({
          user: "tw",
          item: { id: key("KW"), watchers: [null, key("tb@B")] },
          version: "current",
        }),
      async () => INVALID("watchers"),
    ],
    // Той самий запит, що «межа тенанта», з непорожнім `subject`: умова
    // скоупу `pair` відмовляє раніше за право
    [
      "scope refs: subject of tenant A with org_id of tenant B",
      () =>
        run({
          user: "tp",
          item: newTicket({
            org_id: key("B"),
            project_id: key("P1"),
            subject_type: "project",
            subject_id: key("P1"),
          }),
          version: null,
        }),
      async () => INVALID("subject_id"),
    ],
    // Значення не приводиться до типу колонки (спека П4 §6.6): ключ у `DETAIL`
    [
      "cast: a value of the wrong type",
      () =>
        run({
          user: "tw",
          item: newTicket({ watchers: "maybe" }),
          version: null,
        }),
      async () => INVALID("watchers"),
    ],
    // Позначка видалення
    [
      "mark: predefined row",
      () => mark("tw", "KP", true),
      async () => INVALID("predefined"),
    ],
    [
      "mark: without the right",
      () => mark("rd", "K1", true),
      async () => NO_RIGHT,
    ],
    [
      "mark: p_mark null",
      () => mark("tw", "K1", null),
      async () => INVALID("p_mark"),
    ],
    // Контекст фази звіряється до замка (спека П4 §6.6)
    [
      "context: root of another row",
      () =>
        run({
          user: "tw",
          item: { id: key("K1"), description: "x" },
          version: "current",
          context: { root: key("KR") },
        }),
      async () => CONTEXT,
    ],
    [
      "context: label of another object",
      () =>
        run({
          user: "tw",
          item: { id: key("K1"), description: "x" },
          version: "current",
          context: { object: "project" },
        }),
      async () => CONTEXT,
    ],
    [
      "context: markDeletion under save",
      () =>
        run({
          user: "tw",
          item: { id: key("K1"), description: "x" },
          version: "current",
          context: { action: "markDeletion" },
        }),
      async () => CONTEXT,
    ],
  ]

  it.each(CASES)("refusal: %s", async (_, call, expected) => {
    expect(await call()).toEqual(await expected())
  })

  // CAS за полями (спека П4 §6.6 «Вхід»): база `p_expected_values` — рівно ключі
  // зміни `p_item`; інакше поле без бази записалося б «наосліп». Відмова
  // називає аргумент, а не колонку. Ядро викликане напряму під роллю команд,
  // повз Zod T0 і T3 — захист у глибину від вади верхнього рівня.
  const descriptionOf = async (row: string) =>
    (
      await tx
        .client()
        .query<{ d: string }>(
          `SELECT description AS d FROM public.${TICKET_TABLE} WHERE id = $1`,
          [key(row)]
        )
    ).rows[0]!.d
  const EXPECTED_VALUES = INVALID(E.invalid.expectedValues)
  const casUpdate = async (
    item: Record<string, unknown>,
    expected: (base: string) => unknown,
    version: Version = "current"
  ) =>
    run({
      user: "tw",
      item: { id: key("K1"), ...item },
      version,
      expected: expected(await descriptionOf("K1")),
    })
  it.each([
    [
      "a change key without its base",
      () =>
        casUpdate({ description: "x", watchers: [] }, (d) => ({
          description: d,
        })),
    ],
    [
      "a base key that the change does not have",
      () =>
        casUpdate({ description: "x" }, (d) => ({
          description: d,
          watchers: [],
        })),
    ],
    [
      "a base next to tabular",
      () =>
        casUpdate({ description: "x", tabular: {} }, (d) => ({
          description: d,
        })),
    ],
    ["an empty base of an empty change", () => casUpdate({}, () => ({}))],
    [
      "the key of the table in the base",
      () =>
        casUpdate({ description: "x" }, (d) => ({
          id: key("K1"),
          description: d,
        })),
    ],
    [
      "a base value of the wrong type",
      () => casUpdate({ watchers: [] }, () => ({ watchers: "not an array" })),
    ],
    ["a base that is not an object", () => casUpdate({}, () => [])],
    [
      "a base on create",
      () =>
        run({
          user: "tw",
          item: newTicket({ description: "x" }),
          version: null,
          expected: { description: "" },
        }),
    ],
  ] as const)("fields: %s — p_expected_values", async (_, call) => {
    expect(await call()).toEqual(EXPECTED_VALUES)
  })

  // Замок раніше за поля: `FOR NO KEY UPDATE` застосовує політику
  // `UPDATE USING`, тож ролі без `update` рядка не дає (`no-right`), і до
  // звірки полів ядро не доходить. Перевірку права над «до» перед полями цей
  // кейс не доводить: до неї ядро теж не доходить.
  it("fields: a reader with a wrong base is no-right", async () => {
    expect(
      await run({
        user: "rd",
        item: { id: key("K1"), description: "x" },
        version: "999",
        expected: { description: "not the stored value" },
      })
    ).toEqual(NO_RIGHT)
  })

  // Поля замість версії: застаріла версія з рівною базою проходить, розбіжна
  // база — `conflict fields` з поточною версією в `HINT`.
  it("fields: an equal base passes with a stale version; a different one is conflict fields", async () => {
    expect(
      await casUpdate({ description: "cas" }, (d) => ({ description: d }), "1")
    ).toMatchObject({ row: { id: key("K1"), description: "cas" } })
    expect(
      await casUpdate(
        { description: "cas" },
        (d) => ({ description: `${d}-other` }),
        "1"
      )
    ).toEqual(CONFLICT(E.conflict.fields, await versionOf("K1")))
  })

  // Чужа зміна іншого поля між читанням і записом: база рівна, запис
  // проходить, а «до» — версія рядка під замком, не версія клієнта.
  it("fields: previousVersion is the locked version after a foreign change of another field", async () => {
    const read = await versionOf("K1")
    const client = tx.client()
    const watcher = randomUUID()
    await client.query("SAVEPOINT foreign_change")
    try {
      await client.query(
        `UPDATE public.${TICKET_TABLE} SET watchers = ARRAY[$2]::uuid[] WHERE id = $1`,
        [key("K1"), watcher]
      )
      const locked = await versionOf("K1")
      expect(locked).not.toBe(read)
      const result = await casUpdate(
        { description: "cas" },
        (d) => ({ description: d }),
        read
      )
      expect(result).toEqual({
        row: expect.objectContaining({ id: key("K1"), description: "cas" }),
        previousVersion: locked,
      })
      expect((result as { row: { version: string } }).row.version).not.toBe(
        locked
      )
      // Поле поза командою лишається чужим: його значення клієнт міг не знати.
      const { rows } = await client.query(
        `SELECT watchers = ARRAY[$2]::uuid[] AS kept FROM public.${TICKET_TABLE} WHERE id = $1`,
        [key("K1"), watcher]
      )
      expect(rows).toEqual([{ kept: true }])
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT foreign_change")
    }
  })

  // Відмова за полями не каже, чи існує чужий рядок: та сама для рядка
  // тенанта B і для відсутнього id, без поточної версії в `HINT`.
  it.each([
    ["a row of tenant B", () => key("KB")],
    ["an absent row", () => fresh()],
  ] as const)("fields: %s with a wrong base is no-right", async (_, id) => {
    expect(
      await run({
        user: "tw",
        item: { id: id(), description: "x" },
        version: "999",
        expected: { description: "not the stored value" },
      })
    ).toEqual(NO_RIGHT)
  })

  // Прямий запис повз ядро: `predefined_name` поза грантом — відмова
  // привілею; позначку на `Ticket` під дією `update` відхиляє тригер
  // ефектів, бо вона — колонка переходу `markDeletion`.
  it.each([
    ["predefined_name", GRANT_DENIAL],
    [
      "deletion_mark",
      {
        code: "42501",
        message: "command.forbidden",
        detail: "effect",
        column: "deletion_mark",
      },
    ],
  ] as const)("direct update of %s", async (column, expected) => {
    const value = column === "predefined_name" ? "'other'" : "true"
    const result = await commandAs(
      tx.client(),
      claims("tw"),
      contextOf("update", key("K1")),
      `UPDATE public.${TICKET_TABLE} SET ${column} = ${value} WHERE id = $1`,
      { params: [key("K1")] }
    )
    expect(result).toEqual(expected)
  })

  it("create: row with tabular section and polymorphic subject", async () => {
    const lines = [
      { id: fresh(), line_region_id: key("r1") },
      { id: fresh(), related_id: key("K1") },
    ]
    const item = newTicket({
      description: "new",
      subject_type: "region",
      subject_id: key("r1"),
      tabular: { [LINES]: lines },
    })
    const result = await run({ user: "tw", item, version: null })
    expect(result).toMatchObject({
      id: item.id,
      org_id: key("A"),
      subject_type: "region",
      subject_id: key("r1"),
      created_by_id: key("tw"),
      // `bigint` T3 читає рядком (Рт1)
      version: expect.stringMatching(/^\d+$/),
      tabular: {
        // Скоуп рядка ТЧ — з рядка шапки, не з входу; номер — порядок масиву
        [LINES]: lines.map((line, index) => ({
          id: line.id,
          parent_id: item.id,
          org_id: key("A"),
          line_number: index + 1,
        })),
      },
    })
  })

  // Найменування, колонку якого створила платформа, — NOT NULL DEFAULT '':
  // пропущене значення дає порожній рядок, явний NULL відхиляє сама база.
  it("create: a missing description is an empty string", async () => {
    const item = newTicket({})
    expect(await run({ user: "tw", item, version: null })).toMatchObject({
      id: item.id,
      description: "",
    })
  })

  // Запасна межа: явний NULL відхиляє T3 (`command.invalid`) ще до бази,
  // а ядро, викликане повз нього, — NOT NULL колонки
  it("create: an explicit NULL description is refused by the core", async () => {
    const outcome = await run({
      user: "tw",
      item: newTicket({ description: null }),
      version: null,
    })
    expect(outcome).toMatchObject({ code: "23502" })
  })

  it("update: version grows and comes back as text", async () => {
    const before = await versionOf("K1")
    const result = await run({
      user: "tw",
      item: { id: key("K1"), description: "changed" },
      version: before,
    })
    expect(result).toMatchObject({
      id: key("K1"),
      description: "changed",
      version: expect.stringMatching(/^\d+$/),
    })
    // Версія з послідовності: лише «більша за попередню», не `+1`
    expect(BigInt((result as { version: string }).version)).toBeGreaterThan(
      BigInt(before)
    )
  })

  // Колонку ключа (`code` під `UNIQUE (org_id, code)`) ядро називає в `SET`
  // лише коли вхід змінює її значення (спека П4 §6.6): форма без ключа загубила б зміну
  it("update: changing a unique column by a command passes", async () => {
    const result = await save({
      user: "tw",
      item: { id: key("K1"), code: "renamed" },
      version: "current",
      after: `SELECT code FROM public.${TICKET_TABLE} WHERE id = '${key("K1")}'`,
    })
    expect(result).toEqual({
      rows: [expect.anything()],
      after: [{ code: "renamed" }],
    })
  })

  it("markDeletion: the mark is set", async () => {
    expect(await mark("tw", "K1", true)).toMatchObject({
      id: key("K1"),
      deletion_mark: true,
    })
  })

  // Правка ТЧ одного довідника не чіпає рядків ТЧ іншого, на який роль має
  // `update`: `DELETE` відсутніх рядків обмежений власником
  it("tabular: rows of another owner stay intact; order and removal", async () => {
    const added = fresh()
    const result = await save({
      user: "tw",
      item: {
        id: key("KL"),
        tabular: { [LINES]: [{ id: key("KL.l2") }, { id: added }] },
      },
      version: "current",
      after: `SELECT parent_id, id, line_number FROM public.${LINES} WHERE parent_id IN ('${key("KL")}', '${key("K2")}') ORDER BY parent_id = '${key("K2")}', line_number`,
    })
    expect(result).toEqual({
      rows: [expect.anything()],
      after: [
        { parent_id: key("KL"), id: key("KL.l2"), line_number: 1 },
        { parent_id: key("KL"), id: added, line_number: 2 },
        { parent_id: key("K2"), id: key("K2.l1"), line_number: 1 },
      ],
    })
  })

  // Команда міняє носій права разом із рядками ТЧ: повторний замок шапки після
  // замка рядків судить уже стан «після», і законна зміна не стає відмовою.
  // DB, бо обидва замки проходять політики над щойно зміненими копіями носіїв.
  describe("a carrier changes together with tabular rows", () => {
    /** Рядок ТЧ `kept` і зайвий; команда лишає `kept` і додає новий. */
    const move = async (
      user: string,
      row: string,
      carrier: Record<string, unknown>
    ) => {
      const client = tx.client()
      const [kept, dropped, added] = [fresh(), fresh(), fresh()]
      await client.query("SAVEPOINT carrier_move")
      try {
        await insert(client, "member_region", {
          org_id: key("A"),
          member_id: key("tr@A"),
          region_id: key("r2"),
        })
        await client.query(`DELETE FROM public.${LINES} WHERE parent_id = $1`, [
          key(row),
        ])
        for (const [i, id] of [kept, dropped].entries())
          await insert(client, LINES, {
            id,
            org_id: key("A"),
            parent_id: key(row),
            line_number: i + 1,
          })
        const result = await save({
          user,
          item: {
            id: key(row),
            ...carrier,
            tabular: { [LINES]: [{ id: added }, { id: kept }] },
          },
          version: "current",
          after: `SELECT id FROM public.${LINES} WHERE parent_id = '${key(row)}' ORDER BY line_number`,
        })
        return { result, lines: [{ id: added }, { id: kept }] }
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT carrier_move")
      }
    }

    it.each<[string, string, string, () => Record<string, unknown>]>([
      [
        "a dimension value to another one the actor holds",
        "tr",
        "KR",
        () => ({ region_id: key("r2") }),
      ],
      [
        "a record handed to another person under update@any",
        "tw",
        "K2",
        () => ({ assignee_id: key("tw@A") }),
      ],
    ])("%s passes", async (_, user, row, carrier) => {
      const { result, lines } = await move(user, row, carrier())
      expect(result).toEqual({ rows: [expect.anything()], after: lines })
    })

    it("a record handed to another person under update@own is refused as before", async () => {
      const { result } = await move("to", "K2", {
        assignee_id: key("tw@A"),
      })
      expect(result).toEqual(NEW_CARRIER)
    })
  })

  // Незмінене невидиме значення не перевіряється: `parent_id` K2 (K1) і
  // `related_id` рядка K2.l1 (K1) невидимі для `TicketOwnWriter`. Значення
  // порівнюється зі збереженим рядком, тож і передане знову — незмінене
  it.each([
    ["header column changed", { description: "x" }],
    ["unchanged invisible parent passed again", { parent_id: "K1" }],
    ["tabular row kept without its ref key", { tabular: "K2.l1" }],
    [
      "unchanged invisible tabular ref passed again",
      { tabular: "K2.l1", related_id: "K1" },
    ],
  ] as const)("ref: %s — passes", async (_, change) => {
    const item: Record<string, unknown> = { id: key("K2") }
    if ("description" in change) item.description = change.description
    if ("parent_id" in change) item.parent_id = key(change.parent_id)
    if ("tabular" in change)
      item.tabular = {
        [LINES]: [
          {
            id: key(change.tabular),
            ...("related_id" in change
              ? { related_id: key(change.related_id) }
              : {}),
          },
        ],
      }
    expect(await run({ user: "to", item, version: "current" })).toMatchObject({
      id: key("K2"),
    })
  })

  // Лише тип пари, рівний збереженому: рядок «після» — (project, P1), пара
  // не змінилась і не перевіряється; над самим входом `id` був би `NULL`
  it.each([
    ["header", false],
    ["tabular", true],
  ] as const)(
    "ref: %s pair — only the stored type passed again — passes",
    async (_, tabular) => {
      const value = { subject_type: "project" }
      const item = tabular
        ? {
            id: key("KL"),
            tabular: {
              [LINES]: [{ id: key("KL.l1"), ...value }, { id: key("KL.l2") }],
            },
          }
        : { id: key("KL"), ...value }
      expect(await run({ user: "tw", item, version: "current" })).toMatchObject(
        { id: key("KL"), subject_type: "project", subject_id: key("P1") }
      )
    }
  )

  // Обробник `beforeWrite` шапки на правці лише ТЧ — від ролі команд, не
  // від власника таблиці: `UPDATE` шапки самоприсвоєнням (спека П4 §6.6) його будить
  describe("a column outside the model never leaves the kernel", () => {
    const line = randomUUID()
    const created = randomUUID()
    const lines = () => ({
      [LINES]: [{ id: line, line_region_id: key("r1") }],
    })
    const KINDS: [
      name: string,
      action: string,
      sql: string,
      params: () => Promise<[id: string, ...rest: unknown[]]>,
      answer: "row" | "tabular" | "previous",
    ][] = [
      [
        "create with tabular rows",
        "create",
        "_save($2::jsonb, NULL, NULL)",
        async () => [
          created,
          {
            id: created,
            org_id: key("A"),
            subject_type: "region",
            subject_id: key("r1"),
            tabular: lines(),
          },
        ],
        "tabular",
      ],
      [
        "update by version with tabular rows",
        "update",
        "_save($2::jsonb, $3::bigint, NULL)",
        async () => [
          key("K1"),
          { id: key("K1"), description: "x", tabular: lines() },
          await versionOf("K1"),
        ],
        "tabular",
      ],
      [
        "update by expected fields",
        "update",
        "_save($2::jsonb, 0, $3::jsonb)",
        async () => [
          key("K1"),
          { id: key("K1"), description: "x" },
          { description: "" },
        ],
        "previous",
      ],
      [
        "deletion mark",
        "markDeletion",
        "_mark_deletion($1::uuid, $2::bigint, true)",
        async () => [key("K1"), await versionOf("K1")],
        "row",
      ],
      [
        "lock by expected fields",
        "update",
        "_lock('update', $1::uuid, NULL, $2::jsonb, ARRAY['id', 'description'])",
        async () => [key("K1"), { description: "" }],
        "row",
      ],
    ]

    // Мітка — у сирій відповіді ядра: декодер сервера її мовчки відкинув би.
    it.each(KINDS)("%s", async (_, action, sql, params, answer) => {
      const client = tx.client()
      const [id, ...rest] = await params()
      await client.query("SAVEPOINT outside_column")
      try {
        await addOutsideColumn(client, TICKET_TABLE, LINES)
        const [row, section] = [
          await wholeRowSql(client, TICKET_TABLE),
          await wholeRowSql(client, LINES),
        ]
        const result = await commandAs<{ r: string }>(
          client,
          claims("tw"),
          contextOf(action, id),
          // `$1` згадано завжди: незгаданий параметр Postgres відхиляє.
          `SELECT public.${TICKET_TABLE}${sql} AS r WHERE $1::uuid IS NOT NULL`,
          {
            params: [
              id,
              ...rest.map((p) =>
                typeof p === "string" ? p : JSON.stringify(p)
              ),
            ],
            after:
              `SELECT ${row} AS row, r.${OUTSIDE_COLUMN} AS mark, ` +
              `(SELECT jsonb_agg(${section} ORDER BY r.line_number) FROM public.${LINES} r WHERE r.parent_id = '${id}') AS lines, ` +
              `(SELECT array_agg(DISTINCT l.${OUTSIDE_COLUMN}) FROM public.${LINES} l) AS marks ` +
              `FROM public.${TICKET_TABLE} r WHERE r.id = '${id}'`,
          }
        )
        if (!("rows" in result)) throw new Error(JSON.stringify(result))
        const [stored] = result.after!
        expect(stored).toMatchObject({ mark: OUTSIDE_MARK })
        const raw = result.rows[0]!.r
        expect(raw).not.toContain(OUTSIDE_MARK)
        expect(raw).not.toContain(OUTSIDE_COLUMN)
        // Решта — та сама форма, що й у цілого рядка: ключі й кодування.
        if (answer === "tabular") {
          expect(stored).toMatchObject({ marks: [OUTSIDE_MARK] })
          expect(JSON.parse(raw)).toEqual({
            ...stored!.row,
            tabular: { [LINES]: stored!.lines },
          })
        } else if (answer === "previous") {
          expect(JSON.parse(raw)).toEqual({
            row: stored!.row,
            previousVersion: await versionOf("K1"),
          })
        } else expect(JSON.parse(raw)).toEqual(stored!.row)
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT outside_column")
      }
    })
  })

  it("beforeWrite handler runs as the command role on a tabular-only change", async () => {
    notices.length = 0
    const result = await run({
      user: "tw",
      item: { id: key("KR"), tabular: { [LINES]: [{ id: fresh() }] } },
      version: "current",
    })
    expect(result).toMatchObject({ id: key("KR") })
    // Множина: важлива роль, не кількість спрацювань
    expect([...new Set(notices)]).toEqual([
      `ticket-handler:${PLATFORM_ROLES.command}`,
    ])
  })
})

/**
 * Нескоуплений довідник `Note` з носієм `createdBy.mentor` (спека П4 §6.8): ядро
 * без колонки скоупу, і копія носія від авторства в стані «після» —
 * з функції джерел поточного користувача (спека П4 §6.7), а не з рядка
 * «Користувачів» під командою.
 */
describe("catalog command core: unscoped Note", () => {
  const tx = describeTransaction()
  let ids: Seed = {}

  beforeAll(async () => {
    const result = await compileRights(
      singleTenantRights({
        ...authorCarrier(),
        ...authorCarrier("long"),
        ...noteOwnCreator(),
      })
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    // W — `NoteWriter`; C — `NoteOwnCreator`, сам собі наставник, без
    // права на «Користувачів».
    ids = {}
    for (const user of ["W", "C"]) ids[user] = await signUp(client)
    await client.query("UPDATE public.users SET mentor_id = id WHERE id = $1", [
      ids.C,
    ])
    for (const [user, archetype] of [
      ["W", NOTE_WRITER_ID],
      ["C", NOTE_OWN_CREATOR_ID],
    ] as const)
      await insert(
        client,
        "global_role_assignments",
        assignmentRow(ids[user]!, { archetype })
      )
    ids.N1 = randomUUID()
    await insert(client, "note", {
      id: ids.N1,
      text: "n",
      created_by_id: ids.W,
      updated_by_id: ids.W,
    })
  }, 120_000)

  afterAll(() => tx.close())

  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const claims = (user: string) => claimsFor("user", key(user))
  const noteVersion = async () =>
    (
      await tx
        .client()
        .query<{ v: string }>(
          "SELECT version::text AS v FROM public.note WHERE id = $1",
          [key("N1")]
        )
    ).rows[0]!.v
  const save = async (
    user: string,
    action: string,
    item: Record<string, unknown>,
    version: string | null
  ) =>
    outcomeOf(
      await commandAs<{ r: string }>(
        tx.client(),
        claims(user),
        { action, object: "note", root: item.id as string },
        "SELECT public.note_save($1::jsonb, $2::bigint, NULL::jsonb) AS r",
        { params: [JSON.stringify(item), version] }
      )
    )
  const lines = () => ({
    note_lines: [
      { id: randomUUID(), text: "a" },
      { id: randomUUID(), text: "b" },
    ],
  })

  it("NoteWriter: create with lines", async () => {
    const item = { id: randomUUID(), text: "x", tabular: lines() }
    expect(await save("W", "create", item, null)).toMatchObject({
      id: item.id,
      created_by_id: key("W"),
      tabular: {
        note_lines: [{ line_number: 1 }, { line_number: 2 }],
      },
    })
  })

  it("NoteWriter: update with lines", async () => {
    const item = { id: key("N1"), text: "y", tabular: lines() }
    expect(await save("W", "update", item, await noteVersion())).toMatchObject({
      id: key("N1"),
      text: "y",
      tabular: { note_lines: [{ line_number: 1 }, { line_number: 2 }] },
    })
  })

  it("NoteWriter: markDeletion without the right is no-right", async () => {
    const result = await commandAs(
      tx.client(),
      claims("W"),
      { action: "markDeletion", object: "note", root: key("N1") },
      "SELECT public.note_mark_deletion($1::uuid, $2::bigint, true) AS r",
      { params: [key("N1"), await noteVersion()] }
    )
    expect(result).toEqual(NO_RIGHT)
  })

  // Авторство поза перевіркою видимості, копія — з функції джерел: під
  // командою рядок «Користувачів» для C невидимий, і копія `NULL` дала б
  // хибне `no-right` праву `own`
  it("NoteOwnCreator without read on Users: author carrier copy", async () => {
    const item = { id: randomUUID(), text: "own", tabular: lines() }
    expect(await save("C", "create", item, null)).toMatchObject({
      id: item.id,
      created_by_id: key("C"),
      created_by_id_mentor_id: key("C"),
      tabular: { note_lines: [{ line_number: 1 }, { line_number: 2 }] },
    })
  })

  // Функцію джерел викликає лише роль команд
  it("author sources function is closed to API roles", async () => {
    expect(
      await queryAs(
        tx.client(),
        "user",
        claims("C"),
        "SELECT * FROM simetra.current_user_carrier_sources()"
      )
    ).toEqual({ code: "42501" })
  })
})

/**
 * Обсяг `own` за реквізитом змісту `owner` на «Користувачів» (#235): посилання
 * на себе видиме без права на «Користувачів» (спека П4 §6.6), решта перевірок
 * — як були. A — `ClientOwner`, R — `ClientUsersReader` (бачить «Користувачів»),
 * N — без ролей.
 */
describe("catalog command core: own carrier on Users", () => {
  const tx = describeTransaction()
  let ids: Seed = {}

  beforeAll(async () => {
    const result = await compileRights(singleTenantRights(clientOwner()))
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    ids = {}
    for (const user of ["A", "R", "N"]) ids[user] = await signUp(client)
    for (const [user, archetype] of [
      ["A", CLIENT_OWNER_ID],
      ["R", CLIENT_USERS_READER_ID],
    ] as const)
      await insert(
        client,
        "global_role_assignments",
        assignmentRow(ids[user]!, { archetype })
      )
  }, 120_000)

  afterAll(() => tx.close())

  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const create = async (user: string | null, item: Record<string, unknown>) =>
    outcomeOf(
      await commandAs<{ r: string }>(
        tx.client(),
        user === null ? claimsFor("anonymous") : claimsFor("user", key(user)),
        { action: "create", object: "client", root: item.id as string },
        "SELECT public.client_save($1::jsonb, NULL::bigint, NULL::jsonb) AS r",
        { params: [JSON.stringify(item)] }
      )
    )

  const read =
    (sql: string, params: unknown[], user?: string) =>
    async (client: pg.Client) =>
      user === undefined
        ? (await client.query(sql, params)).rows
        : queryAs(client, "user", claimsFor("user", key(user)), sql, params)

  // Запис і читання — в одній точці збереження: `commandAs` відкочує свою
  it("own create: the stored carrier is the creator; RLS shows it only to them", async () => {
    const id = randomUUID()
    const select = "SELECT id, owner_id FROM public.client WHERE id = $1"
    const { completed, refusal } = await commandSteps(
      tx.client(),
      claimsFor("user", key("A")),
      [
        {
          context: { action: "create", object: "client", root: id },
          sql: "SELECT public.client_save($1::jsonb, NULL::bigint, NULL::jsonb) AS r",
          params: [JSON.stringify({ id, owner_id: key("A") })],
        },
        { check: read(select, [id]) },
        { check: read(select, [id], "A") },
        { check: read(select, [id], "R") },
      ]
    )
    expect(refusal).toBeUndefined()
    const row = { id, owner_id: key("A") }
    expect(completed.slice(1)).toEqual([[row], { rows: [row] }, { rows: [] }])
  })

  // Без права на «Користувачів» чужий рядок невидимий — та сама відмова, що й
  // для відсутньої цілі (спека П4 §6.6)
  it.each([
    ["foreign user", () => key("R")],
    ["absent user", () => randomUUID()],
  ])("own create with a %s as the carrier is invalid", async (_, owner) => {
    const id = randomUUID()
    expect(await create("A", { id, owner_id: owner() })).toEqual(
      INVALID("owner_id")
    )
  })

  it("own create without the carrier is no-right", async () => {
    const id = randomUUID()
    expect(await create("A", { id })).toEqual(NO_RIGHT)
  })

  // Право на «Користувачів» нічого не змінює: свій — успіх, чужий видимий —
  // відмова права, а не посилання
  it("a role with read on Users: own carrier passes, foreign is no-right", async () => {
    const mine = randomUUID()
    expect(await create("R", { id: mine, owner_id: key("R") })).toMatchObject({
      id: mine,
      owner_id: key("R"),
    })
    const foreign = randomUUID()
    expect(await create("R", { id: foreign, owner_id: key("A") })).toEqual(
      NO_RIGHT
    )
  })

  it("no role: create with self as the carrier is no-right", async () => {
    const id = randomUUID()
    expect(await create("N", { id, owner_id: key("N") })).toEqual(NO_RIGHT)
  })

  // В аноніма `current_user_id()` — `NULL`: виняток «на себе» не діє ні для
  // якого id, і порожній носій — відмова права
  it.each([
    ["a user id", () => key("A"), INVALID("owner_id")],
    ["no carrier", () => undefined, NO_RIGHT],
  ])("anonymous create with %s is refused", async (_, owner, refusal) => {
    const id = randomUUID()
    const value = owner()
    expect(
      await create(null, value === undefined ? { id } : { id, owner_id: value })
    ).toEqual(refusal)
  })
})
