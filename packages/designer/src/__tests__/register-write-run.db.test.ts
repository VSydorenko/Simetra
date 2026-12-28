import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  SIGNAL_OUTBOX,
  quoteIdent,
  type MetadataRef,
  type ObjectModule,
  type Operation,
} from "simetra/model"
import {
  fromPgPool,
  type CommandRuntime,
  type CommandRuntimeOptions,
} from "simetra/server"
import {
  ROLE_FILE,
  grant,
  role,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import { heldPostingTarget } from "./posting-runtime.support"
import {
  commandRefusal,
  recordingDatabase,
  seedMember,
  seedRuntimeActor,
  seedUnderMaintenance,
  sessionOf,
} from "./support/db"
import { heldLogin, runtime, type Env } from "./tenant-creation.support"

/**
 * Операція `write` регістра через `runtime.run` і `ctx.run` (спека запису
 * регістра §5.3). Саме ядро доводить `register-write*.db.test.ts` прямими
 * викликами; тут — лише те, що додає рантайм: спільна транзакція з об'єктом,
 * контекст, з яким ядро погоджується, повтор команди й сигнал поза злиттям. DB,
 * бо відкат, права, замки й `40001` дає Postgres. Засів один на файл; кожен кейс
 * бере власне значення виміру, тож записи інших його не зачіпають.
 */

const QUOTE: MetadataRef = { kind: "Document", name: "Quote" }
const TARIFFS: MetadataRef = { kind: "InformationRegister", name: "Tariffs" }
const RATES: MetadataRef = { kind: "InformationRegister", name: "DayRates" }
const TAGS: MetadataRef = { kind: "InformationRegister", name: "ItemTags" }
const WRITER = uuid(99401)
const JOURNAL = uuid(99402)

const field = (n: number, name: string, rest: object = {}) => ({
  id: uuid(n),
  name,
  physicalName: name,
  type: "Integer",
  ...rest,
})

const layer = (): Layer => ({
  "information-registers/Tariffs/Tariffs.meta.json": {
    id: uuid(99410),
    kind: "InformationRegister",
    name: "Tariffs",
    physicalName: "tariffs",
    kindLabel: "tariffs",
    scope: "org",
    dimensions: [field(99411, "item")],
    resources: [field(99412, "amount", { required: true })],
  },
  "information-registers/DayRates/DayRates.meta.json": {
    id: uuid(99430),
    kind: "InformationRegister",
    name: "DayRates",
    physicalName: "day_rates",
    kindLabel: "day_rates",
    scope: "org",
    periodicity: "Day",
    dimensions: [field(99431, "item")],
    resources: [field(99432, "amount")],
    attributes: [field(99433, "note")],
  },
  // Лише ключ
  "information-registers/ItemTags/ItemTags.meta.json": {
    id: uuid(99440),
    kind: "InformationRegister",
    name: "ItemTags",
    physicalName: "item_tags",
    kindLabel: "item_tags",
    scope: "org",
    dimensions: [field(99441, "item")],
  },
  "documents/Quote/Quote.meta.json": {
    id: uuid(99420),
    kind: "Document",
    name: "Quote",
    physicalName: "quote",
    kindLabel: "quote",
    scope: "org",
    numbering: { autonumber: false },
    attributes: [field(99421, "item")],
  },
  [ROLE_FILE("TariffWriter")]: role(
    WRITER,
    "TariffWriter",
    { scopeKind: "org" },
    {
      grants: [
        grant([QUOTE], ["read", "create", "update"], "any"),
        grant([TARIFFS, RATES, TAGS], ["read", "append", "write"], "any"),
      ],
    }
  ),
  // Журнал: лише додає й записів не бачить
  [ROLE_FILE("TariffJournal")]: role(
    JOURNAL,
    "TariffJournal",
    { scopeKind: "org" },
    { grants: [grant([TARIFFS], ["append"], "any")] }
  ),
})

const target = heldPostingTarget(layer())
let url = ""
const login = heldLogin(() => url, "register_write")
let env: Env
let commands: CommandRuntime
let org = ""
let foreignOrg = ""
let writer = ""
let journal = ""

/** Рантайм; замок чекає довше за типове: гонку тримає сам тест. */
const open = (
  options: Partial<CommandRuntimeOptions> = {},
  database = fromPgPool(env.direct)
) =>
  runtime(env, database, {
    objectModules: {},
    lockTimeoutMs: 20_000,
    ...options,
  })
const hooked = (
  onWrite: NonNullable<ObjectModule<object>["onWrite"]>
): Promise<CommandRuntime> =>
  open({ objectModules: { "Document.Quote": { onWrite } } })

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  org = env.users.org!
  writer = (await seedMember(env.owner, [org], [WRITER])).user
  journal = (await seedMember(env.owner, [org], [JOURNAL])).user
  foreignOrg = (await seedRuntimeActor(env.owner, [WRITER])).org
  commands = await open()
}, 120_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

