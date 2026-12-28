import {
  BATCH_MAX,
  TABULAR_LINES_MAX,
  ZERO_UUID,
  type CommandError,
  type ObjectModule,
  type Operation,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import type { CommandRuntimeOptions } from "../runtime"
import { fullSink } from "./diagnostics-support"
import { failureOf, type Answer } from "./fake-database"
import { prepareInput } from "../phase"
import { COMPANY, ID, OTHER, PREPARE } from "./fixtures"
import {
  CLIENT,
  COMMIT,
  EPOCH,
  OPEN,
  context,
  coreRow,
  session,
  setup,
  type Override,
} from "./harness"
import {
  DOC,
  PRICES,
  RATES,
  STOCK,
  TAGS,
  writeCatalog,
} from "./register-fixtures"

/**
 * Операція `write` регістра в T3 (спека запису регістра §5.3): вхід до бази,
 * оператори фази, відмови ядра шляхами входу. Рівень unit: що саме йде ядру й
 * що виходить назовні; саме ядро доводить `register-write*.db.test.ts`.
 */

type Write = Extract<Operation, { action: "write" }>

const NOTICE = { kind: "InformationRegister" as const, name: "Notice" }
const PERIOD = "2026-03-05T10:00:00Z"
const FILTER = { org: COMPANY, period: PERIOD }
const RECORD = { channel: "web", price: "1.50" }
const write = (rest: Partial<Write> = {}): Write => ({
  action: "write",
  object: PRICES,
  mode: "merge",
  filter: FILTER,
  records: [RECORD],
  ...rest,
})
const create = {
  action: "create",
  object: CLIENT,
  id: ID,
  values: { code: "A", company: COMPANY },
} satisfies Operation

/** Ядро регістра — `void`: порт віддає один рядок з порожнім текстом. */
const kernel: Override = (text) =>
  text.includes('_write"(') ? { rows: [{ r: "" }] } : undefined

const open = (
  override: Override = () => undefined,
  options: Partial<CommandRuntimeOptions> = {}
) =>
  setup((text, params) => override(text, params) ?? kernel(text, params), {
    catalog: writeCatalog,
    ...options,
  })

const refusal = async (
  input: Operation | Operation[],
  options: Partial<CommandRuntimeOptions> = {}
) => {
  const { runtime, db } = await open(undefined, options)
  const error = await failureOf(runtime.run(session, input))
  return { error, calls: db.calls }
}

/** Оператор ядра з параметрами: `args` — фізичні колонки. */
const sent = (
  filter: object,
  records: object[],
  expected: object[] | null,
  mode: string,
  fn = "prices_write"
) => ({
  text: `SELECT "public"."${fn}"($1::jsonb, $2::jsonb, $3::jsonb, $4::text) AS r`,
  params: [
    JSON.stringify(filter),
    JSON.stringify(records),
    expected === null ? null : JSON.stringify(expected),
    mode,
  ],
})
/** Правильний документ, довший за межу `maxBytes` реквізиту `body`. */
const LONG_BODY = {
  type: "doc",
  content: Array.from({ length: 5 }, () => ({ type: "paragraph" })),
}
const WIRE_FILTER = { org_id: COMPANY, period_at: PERIOD }
const WIRE_RECORD = { channel_code: "web", price_value: "1.50" }

describe("write: what the kernel gets", () => {
  // Дія — від режиму: `keepExisting` мусить пройти з самим правом `append`.
  it.each([
    ["replace", "write"],
    ["merge", "write"],
    ["keepExisting", "append"],
  ] as const)(
    "%s: the context names %s, the register and the zero root",
    async (mode, action) => {
      const { runtime, db } = await open()
      const result = await runtime.run(session, write({ mode }))
      expect(db.calls).toEqual([
        ...OPEN,
        context(action, "prices", ZERO_UUID),
        sent(WIRE_FILTER, [WIRE_RECORD], null, mode),
        EPOCH,
        COMMIT,
        { release: false },
      ])
      expect(result.operations).toEqual([
        { row: null, previousVersion: null, writtenVersion: null },
      ])
      expect(result.changes).toEqual([])
    }
  )

  const subject = { type: "Catalog.Region", id: ID }
  const source = { type: "Catalog.Client", id: OTHER }
  const WIRE_SUBJECT = { subject_type: "region", subject_id: ID }
  const WIRE_SOURCE = { source_type: "client", source_id: OTHER }
  it.each<[string, Partial<Write>, ReturnType<typeof sent>]>([
    [
      "an absent expected is NULL",
      {},
      sent(WIRE_FILTER, [WIRE_RECORD], null, "merge"),
    ],
    [
      "an empty expected stays empty",
      { expected: [] },
      sent(WIRE_FILTER, [WIRE_RECORD], [], "merge"),
    ],
    [
      "a pair takes both columns in filter, records and expected",
      {
        filter: { ...FILTER, subject },
        records: [{ ...RECORD, source }],
        expected: [{ channel: "web", source: null }],
      },
      sent(
        { org_id: COMPANY, ...WIRE_SUBJECT, period_at: PERIOD },
        [{ ...WIRE_RECORD, ...WIRE_SOURCE }],
        [{ channel_code: "web", source_type: null, source_id: null }],
        "merge"
      ),
    ],
    [
      "a pair of the key in records and expected; an empty dimension",
      {
        records: [
          { ...RECORD, subject },
          { ...RECORD, subject: null },
        ],
        expected: [{ channel: "web", subject }],
      },
      sent(
        WIRE_FILTER,
        [
          { ...WIRE_SUBJECT, ...WIRE_RECORD },
          { subject_type: null, subject_id: null, ...WIRE_RECORD },
        ],
        [{ ...WIRE_SUBJECT, channel_code: "web" }],
        "merge"
      ),
    ],
    [
      "a replace by an empty dimension with no records",
      { mode: "replace", filter: { org: COMPANY, subject: null }, records: [] },
      sent(
        { org_id: COMPANY, subject_type: null, subject_id: null },
        [],
        null,
        "replace"
      ),
    ],
    [
      "a replace of a register without any key names nothing",
      { object: NOTICE, mode: "replace", filter: {}, records: [] },
      sent({}, [], null, "replace", "notice_write"),
    ],
    [
      // Увесь ключ у `filter`, полів немає: порожній запис — запис, а не
      // порожній набір.
      "an empty record of a register without fields, in expected too",
      {
        object: TAGS,
        filter: { org: COMPANY, channel: "web" },
        records: [{}],
        expected: [{}],
      },
      sent(
        { org_id: COMPANY, channel_code: "web" },
        [{}],
        [{}],
        "merge",
        "tags_write"
      ),
    ],
    [
      // Порівнюють зі збереженим: документ поза профілем у базі не мусить
      // заблокувати запис.
      "a document outside the profile in expected",
      { expected: [{ channel: "web", body: { type: "nope" } }] },
      sent(
        WIRE_FILTER,
        [WIRE_RECORD],
        [{ channel_code: "web", body_doc: { type: "nope" } }],
        "merge"
      ),
    ],
    [
      // Видалення називає всі поля: межа, понижена після запису, інакше
      // лишила б запис назавжди.
      "a stored value over maxBytes in expected of a removal",
      {
        mode: "replace",
        records: [],
        expected: [{ channel: "web", body: LONG_BODY }],
      },
      sent(
        WIRE_FILTER,
        [],
        [{ channel_code: "web", body_doc: LONG_BODY }],
        "replace"
      ),
    ],
  ])("%s", async (_, rest, expected) => {
    const { runtime, db } = await open()
    await runtime.run(session, write(rest))
    expect(
      db.calls.filter((c) => "text" in c && c.text.includes('_write"('))
    ).toEqual([expected])
  })
})

const at = (
  path: string,
  pathKind: CommandError["pathKind"],
  reason?: string
) => ({
  code: "command.invalid",
  path,
  pathKind,
  ...(reason === undefined ? {} : { reason }),
  object: PRICES,
  operationIndex: 0,
  fate: "not_applied",
})
const rows = (count: number) =>
  Array.from({ length: count }, () => ({ ...RECORD }))

describe("write: input refused before the database", () => {
  it.each<[string, object, object]>([
    // Скоуп
    ["no scope", { filter: { period: PERIOD } }, at("filter.org", "record")],
    [
      "an empty scope",
      { filter: { ...FILTER, org: null } },
      at("filter.org", "record"),
    ],
    [
      "the scope in a record",
      { records: [{ ...RECORD, org: OTHER }] },
      at("records.0.org", "record"),
    ],
    // Реквізити й значення
    [
      "a field in filter",
      { filter: { ...FILTER, price: "1" } },
      at("filter.price", "record"),
    ],
    [
      "an unknown attribute in filter",
      { filter: { ...FILTER, nope: 1 } },
      at("filter.nope", "record"),
    ],
    [
      "an unknown attribute in the second record",
      { records: [RECORD, { ...RECORD, channel: "app", nope: 1 }] },
      at("records.1.nope", "record"),
    ],
    [
      "an unknown attribute in expected",
      { expected: [{ channel: "web", nope: 1 }] },
      at("expected.0.nope", "record"),
    ],
    [
      "a value of another type",
      { records: [{ ...RECORD, price: "abc" }] },
      at("records.0.price", "record"),
    ],
    [
      "a pair of an unknown kind",
      {
        filter: { ...FILTER, subject: { type: "Catalog.Nope", id: ID } },
      },
      at("filter.subject", "record"),
    ],
    [
      "a value over its length",
      { records: [{ ...RECORD, note: "123456" }] },
      at("records.0.note", "record"),
    ],
    [
      "a value over maxBytes",
      {
        records: [
          {
            ...RECORD,
            body: LONG_BODY,
          },
        ],
      },
      at("records.0.body", "record", "too-large"),
    ],
    // Межі набору
    [
      "a replace by the scope alone",
      { mode: "replace", filter: { org: COMPANY } },
      at("filter", "structural"),
    ],
    ["a merge of nothing", { records: [] }, at("records", "structural")],
    [
      "a keepExisting of nothing",
      { mode: "keepExisting", records: [] },
      at("records", "structural"),
    ],
    [
      "an attribute of filter in a record, even the same value",
      { records: [{ ...RECORD, period: PERIOD }] },
      at("records.0.period", "record"),
    ],
    [
      "an attribute of filter in expected",
      { expected: [{ channel: "web", period: PERIOD }] },
      at("expected.0.period", "record"),
    ],
    // Ключ, який не буває порожнім
    [
      "no period in a record",
      { filter: { org: COMPANY }, records: [RECORD] },
      at("records.0.period", "record"),
    ],
    [
      "no period in expected",
      {
        filter: { org: COMPANY },
        records: [{ ...RECORD, period: PERIOD }],
        expected: [{ channel: "web" }],
      },
      at("expected.0.period", "record"),
    ],
    [
      "null of a required dimension in filter",
      { filter: { ...FILTER, channel: null }, records: [{ price: "1" }] },
      at("filter.channel", "record"),
    ],
    [
      "null of a required dimension in a record",
      { records: [{ ...RECORD, channel: null }] },
      at("records.0.channel", "record"),
    ],
    [
      "null of a required dimension in expected",
      { expected: [{ channel: null }] },
      at("expected.0.channel", "record"),
    ],
    [
      "an omitted required dimension",
      { records: [{ price: "1" }] },
      at("records.0.channel", "record"),
    ],
    // Форма операції
    [
      "expected in keepExisting",
      { mode: "keepExisting", expected: [] },
      at("expected", "structural", "expected-not-allowed"),
    ],
    ["an unknown mode", { mode: "upsert" }, at("mode", "structural")],
    [
      "records over the limit of the schema",
      { records: rows(TABULAR_LINES_MAX + 1) },
      at("records", "structural", "tabular-too-large"),
    ],
    [
      "expected over the limit of the schema",
      { expected: rows(TABULAR_LINES_MAX + 1) },
      at("expected", "structural", "tabular-too-large"),
    ],
  ])("%s", async (_, rest, expected) => {
    const { error, calls } = await refusal(write(rest))
    expect(error).toEqual(expected)
    expect(calls).toEqual([])
  })

  it.each(["records", "expected"] as const)(
    "%s over maxTabularLines of the runtime",
    async (place) => {
      const { error } = await refusal(write({ [place]: rows(3) }), {
        maxTabularLines: 2,
      })
      expect(error).toEqual(at(place, "structural", "tabular-too-large"))
    }
  )

  // Ціль обирає дія: `write` над об'єктом обійшов би його ядро, хуки й версії.
  it.each<[string, Operation, object]>([
    [
      "write over an object",
      write({ object: CLIENT }),
      { path: "object", operationIndex: 0 },
    ],
    [
      "write over a register the posting writes",
      write({ object: STOCK }),
      { path: "object", operationIndex: 0 },
    ],
    [
      "write over a register without the operation",
      write({ object: RATES }),
      { path: "object", operationIndex: 0 },
    ],
    [
      "create over a register",
      { ...create, object: PRICES },
      { path: "object" },
    ],
  ])("%s has no target", async (_, op, rest) => {
    const { error, calls } = await refusal(op)
    expect(error).toEqual({
      code: "command.invalid",
      pathKind: "structural",
      fate: "not_applied",
      ...rest,
    })
    expect(calls).toEqual([])
  })
})

describe("operationIndex", () => {
  const unknownMode = { ...write(), mode: "upsert" } as unknown as Operation
  // Зміна ключа — дві операції над одним регістром, `object` їх не розрізняє.
  it.each<[string, Operation[], number | undefined]>([
    ["the catalog refuses", [write(), write({ records: [] })], 1],
    ["the schema refuses", [create, write(), unknownMode], 2],
    ["the target is unknown", [create, write({ object: CLIENT })], 1],
    [
      "the schema refuses an unknown target",
      [
        create,
        {
          ...unknownMode,
          object: { ...PRICES, name: "Nowhere" },
        } as Operation,
      ],
      1,
    ],
    [
      "the operation has a foreign key",
      [create, { ...write(), expectedVersion: 1 } as unknown as Operation],
      1,
    ],
    [
      "an object operation has none",
      [write(), { ...create, values: { nope: 1 } }],
      undefined,
    ],
    [
      "a batch over its limit has none",
      Array<Operation>(BATCH_MAX + 1).fill(write()),
      undefined,
    ],
  ])("%s: %#", async (_, input, index) => {
    const { error } = await refusal(input)
    expect(error.code).toBe("command.invalid")
    expect(error.operationIndex).toBe(index)
    // Індекс каже поле, а не початок шляху.
    if (index !== undefined) expect(error.path ?? "").not.toMatch(/^\d/)
  })
})

const dbError = (
  code: string,
  message: string,
  fields: Record<string, string> = {}
): Answer => ({ error: Object.assign(new Error(message), { code, ...fields }) })
const CONFLICT = dbError("P0001", "command.conflict", { detail: "fields" })

/** `n`-й виклик ядра регістра (з нуля) відповідає `answer`. */
const nthWrite = (n: number, answer: Answer): Override => {
  let seen = 0
  return (text) =>
    text.includes('_write"(') && seen++ === n ? answer : undefined
}
const PLACE = {
  object: PRICES,
  operation: "write",
  operationIndex: 0,
  fate: "not_applied",
}

describe("write: refusals of the database", () => {
  const refusedBy = async (answer: Answer, rest: Partial<Write> = {}) => {
    const { runtime } = await open(nthWrite(0, answer))
    return failureOf(runtime.run(session, write(rest)))
  }

  const FULL: Partial<Write> = {
    filter: { ...FILTER, subject: null },
    records: [RECORD, { ...RECORD, channel: "app" }],
    expected: [{ channel: "web" }],
  }
  it.each<[detail: string, path: string, kind: CommandError["pathKind"]]>([
    ["filter", "filter", "structural"],
    ["records", "records", "structural"],
    ["expected", "expected", "structural"],
    ["mode", "mode", "structural"],
    ["filter.org_id", "filter.org", "record"],
    ["records.1", "records.1", "record"],
    ["expected.0", "expected.0", "record"],
    ["records.1.price_value", "records.1.price", "record"],
    ["expected.0.note_text", "expected.0.note", "record"],
    // Колонка мітки — та сама пара
    ["records.0.source_type", "records.0.source", "record"],
    ["records.0.source_id", "records.0.source", "record"],
    // Значення стоїть у `filter`, хоч ядро судить складений запис
    ["records.1.subject_type", "filter.subject", "record"],
    ["records.0.period_at", "filter.period", "record"],
  ])("DETAIL %s is the place %s", async (detail, path, pathKind) => {
    expect(
      await refusedBy(dbError("22023", "command.invalid", { detail }), FULL)
    ).toEqual({ code: "command.invalid", path, pathKind, ...PLACE })
  })

  // `DETAIL` може кинути й SQL-обробник застосунку: дані рядка назовні не йдуть.
  it.each([
    "records.2",
    "records.2.price_value",
    "expected.1",
    "records.01",
    "records.1e0",
    "records.-1",
    "records.+1",
    "records. 1",
    "records.1.",
    "records.",
    "records.1.price",
    "records.1.price_value.x",
    "records.1.secret text",
    "records.price_value",
    "filter.nope",
    "filter.",
    "price_value",
    "p_item",
    "secret text",
    "",
  ])("DETAIL %j is unknown and stays inside", async (detail) => {
    expect(
      await refusedBy(dbError("22023", "command.invalid", { detail }), FULL)
    ).toEqual({ code: "command.invalid", reason: "unknown", ...PLACE })
  })

  it.each<[string, Answer, object]>([
    [
      "NOT NULL",
      dbError("23502", "null value", {
        table: "prices",
        column: "price_value",
      }),
      { code: "command.constraint", kind: "notNull", attributes: ["price"] },
    ],
    [
      "CHECK",
      dbError("23514", "check", {
        table: "prices",
        constraint: "prices_price_check",
      }),
      { code: "command.constraint", kind: "check", attributes: ["price"] },
    ],
    [
      "a foreign key",
      dbError("23503", "fk", {
        table: "prices",
        constraint: "prices_source_fkey",
      }),
      { code: "command.invalid", attributes: ["source"] },
    ],
    [
      "a constraint the catalog does not know",
      dbError("23514", "check", { table: "prices", constraint: "other" }),
      { code: "command.internal" },
    ],
    ["a conflict", CONFLICT, { code: "command.conflict", reason: "fields" }],
    [
      "a missing right",
      dbError("42501", "command.forbidden", { detail: "no-right" }),
      { code: "command.forbidden", reason: "no-right" },
    ],
    [
      "a skipped record",
      dbError("42501", "command.forbidden", { detail: "skipped" }),
      { code: "command.forbidden", reason: "skipped" },
    ],
    [
      "RLS",
      dbError("42501", "new row violates row-level security policy"),
      { code: "command.forbidden", reason: "rls" },
    ],
    ["a busy record", dbError("55P03", "lock"), { code: "command.busy" }],
    [
      "an unexpected error",
      dbError("XX000", "secret text"),
      { code: "command.internal" },
    ],
  ])("%s names the register and the operation", async (_, answer, expected) => {
    expect(await refusedBy(answer)).toEqual({ ...expected, ...PLACE })
  })

  // Межа часу — відмова всього запиту: у якій операції вона застала команду,
  // нічого не каже.
  it("a time limit names no operation", async () => {
    expect(await refusedBy(dbError("57014", "timeout"))).toEqual({
      code: "command.timeout",
      fate: "not_applied",
    })
  })

  // Таблиця об'єкта, яку зачепив обробник: реквізити рахуються від неї.
  it("a constraint of an object table a handler touched keeps that object", async () => {
    expect(
      await refusedBy(
        dbError("23502", "null value", { table: "client", column: "code" })
      )
    ).toMatchObject({ object: CLIENT, attributes: ["code"] })
  })

  it("a register table is unknown to the phase of an object", async () => {
    const { runtime } = await open((text) =>
      text.includes("client_save")
        ? dbError("23502", "null", { table: "prices", column: "price_value" })
        : undefined
    )
    expect(await failureOf(runtime.run(session, create))).toEqual({
      code: "command.internal",
      fate: "not_applied",
    })
  })

  it("the conflict of the second operation has the index 1", async () => {
    const { runtime, db } = await open(nthWrite(1, CONFLICT))
    const error = await failureOf(
      runtime.run(session, [
        write({ mode: "replace", records: [] }),
        write({ expected: [] }),
      ])
    )
    expect(error).toEqual({
      code: "command.conflict",
      reason: "fields",
      ...PLACE,
      operationIndex: 1,
    })
    expect(db.calls.at(-2)).toEqual({ text: "ROLLBACK", params: [] })
  })

  it("the call event names the register", async () => {
    const log = fullSink()
    const { runtime } = await open(nthWrite(0, CONFLICT), { diagnostics: log })
    log.mockClear()
    await failureOf(runtime.run(session, write({ expected: [] })))
    const events = log.mock.calls.flatMap(([records]) =>
      records.map(({ event }) => event)
    )
    expect(events.find(({ name }) => name === "runtime.call")).toMatchObject({
      code: "command.conflict",
      object: writeCatalog.registers!.find((r) => r.name === PRICES.name)!.id,
    })
  })
})

describe("write in a command", () => {
  const onWrite = (
    hook: NonNullable<ObjectModule<object>["onWrite"]>
  ): Partial<CommandRuntimeOptions> => ({
    objectModules: { "Catalog.Client": { onWrite: hook } },
  })

  it("ctx.run gives null, adds no change and sets its own context", async () => {
    const seen: unknown[] = []
    const { runtime, db } = await open(
      undefined,
      onWrite(async ({ ctx }) => {
        seen.push(await ctx.run(write()))
      })
    )
    const result = await runtime.run(session, create)
    expect(seen).toEqual([null])
    expect(result.changes.map((c) => c.object)).toEqual([CLIENT])
    expect(db.calls).toContainEqual(context("write", "prices", ZERO_UUID))
  })

  // Без `object` документ показав би чужий конфлікт як свій, а номер вказав би
  // на операцію, якої клієнт не надсилав.
  it.each<[string, Write, Answer, object]>([
    [
      "a conflict",
      write(),
      CONFLICT,
      { code: "command.conflict", reason: "fields", operation: "write" },
    ],
    [
      "an input the catalog refuses",
      write({ records: [] }),
      {},
      { code: "command.invalid", path: "records", pathKind: "structural" },
    ],
    [
      "an input the schema refuses",
      write({ mode: "keepExisting", expected: [] }),
      {},
      {
        code: "command.invalid",
        path: "expected",
        pathKind: "structural",
        reason: "expected-not-allowed",
      },
    ],
  ])(
    "%s of ctx.run names the register and no index",
    async (_, op, answer, expected) => {
      const { runtime } = await open(
        nthWrite(0, answer),
        onWrite(async ({ ctx }) => {
          await ctx.run(op)
        })
      )
      expect(
        await failureOf(
          runtime.run(session, [create, { ...create, id: OTHER }])
        )
      ).toEqual({ ...expected, object: PRICES, fate: "not_applied" })
    }
  )

  // `ctx.run` уже лічить фазу: другий лік зменшив би межу вдвічі.
  it("counts a phase of ctx.run once", async () => {
    const { runtime, db } = await open(
      undefined,
      onWrite(async ({ ctx }) => {
        for (let i = 0; i < BATCH_MAX; i++) await ctx.run(write())
      })
    )
    await runtime.run(session, create)
    expect(
      db.calls.filter((c) => "text" in c && c.text.includes("prices_write"))
    ).toHaveLength(BATCH_MAX)
  })

  // Сигнал регістра шле ядро: фаза не лічиться й режиму злиття не вмикає.
  it("stays out of the signal merge", async () => {
    const { runtime, db } = await open(undefined, { signalMergeThreshold: 2 })
    await runtime.run(session, [write(), write(), create])
    expect(
      db.calls.filter((c) => "text" in c && c.text.includes("signal_mode"))
    ).toHaveLength(1)
  })

  describe("the version epoch of the caller", () => {
    const versionEpoch = "c".repeat(64)
    it("is refused for the object of the batch, not for the register", async () => {
      const { runtime } = await open((text) =>
        text.includes("client_save") ? { rows: [{ r: coreRow() }] } : undefined
      )
      expect(
        await failureOf(
          runtime.run(
            session,
            [
              write(),
              {
                action: "update",
                object: CLIENT,
                id: ID,
                expectedVersion: 1,
                values: { code: "B" },
              },
            ],
            { versionEpoch }
          )
        )
      ).toEqual({
        code: "command.conflict",
        reason: "version",
        object: CLIENT,
        fate: "not_applied",
      })
    })

    it("does not touch a batch of writes", async () => {
      const { runtime } = await open()
      const { operations } = await runtime.run(session, [write()], {
        versionEpoch,
      })
      expect(operations).toHaveLength(1)
    })
  })

  // Місце операції в пакеті спільне для всіх: зсунуте на `write`, воно відібрало б
  // в `update` проведеного документа його `post`, і сервер провів би його двічі.
  it("keeps the places of the operations after it", () => {
    const row = { object: DOC, id: ID }
    const prepared = prepareInput(
      writeCatalog,
      [
        write(),
        { ...row, action: "update", expectedVersion: 1, values: { code: "B" } },
        { ...row, action: "post" },
      ],
      PREPARE
    )
    expect(prepared[1]).toMatchObject({ reposting: "client" })
  })
})