type Write = Extract<Operation, { action: "write" }>
const write = (rest: Partial<Write>): Write => ({
  action: "write",
  object: TARIFFS,
  mode: "merge",
  filter: { org },
  records: [],
  ...rest,
})
const quote = (item: number) =>
  ({
    action: "create",
    object: QUOTE,
    id: randomUUID(),
    values: { org, date: "2026-03-05T10:00:00Z", item },
  }) satisfies Operation

/** Збережене за значенням виміру — власником, повз RLS. */
const stored = async (item: number) => {
  const { rows: tariffs } = await env.owner.query<{ amount: number }>(
    "SELECT amount FROM public.tariffs WHERE item = $1 ORDER BY amount",
    [item]
  )
  const { rows: quotes } = await env.owner.query(
    "SELECT id FROM public.quote WHERE item = $1",
    [item]
  )
  return { tariffs: tariffs.map((r) => r.amount), quotes: quotes.length }
}

describe("one transaction with the object", () => {
  it("a batch of an object and a write commits both", async () => {
    const result = await commands.run(sessionOf(writer), [
      quote(1),
      write({ records: [{ item: 1, amount: 10 }] }),
    ])
    expect(result.operations[1]!.row).toBeNull()
    expect(result.changes.map((c) => c.object)).toEqual([QUOTE])
    expect(await stored(1)).toEqual({ tariffs: [10], quotes: 1 })
  })

  const good = () => write({ records: [{ item: 2, amount: 10 }] })
  // Обов'язкового ресурсу немає: `NOT NULL` судить лише база.
  const bad = () => write({ records: [{ item: 3 }] })
  const refusal = {
    code: "command.constraint",
    kind: "notNull",
    attributes: ["amount"],
    object: TARIFFS,
    operation: "write",
    fate: "not_applied",
  }

  it("a refused write of a batch rolls back the object and the write before it", async () => {
    expect(
      await commandRefusal(
        commands.run(sessionOf(writer), [quote(2), good(), bad()])
      )
    ).toEqual({ ...refusal, operationIndex: 2 })
    expect(await stored(2)).toEqual({ tariffs: [], quotes: 0 })
  })

  it("a refused write of ctx.run rolls back the object and the write before it", async () => {
    let first: unknown = "not run"
    const nested = await hooked(async ({ ctx }) => {
      first = await ctx.run(good())
      await ctx.run(bad())
    })
    expect(
      await commandRefusal(nested.run(sessionOf(writer), quote(2)))
    ).toEqual(refusal)
    // Перший запис справді пройшов: відмовив другий.
    expect(first).toBeNull()
    expect(await stored(2)).toEqual({ tariffs: [], quotes: 0 })
  })
})

// Те, на що спирається форма запису: увесь ключ, разом з періодом, у `filter`.
describe("the whole key in filter", () => {
  const ITEM = 9
  const FIELDS = { amount: 10, note: 5 }
  const key = (day: number) => ({
    org,
    item: ITEM,
    period: `2026-03-0${day}T12:00:00Z`,
  })
  const add = (day: number, fields: object) =>
    write({
      object: RATES,
      filter: key(day),
      records: [{ ...fields }],
      expected: [],
    })
  const move = (from: number, to: number) => [
    write({
      object: RATES,
      mode: "replace",
      filter: key(from),
      records: [],
      expected: [FIELDS],
    }),
    add(to, FIELDS),
  ]
  const rates = async () => {
    const { rows } = await env.owner.query<{ period: Date; amount: number }>(
      "SELECT period, amount FROM public.day_rates WHERE item = $1 ORDER BY period",
      [ITEM]
    )
    // Початок дня — у поясі проєкту: пів доби далі це той самий день і в UTC.
    return rows.map((r) => [
      new Date(r.period.getTime() + 43_200_000).getUTCDate(),
      r.amount,
    ])
  }

  it("a change of the key moves the record; a taken key rolls it back", async () => {
    await commands.run(sessionOf(writer), add(1, FIELDS))
    await commands.run(sessionOf(writer), move(1, 2))
    expect(await rates()).toEqual([[2, 10]])

    await commands.run(sessionOf(writer), add(3, { amount: 30, note: 1 }))
    expect(
      await commandRefusal(commands.run(sessionOf(writer), move(2, 3)))
    ).toEqual({
      code: "command.conflict",
      reason: "fields",
      object: RATES,
      operation: "write",
      operationIndex: 1,
      fate: "not_applied",
    })
    expect(await rates()).toEqual([
      [2, 10],
      [3, 30],
    ])
  })

  it("a register without fields takes an empty record, in expected too", async () => {
    const tag = (expected: object[]) =>
      commands.run(
        sessionOf(writer),
        write({
          object: TAGS,
          filter: { org, item: ITEM },
          records: [{}],
          expected: expected as Record<string, unknown>[],
        })
      )
    await tag([])
    await tag([{}])
    // `[]` — «тут нічого немає», і це вже неправда.
    expect(await commandRefusal(tag([]))).toMatchObject({
      code: "command.conflict",
      object: TAGS,
    })
    const { rows } = await env.owner.query("SELECT item FROM public.item_tags")
    expect(rows).toEqual([{ item: ITEM }])
  })
})

describe("rights", () => {
  it("a write into a tenant the user is not in is refused", async () => {
    for (const mode of ["merge", "keepExisting", "replace"] as const)
      expect(
        await commandRefusal(
          commands.run(
            sessionOf(writer),
            write({
              mode,
              filter: { org: foreignOrg, item: 4 },
              records: [{ amount: 1 }],
            })
          )
        )
      ).toMatchObject({ code: "command.forbidden", object: TARIFFS })
    expect(await stored(4)).toEqual({ tariffs: [], quotes: 0 })
  })

  // Дію й корінь контексту дає T3, а ядро звіряє їх з режимом: розбіжність дала
  // б `command.context`, а не право.
  it("a role with append alone adds records and never merges them", async () => {
    const records = [{ item: 5, amount: 1 }]
    await commands.run(
      sessionOf(journal),
      write({ mode: "keepExisting", records })
    )
    expect(await stored(5)).toEqual({ tariffs: [1], quotes: 0 })
    expect(
      await commandRefusal(
        commands.run(
          sessionOf(journal),
          write({ records: [{ item: 5, amount: 2 }] })
        )
      )
    ).toMatchObject({
      code: "command.forbidden",
      reason: "no-right",
      object: TARIFFS,
      operation: "write",
    })
    expect(await stored(5)).toEqual({ tariffs: [1], quotes: 0 })
  })
})

/** Чекає, доки сесія цієї бази стане на замок. */
async function someoneWaits(): Promise<void> {
  for (let waited = 0; waited < 10_000; waited += 25) {
    const { rows } = await env.owner.query(
      `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
        WHERE a.datname = current_database() AND NOT l.granted`
    )
    if (rows.length > 0) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("nobody waited on a lock")
}

/**
 * Перша команда виконує `held` у хуку документа й тримає транзакцію, доки
 * друга, `behind`, не стане на її замок; далі `between`, і перша комітить.
 */
async function raced(
  held: Write,
  behind: () => Promise<unknown>,
  between: () => Promise<unknown> = async () => undefined
): Promise<Promise<unknown>> {
  let release = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  let wrote = () => {}
  const written = new Promise<void>((resolve) => (wrote = resolve))
  const holder = await hooked(async ({ ctx }) => {
    await ctx.run(held)
    wrote()
    await gate
  })
  const first = holder.run(sessionOf(writer), quote(0))
  let second: Promise<unknown> | undefined
  try {
    await Promise.race([written, first])
    second = behind()
    second.catch(() => undefined)
    await someoneWaits()
    await between()
  } finally {
    release()
    await first
  }
  return second
}

describe("parallel commands", () => {
  it("a right revoked while a replace waits for the set is command.forbidden", async () => {
    const { user, members } = await seedMember(env.owner, [org], [WRITER])
    const set = write({ mode: "replace", filter: { org, item: 6 } })
    const error = await commandRefusal(
      raced(
        { ...set, records: [{ amount: 1 }] },
        // Порожня заміна без суду після замка «успішно» не видалила б нічого.
        () => commands.run(sessionOf(user), set),
        () =>
          seedUnderMaintenance(env.owner, async () => {
            await env.owner.query(
              "DELETE FROM public.org_role_assignments WHERE subject = $1",
              [members[0]]
            )
          })
      )
    )
    expect(error).toMatchObject({
      code: "command.forbidden",
      reason: "no-right",
      object: TARIFFS,
      operationIndex: 0,
    })
    expect((await stored(6)).tariffs).toEqual([1])
  })

  it("two first writes of one key, both sure there is none: the second repeats and conflicts", async () => {
    const { database, statements } = recordingDatabase(fromPgPool(env.direct))
    const second = await open({}, database)
    const claim = (amount: number) =>
      write({ records: [{ item: 7, amount }], expected: [] })
    const error = await commandRefusal(
      raced(claim(1), () => second.run(sessionOf(writer), claim(2)))
    )
    expect(error).toEqual({
      code: "command.conflict",
      reason: "fields",
      object: TARIFFS,
      operation: "write",
      operationIndex: 0,
      fate: "not_applied",
    })
    // Повтор справді був: перша спроба впала на гонці, друга — на звірці.
    expect(
      statements
        .filter((s) => s.text.includes('"tariffs_write"'))
        .map((s) => s.failed?.code)
    ).toEqual(["40001", "P0001"])
    expect((await stored(7)).tariffs).toEqual([1])
  })
})

it("a write after the signals were merged still signals its register", async () => {
  const outbox = `${quoteIdent(SIGNAL_OUTBOX.schema)}.${quoteIdent(SIGNAL_OUTBOX.name)}`
  const { rows: last } = await env.owner.query<{ id: string }>(
    `SELECT coalesce(max(id), 0)::text AS id FROM ${outbox}`
  )
  const { database, statements } = recordingDatabase(fromPgPool(env.direct))
  const merging = await open({ signalMergeThreshold: 1 }, database)
  await merging.run(sessionOf(writer), [
    quote(8),
    write({ records: [{ item: 8, amount: 1 }] }),
    write({ records: [{ item: 8, amount: 2 }] }),
  ])
  // Стан: режим злиття ввімкнено раніше за обидва записи.
  const texts = statements.map((s) => s.text)
  const merged = texts.findIndex((t) => t.includes("'merge'"))
  expect(merged).toBeGreaterThan(-1)
  expect(merged).toBeLessThan(
    texts.findIndex((t) => t.includes('"tariffs_write"'))
  )
  const { rows } = await env.owner.query<{ object: string; op: string }>(
    `SELECT payload -> 'data' ->> 'object' AS object, payload -> 'data' ->> 'op' AS op
       FROM ${outbox} WHERE id > $1::bigint AND payload ->> 'channel' LIKE '%' || $2 || '%'
      ORDER BY id`,
    [last[0]!.id, uuid(99410)]
  )
  const signal = { object: uuid(99410), op: "invalidate" }
  expect(rows).toEqual([signal, signal])
})
