import { describe, expect, it } from "vitest"
import type pg from "pg"
import { attribute, document } from "../../src/compiler/__tests__/helpers"
import {
  registersK4,
  unscopedRegistersK4,
} from "../../src/compiler/__tests__/fixtures/registers-k4"
import { withRollback } from "./connection"
import { planNodes } from "./explain-plan"
import { testProvider } from "./profile"
import {
  type Row,
  deploy,
  insert,
  organization,
  verify,
} from "./register-totals.support"

/**
 * Коректність віртуальних таблиць регістрів накопичення К5a (спека
 * «Регістри» §5.2, кейси К-1…К-6): DB, бо доказ — що виконує сам Postgres
 * над тілами, які він інлайнить, і над підсумками, які веде тригер К4.
 * Оракул — пряма сума рухів, написана тут: без місяців, поясу, `totals` і
 * без нічого з генератора. Рухи пише власник напряму (Р-К4-10).
 */

/** Ресурс регістра: ім'я колонки й масштаб (оракул рахує в мінорних одиницях). */
interface Resource {
  name: string
  scale: number
}

/** Регістр, яким його бачить тест: таблиця рухів, ключ результату, ресурси. */
interface Shape {
  table: string
  /** Колонки ключа результату; тест читає їх текстом. */
  key: string[]
  resources: Resource[]
  /** Регістр залишків: рух має вид (прихід чи витрата). */
  balance: boolean
}

const STOCK_KEY = ["org_id", "label", "at", "blob", "amount", "tags"]
const QTY: Resource = { name: "qty", scale: 3 }

/** `Stock` фікстури К4: один ресурс. */
const STOCK: Shape = {
  table: "stock",
  key: STOCK_KEY,
  resources: [QTY],
  balance: true,
}
/** `Stock` варіанта К5a: другий ресурс `cost` і другий реєстратор `Act`. */
const STOCK_K5A: Shape = {
  ...STOCK,
  resources: [QTY, { name: "cost", scale: 2 }],
}
const SALES: Shape = {
  table: "sales",
  key: ["org_id", "label"],
  resources: [QTY],
  balance: false,
}
const CASH: Shape = {
  table: "cash",
  key: ["org_id"],
  resources: [QTY],
  balance: true,
}
const UNSCOPED_STOCK: Shape = {
  table: "stock",
  key: ["label", "day"],
  resources: [QTY],
  balance: true,
}
const UNSCOPED_CASH: Shape = {
  table: "cash",
  key: [],
  resources: [QTY],
  balance: true,
}

/**
 * Варіант фікстури К4: `Stock` з другим ресурсом (рядок зникає, лише коли
 * нульові всі ресурси) і другим реєстратором `Act` (мітка `act` у кортежі
 * межі стоїть перед `sale`).
 */
function registersK5a(): Map<string, string> {
  const files = registersK4(testProvider())
  const path = "accumulation-registers/Stock/Stock.meta.json"
  const stock = JSON.parse(files.get(path)!) as {
    resources: unknown[]
    recorderTypes: unknown[]
  }
  stock.resources.push(
    attribute("cost", { type: "Numeric", precision: 15, scale: 2 })
  )
  stock.recorderTypes.push({ kind: "Document", name: "Act" })
  files.set(path, JSON.stringify(stock))
  files.set(
    "documents/Act/Act.meta.json",
    JSON.stringify(
      document("Act", { scope: "org", numbering: { autonumber: false } })
    )
  )
  return files
}

/** Рух у формі оракула: ключ текстом, момент у мс, ресурси в мінорних одиницях. */
interface Movement {
  key: Record<string, string | null>
  period: number
  type: string
  id: string
  active: boolean
  receipt: boolean
  amounts: number[]
}

/** Мінорні одиниці → текст `numeric(p, scale)`, як його друкує Postgres. */
function decimal(minor: number, scale: number): string {
  const unit = 10 ** scale
  const abs = Math.abs(minor)
  const fraction = String(abs % unit).padStart(scale, "0")
  return `${minor < 0 ? "-" : ""}${Math.floor(abs / unit)}.${fraction}`
}

const ms = (iso: string) => Date.parse(iso)
const iso = (moment: number | null) =>
  moment === null ? null : new Date(moment).toISOString()

/** Ідентифікатор реєстратора: зростає з `n` (порядок uuid — побайтовий). */
const recorderId = (n: number) =>
  `a0000000-0000-4000-8000-${n.toString().padStart(12, "0")}`

/** Записує рухи регістра; номер рядка — порядковий, тож ключ рухів унікальний. */
async function write(
  client: pg.Client,
  shape: Shape,
  movements: readonly Movement[]
): Promise<void> {
  const rows: Row[] = movements.map((m, i) => ({
    ...Object.fromEntries(shape.key.map((k) => [k, m.key[k] ?? null])),
    period: iso(m.period),
    recorder_type: m.type,
    recorder_id: m.id,
    line_number: i + 1,
    active: m.active,
    ...(shape.balance
      ? { movement_type: m.receipt ? "Receipt" : "Expense" }
      : {}),
    ...Object.fromEntries(
      shape.resources.map((r, j) => [r.name, decimal(m.amounts[j]!, r.scale)])
    ),
  }))
  await insert(client, shape.table, rows)
}

/** Межа залишку з реєстратором (Р-К5a-2): заданий, коли не `NULL` обидва. */
interface Recorder {
  type: string | null
  id: string | null
  inclusive?: boolean
}

/**
 * Рух входить у залишок на момент `at`: без реєстратора — `period <= at`;
 * з ним — кортеж `(period, тип, id)` менший за межу (з `inclusive` — не
 * більший). Мітки й uuid порівнюються побайтово (колляція "C").
 */
function counted(m: Movement, at: number | null, recorder?: Recorder) {
  if (at === null) return true
  if (recorder?.type == null || recorder.id == null) return m.period <= at
  if (m.period !== at) return m.period < at
  if (m.type !== recorder.type) return m.type < recorder.type
  return recorder.inclusive === true ? m.id <= recorder.id : m.id < recorder.id
}

const signed = (m: Movement, j: number) =>
  m.receipt ? m.amounts[j]! : -m.amounts[j]!

/** Групування активних рухів за ключем результату. */
function grouped(shape: Shape, movements: readonly Movement[]) {
  const groups = new Map<string, Movement[]>()
  for (const m of movements) {
    if (!m.active) continue
    const id = JSON.stringify(shape.key.map((k) => m.key[k] ?? null))
    groups.set(id, [...(groups.get(id) ?? []), m])
  }
  return [...groups.values()].map((group) => ({
    key: Object.fromEntries(
      shape.key.map((k) => [k, group[0]!.key[k] ?? null])
    ),
    group,
  }))
}

const total = (group: Movement[], take: (m: Movement) => number) =>
  group.reduce((s, m) => s + take(m), 0)

/** Оракул `<reg>_balance`: рядок зникає, лише коли нульові всі ресурси. */
function balanceOracle(
  shape: Shape,
  movements: readonly Movement[],
  at: number | null,
  recorder?: Recorder
): Row[] {
  return grouped(shape, movements).flatMap(({ key, group }) => {
    const sums = shape.resources.map((_, j) =>
      total(group, (m) => (counted(m, at, recorder) ? signed(m, j) : 0))
    )
    if (sums.every((s) => s === 0)) return []
    return [
      {
        ...key,
        ...Object.fromEntries(
          shape.resources.map((r, j) => [r.name, decimal(sums[j]!, r.scale)])
        ),
      },
    ]
  })
}

const within = (m: Movement, from: number | null, to: number | null) =>
  (from === null || m.period >= from) && (to === null || m.period <= to)

/**
 * Оракул `<reg>_balance_and_turnovers`: залишок до `from` (строго), прихід
 * і витрата `[from, to]`; рядок зникає, коли нульові всі міри всіх ресурсів.
 */
function balanceAndTurnoversOracle(
  shape: Shape,
  movements: readonly Movement[],
  from: number | null,
  to: number | null
): Row[] {
  return grouped(shape, movements).flatMap(({ key, group }) => {
    const measures = shape.resources.map((_, j) => {
      const opening = total(group, (m) =>
        from !== null && m.period < from ? signed(m, j) : 0
      )
      const receipt = total(group, (m) =>
        m.receipt && within(m, from, to) ? m.amounts[j]! : 0
      )
      const expense = total(group, (m) =>
        !m.receipt && within(m, from, to) ? m.amounts[j]! : 0
      )
      return { opening, receipt, expense }
    })
    if (measures.every((m) => !m.opening && !m.receipt && !m.expense)) return []
    return [
      {
        ...key,
        ...Object.fromEntries(
          shape.resources.flatMap((r, j) => {
            const { opening, receipt, expense } = measures[j]!
            return [
              [`${r.name}_opening`, decimal(opening, r.scale)],
              [`${r.name}_receipt`, decimal(receipt, r.scale)],
              [`${r.name}_expense`, decimal(expense, r.scale)],
              [
                `${r.name}_closing`,
                decimal(opening + receipt - expense, r.scale),
              ],
            ]
          })
        ),
      },
    ]
  })
}

/** Оракул `<reg>_turnovers`: нетто `[from, to]`, нульовий рядок зникає. */
function turnoversOracle(
  shape: Shape,
  movements: readonly Movement[],
  from: number | null,
  to: number | null
): Row[] {
  return grouped(shape, movements).flatMap(({ key, group }) => {
    const sums = shape.resources.map((_, j) =>
      total(group, (m) => (within(m, from, to) ? m.amounts[j]! : 0))
    )
    if (sums.every((s) => s === 0)) return []
    return [
      {
        ...key,
        ...Object.fromEntries(
          shape.resources.map((r, j) => [r.name, decimal(sums[j]!, r.scale)])
        ),
      },
    ]
  })
}

/** Рядки в сталому порядку: порівнюється множина, а не порядок функції. */
const sorted = (rows: readonly Row[]): Row[] =>
  [...rows].sort((a, b) => {
    const x = JSON.stringify(Object.entries(a).sort())
    const y = JSON.stringify(Object.entries(b).sort())
    return x < y ? -1 : x > y ? 1 : 0
  })

/** Колонки результату текстом: ключ і міри ресурсів. */
function selectList(shape: Shape, measures: string[]): string {
  return [
    ...shape.key.map((k) => `${k}::text AS ${k}`),
    ...shape.resources.flatMap((r) =>
      measures.map((m) => {
        const column = m === "" ? r.name : `${r.name}_${m}`
        return `${column}::text AS ${column}`
      })
    ),
  ].join(", ")
}

async function read(
  client: pg.Client,
  sql: string,
  params: unknown[]
): Promise<Row[]> {
  return sorted((await client.query(sql, params)).rows as Row[])
}

/** `<reg>_balance` з усіма чотирма аргументами. */
function balance(
  client: pg.Client,
  shape: Shape,
  at: number | null,
  recorder?: Recorder
): Promise<Row[]> {
  return read(
    client,
    `SELECT ${selectList(shape, [""])}
       FROM public.${shape.table}_balance($1::timestamptz, $2::text, $3::uuid, $4::boolean)`,
    [
      iso(at),
      recorder?.type ?? null,
      recorder?.id ?? null,
      recorder?.inclusive ?? false,
    ]
  )
}

function balanceAndTurnovers(
  client: pg.Client,
  shape: Shape,
  from: number | null,
  to: number | null
): Promise<Row[]> {
  return read(
    client,
    `SELECT ${selectList(shape, ["opening", "receipt", "expense", "closing"])}
       FROM public.${shape.table}_balance_and_turnovers($1::timestamptz, $2::timestamptz)`,
    [iso(from), iso(to)]
  )
}

function turnovers(
  client: pg.Client,
  shape: Shape,
  from: number | null,
  to: number | null
): Promise<Row[]> {
  return read(
    client,
    `SELECT ${selectList(shape, [""])}
       FROM public.${shape.table}_turnovers($1::timestamptz, $2::timestamptz)`,
    [iso(from), iso(to)]
  )
}

/** Звірка функції з оракулом; повідомлення називає функцію й точку. */
async function expectBalance(
  client: pg.Client,
  shape: Shape,
  movements: readonly Movement[],
  at: number | null,
  recorder?: Recorder
): Promise<Row[]> {
  const actual = await balance(client, shape, at, recorder)
  expect(
    actual,
    `${shape.table}_balance(${iso(at)}, ${JSON.stringify(recorder ?? null)})`
  ).toEqual(sorted(balanceOracle(shape, movements, at, recorder)))
  return actual
}

async function expectPeriod(
  client: pg.Client,
  shape: Shape,
  movements: readonly Movement[],
  from: number | null,
  to: number | null
): Promise<Row[]> {
  const label = `(${iso(from)}, ${iso(to)})`
  if (shape.balance) {
    const actual = await balanceAndTurnovers(client, shape, from, to)
    expect(actual, `${shape.table}_balance_and_turnovers${label}`).toEqual(
      sorted(balanceAndTurnoversOracle(shape, movements, from, to))
    )
    return actual
  }
  const actual = await turnovers(client, shape, from, to)
  expect(actual, `${shape.table}_turnovers${label}`).toEqual(
    sorted(turnoversOracle(shape, movements, from, to))
  )
  return actual
}

/** Рух з типовими полями: активний прихід `sale` реєстратора 1. */
function movement(
  key: Record<string, string | null>,
  period: string | number,
  amounts: number[],
  overrides: Partial<Movement> = {}
): Movement {
  return {
    key,
    period: typeof period === "number" ? period : ms(period),
    type: "sale",
    id: recorderId(1),
    active: true,
    receipt: true,
    amounts,
    ...overrides,
  }
}

/**
 * Початки місяців у поясі проєкту фікстури (Київ, UTC+2, з 29 березня
 * UTC+3) — літерали, не обчислення поясом.
 */
const KYIV_MONTH = {
  jan: ms("2025-12-31T22:00:00Z"),
  feb: ms("2026-01-31T22:00:00Z"),
  mar: ms("2026-02-28T22:00:00Z"),
  apr: ms("2026-03-31T21:00:00Z"),
  may: ms("2026-04-30T21:00:00Z"),
}

/** Детермінований генератор (mulberry32): той самий набір у кожному прогоні. */
function seeded(seed: number) {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

async function now(client: pg.Client): Promise<number> {
  const { rows } = await client.query<{ now: Date }>("SELECT now() AS now")
  return rows[0]!.now.getTime()
}

describe("register virtual tables: K-1 the oracle on a seeded set", () => {
  it("balance, balance_and_turnovers and turnovers equal the direct sum of movements on a grid of moments", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK5a())
      const orgs = [await organization(client), await organization(client)]
      const current = await now(client)
      const random = seeded(579)
      const pick = <T>(items: readonly T[]) =>
        items[Math.floor(random() * items.length)]!
      const start = ms("2025-12-31T18:00:00Z")
      const span = ms("2026-05-01T00:00:00Z") - start
      const minute = 60_000
      const randomPeriod = () =>
        start + Math.floor((random() * span) / minute) * minute
      const recorders = [1, 2, 3, 4].flatMap((n) =>
        ["sale", "act"].map((type) => ({ type, id: recorderId(n) }))
      )

      const stockKey = (org: string, label: string) => ({
        org_id: org,
        label,
        amount: null as string | null,
      })
      const stock: Movement[] = []
      for (const org of orgs)
        for (let i = 0; i < 60; i += 1) {
          const recorder = pick(recorders)
          stock.push(
            movement(
              {
                ...stockKey(org, pick(["a", "b", "c"])),
                amount: pick([null, "1"]),
              },
              randomPeriod(),
              [
                1000 * (1 + Math.floor(random() * 9)),
                Math.floor(random() * 500),
              ],
              {
                ...recorder,
                active: random() < 0.85,
                receipt: random() < 0.55,
              }
            )
          )
        }
      const [org] = orgs as [string, string]
      stock.push(
        // Ключ з нульовим залишком: рядка `totals` немає, обороти є.
        movement(stockKey(org, "zero"), "2026-01-10T10:00:00Z", [5000, 100]),
        movement(stockKey(org, "zero"), "2026-03-10T10:00:00Z", [5000, 100], {
          receipt: false,
        }),
        // Місяць з нульовим сальдо.
        movement(stockKey(org, "even"), "2026-01-05T10:00:00Z", [1000, 0]),
        movement(stockKey(org, "even"), "2026-02-05T10:00:00Z", [4000, 0]),
        movement(stockKey(org, "even"), "2026-02-25T10:00:00Z", [4000, 0], {
          receipt: false,
        }),
        // Перший ресурс нульовий, другий — ні: рядок лишається.
        movement(stockKey(org, "half"), "2026-01-12T10:00:00Z", [2000, 100]),
        movement(stockKey(org, "half"), "2026-02-03T10:00:00Z", [2000, 0], {
          receipt: false,
        }),
        // Неактивний прихід і витрата в місяці моменту після нього.
        movement(stockKey(org, "a"), "2026-02-20T10:00:00Z", [9000, 900], {
          active: false,
        }),
        movement(stockKey(org, "a"), "2026-02-20T10:00:00Z", [3000, 300], {
          receipt: false,
          id: recorderId(2),
        }),
        // Рівно на початку місяця в поясі проєкту й 23:30 UTC останнього дня.
        movement(stockKey(org, "b"), KYIV_MONTH.mar, [6000, 0]),
        movement(stockKey(org, "b"), "2026-01-31T23:30:00Z", [7000, 0]),
        // Після «зараз»: момент «зараз» не збігається з `NULL`.
        movement(stockKey(org, "c"), current + 86_400_000, [3000, 0]),
        movement(stockKey(org, "c"), current + 40 * 86_400_000, [1000, 0], {
          receipt: false,
        })
      )
      await write(client, STOCK_K5A, stock)

      const sales: Movement[] = []
      for (const o of orgs)
        for (let i = 0; i < 40; i += 1)
          sales.push(
            movement(
              { org_id: o, label: pick(["a", "b"]) },
              randomPeriod(),
              [1000 * (Math.floor(random() * 19) - 9)],
              { id: recorderId(1 + i), active: random() < 0.85 }
            )
          )
      sales.push(
        movement(
          { org_id: org, label: "zero" },
          "2026-01-10T10:00:00Z",
          [5000]
        ),
        movement(
          { org_id: org, label: "zero" },
          "2026-03-10T10:00:00Z",
          [-5000]
        ),
        movement({ org_id: org, label: "b" }, KYIV_MONTH.feb, [6000], {
          id: recorderId(99),
        }),
        movement({ org_id: org, label: "c" }, current + 86_400_000, [3000], {
          id: recorderId(99),
        })
      )
      await write(client, SALES, sales)

      const months = Object.values(KYIV_MONTH)
      const exact = [
        ms("2026-02-20T10:00:00Z"),
        ms("2026-01-31T23:30:00Z"),
        stock[17]!.period,
      ]
      const moments = [
        null,
        ms("2025-12-01T00:00:00Z"),
        ...months,
        ...months.map((m) => m - 1),
        ...["01", "02", "03", "04"].map((m) => ms(`2026-${m}-15T12:00:00Z`)),
        ...exact,
        current,
      ]
      for (const at of moments)
        await expectBalance(client, STOCK_K5A, stock, at)
      // Межа рівно на русі: кортеж реєстратора, без нього й з половиною пари.
      for (const m of [stock[17]!, stock[60]!, stock.at(-5)!]) {
        for (const inclusive of [false, true])
          await expectBalance(client, STOCK_K5A, stock, m.period, {
            type: m.type,
            id: m.id,
            inclusive,
          })
        await expectBalance(client, STOCK_K5A, stock, m.period, {
          type: m.type,
          id: null,
          inclusive: true,
        })
      }

      const bounds = [
        null,
        KYIV_MONTH.jan,
        ms("2026-01-15T12:00:00Z"),
        KYIV_MONTH.feb,
        KYIV_MONTH.mar - 1,
        ms("2026-03-15T12:00:00Z"),
        ms("2026-02-20T10:00:00Z"),
        KYIV_MONTH.may - 1,
        current,
      ]
      for (const from of bounds)
        for (const to of bounds) {
          await expectPeriod(client, STOCK_K5A, stock, from, to)
          await expectPeriod(client, SALES, sales, from, to)
        }

      // Набір справді має випадки, заради яких засіяний.
      const all = await balance(client, STOCK_K5A, null)
      expect(all.some((r) => r.label === "zero")).toBe(false)
      expect(
        all.find((r) => r.org_id === org && r.label === "half")
      ).toMatchObject({ qty: "0.000", cost: "1.00" })
      expect(
        (await balance(client, STOCK_K5A, ms("2026-02-15T12:00:00Z"))).find(
          (r) => r.org_id === org && r.label === "zero"
        )
      ).toMatchObject({ qty: "5.000" })
    })
  })
})

/** Мінорні одиниці `qty` (масштаб 3) як текст. */
const qty = (units: number) => decimal(units * 1000, 3)

describe("register virtual tables: K-2 the moment bound with a recorder", () => {
  it("the recorder tuple orders movements of one period; without a full pair the bound is the moment itself", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK5a())
      const org = await organization(client)
      const at = ms("2026-02-10T12:00:00Z")
      const doc = recorderId(5)
      const key = { org_id: org, label: "k" }
      const m = (
        period: number | string,
        units: number,
        type: string,
        id: string
      ) => movement(key, period, [units * 1000, 0], { type, id })
      // Степені двійки: сума називає, які рухи увійшли.
      const movements = [
        m("2026-01-10T10:00:00Z", 128, "sale", recorderId(1)),
        m(at - 1000, 32, "sale", recorderId(7)),
        // `act` < `sale`: рух стоїть перед документом, хоч його id більший.
        m(at, 16, "act", recorderId(9)),
        m(at, 1, "sale", recorderId(3)),
        m(at, 2, "sale", doc),
        m(at, 4, "sale", doc),
        m(at, 8, "sale", recorderId(7)),
        m(at + 1000, 64, "sale", recorderId(3)),
        m("2026-03-10T10:00:00Z", 256, "sale", recorderId(1)),
      ]
      await write(client, STOCK_K5A, movements)
      const sum = async (recorder?: Recorder) =>
        (await expectBalance(client, STOCK_K5A, movements, at, recorder)).map(
          (r) => r.qty
        )

      expect(await sum({ type: "sale", id: doc })).toEqual([qty(177)])
      expect(await sum({ type: "sale", id: doc, inclusive: true })).toEqual([
        qty(183),
      ])
      expect(await sum({ type: "act", id: recorderId(9) })).toEqual([qty(160)])
      expect(
        await sum({ type: "act", id: recorderId(9), inclusive: true })
      ).toEqual([qty(176)])
      // Без реєстратора рух на самому моменті входить; половина пари — те
      // саме, і `p_inclusive` тоді не діє. Половина пари з міткою, меншою
      // за мітки рухів моменту, відрізняє межу без реєстратора від кортежу:
      // порівняння рядків з `NULL` інших половин не розрізняє.
      expect(await sum()).toEqual([qty(191)])
      for (const recorder of [
        { type: "act", id: null },
        { type: "sale", id: null, inclusive: true },
        { type: null, id: doc, inclusive: true },
        { type: null, id: null, inclusive: true },
      ])
        expect(await sum(recorder)).toEqual([qty(191)])
      // Мітка межі порівнюється побайтово: `Sale` < `act` < `sale`, тож
      // кожен рух моменту — у хвості (у колляції бази `sale` < `Sale`).
      expect(await sum({ type: "Sale", id: doc })).toEqual([qty(160)])
      // Колляція аргумента порядку не змінює: аргумент типової колляції
      // поступився б колляції "C" колонки й сам, а явна інша колляція
      // викликача — лише `COLLATE "C"` у межі.
      const collated = await client.query<{ qty: string }>(
        `SELECT qty::text AS qty
           FROM public.stock_balance($1::timestamptz, $2::text COLLATE "und-x-icu", $3::uuid, false)`,
        [iso(at), "Sale", doc]
      )
      expect(collated.rows).toEqual([{ qty: qty(160) }])
      // Типовий `p_inclusive` — `false`.
      const { rows } = await client.query<{ qty: string }>(
        "SELECT qty::text AS qty FROM public.stock_balance($1::timestamptz, 'sale', $2::uuid)",
        [iso(at), doc]
      )
      expect(rows).toEqual([{ qty: qty(177) }])
    })
  })
})

describe("register virtual tables: K-3 the month in the project time zone", () => {
  it("around 23:30 UTC on the last day of a month the session time zone does not move the tail", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      // Пояс сесії відмінний від поясу проєкту (Київ, UTC+2).
      await client.query("SET LOCAL TimeZone = 'UTC'")
      const org = await organization(client)
      const periods: [string, number][] = [
        ["2026-01-10T10:00:00Z", 1],
        // 23:30 за Києвом — ще січень.
        ["2026-01-31T21:30:00Z", 2],
        // 01:30 1 лютого за Києвом — уже лютий, у UTC — ще січень.
        ["2026-01-31T23:30:00Z", 4],
        ["2026-02-15T10:00:00Z", 8],
        ["2026-03-05T10:00:00Z", 16],
      ]
      const stock = periods.map(([period, units], i) =>
        movement({ org_id: org, label: "m" }, period, [units * 1000], {
          id: recorderId(i + 1),
        })
      )
      const sales = periods.map(([period, units], i) =>
        movement({ org_id: org, label: "m" }, period, [units * 1000], {
          id: recorderId(i + 1),
        })
      )
      await write(client, STOCK, stock)
      await write(client, SALES, sales)

      for (const [at, units] of [
        ["2026-01-31T21:45:00Z", 3],
        ["2026-01-31T22:00:00Z", 3],
        ["2026-01-31T23:00:00Z", 3],
        ["2026-01-31T23:30:00Z", 7],
        ["2026-01-31T23:45:00Z", 7],
        ["2026-02-01T00:30:00Z", 7],
      ] as const)
        expect(
          (await expectBalance(client, STOCK, stock, ms(at))).map((r) => r.qty)
        ).toEqual([qty(units)])

      for (const [from, to, opening, receipt] of [
        ["2026-01-31T23:45:00Z", "2026-02-20T00:00:00Z", 7, 8],
        ["2026-01-15T00:00:00Z", "2026-01-31T23:45:00Z", 1, 6],
        ["2026-01-31T23:00:00Z", "2026-01-31T23:45:00Z", 3, 4],
      ] as const) {
        const rows = await expectPeriod(client, STOCK, stock, ms(from), ms(to))
        expect(rows.map((r) => [r.qty_opening, r.qty_receipt])).toEqual([
          [qty(opening), qty(receipt)],
        ])
        const net = await expectPeriod(client, SALES, sales, ms(from), ms(to))
        expect(net.map((r) => r.qty)).toEqual([qty(receipt)])
      }
    })
  })
})

describe("register virtual tables: K-4 the price of formula B", () => {
  it("a corrupted totals row is found by verify and shows in a past balance", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = await organization(client)
      const key = { org_id: org, label: "x" }
      const movements = [
        movement(key, "2026-01-10T10:00:00Z", [10_000]),
        movement(key, "2026-02-10T10:00:00Z", [3000], {
          receipt: false,
          id: recorderId(2),
        }),
        movement(key, "2026-03-10T10:00:00Z", [5000], { id: recorderId(3) }),
      ]
      await write(client, STOCK, movements)
      await client.query(
        "UPDATE public.stock_totals SET qty = qty + 100 WHERE org_id = $1",
        [org]
      )
      const row = { ...key, at: null, blob: null, amount: null, tags: null }
      expect(await verify(client, "stock")).toEqual([
        {
          part: "totals",
          key: row,
          expected: { qty: 12 },
          actual: { qty: 112 },
        },
      ])
      // Залишок рахується від `totals` назад: псування переходить у минуле
      // рівно на свою величину, а пряма сума рухів його не бачить.
      const past = ms("2026-02-20T00:00:00Z")
      expect(balanceOracle(STOCK, movements, past)).toEqual([
        { ...row, qty: qty(7) },
      ])
      expect(await balance(client, STOCK, past)).toEqual([
        { ...row, qty: qty(107) },
      ])
      const before = ms("2026-01-01T00:00:00Z")
      expect(balanceOracle(STOCK, movements, before)).toEqual([])
      expect(await balance(client, STOCK, before)).toEqual([
        { ...row, qty: qty(100) },
      ])
    })
  })
})

/** Сценарій форми ключа: фікстура, регістр, рухи й літеральний результат. */
interface KeyForm {
  files: () => Map<string, string>
  shape: Shape
  scoped: boolean
  movements: (orgs: string[]) => Movement[]
  /** Результат `balance(NULL)` чи `turnovers(NULL, NULL)` — літерал. */
  expected: (orgs: string[]) => Row[]
}

const dims = { at: null, blob: null, amount: null, tags: null }

const KEY_FORMS: [string, KeyForm][] = [
  [
    "an unscoped register keyed by dimensions",
    {
      files: () => unscopedRegistersK4(testProvider()),
      shape: UNSCOPED_STOCK,
      scoped: false,
      movements: () => [
        movement(
          { label: "x", day: "2026-01-10" },
          "2026-01-10T10:00:00Z",
          [2000]
        ),
        movement(
          { label: "x", day: "2026-01-10" },
          "2026-02-10T10:00:00Z",
          [1000],
          { receipt: false, id: recorderId(2) }
        ),
        movement(
          { label: "x", day: "2026-01-11" },
          "2026-01-20T10:00:00Z",
          [5000]
        ),
        movement({ label: null, day: null }, "2026-02-01T10:00:00Z", [1000]),
      ],
      expected: () => [
        { label: null, day: null, qty: qty(1) },
        { label: "x", day: "2026-01-10", qty: qty(1) },
        { label: "x", day: "2026-01-11", qty: qty(5) },
      ],
    },
  ],
  [
    "an unscoped register without dimensions is a singleton that vanishes at zero",
    {
      files: () => unscopedRegistersK4(testProvider()),
      shape: UNSCOPED_CASH,
      scoped: false,
      movements: () => [
        movement({}, "2026-01-10T10:00:00Z", [5000]),
        movement({}, "2026-02-10T10:00:00Z", [5000], {
          receipt: false,
          id: recorderId(2),
        }),
      ],
      expected: () => [],
    },
  ],
  [
    "a scoped register without dimensions is keyed by the carrier",
    {
      files: () => registersK4(testProvider()),
      shape: CASH,
      scoped: true,
      movements: ([a, b]) => [
        movement({ org_id: a! }, "2026-01-10T10:00:00Z", [4000]),
        movement({ org_id: b! }, "2026-01-10T10:00:00Z", [4000], {
          id: recorderId(2),
        }),
        movement({ org_id: b! }, "2026-02-10T10:00:00Z", [1000], {
          receipt: false,
          id: recorderId(3),
        }),
      ],
      expected: ([a, b]) => [
        { org_id: a!, qty: qty(4) },
        { org_id: b!, qty: qty(3) },
      ],
    },
  ],
  [
    "a NULL dimension is one row",
    {
      files: () => registersK4(testProvider()),
      shape: STOCK,
      scoped: true,
      movements: ([a]) => [
        movement({ org_id: a!, label: null }, "2026-01-10T10:00:00Z", [1000]),
        movement({ org_id: a!, label: null }, "2026-02-10T10:00:00Z", [2000], {
          id: recorderId(2),
        }),
        movement({ org_id: a!, label: "x" }, "2026-02-10T10:00:00Z", [4000], {
          id: recorderId(2),
        }),
      ],
      expected: ([a]) => [
        { org_id: a!, label: null, ...dims, qty: qty(3) },
        { org_id: a!, label: "x", ...dims, qty: qty(4) },
      ],
    },
  ],
  [
    "a turnover register has turnovers and no totals",
    {
      files: () => registersK4(testProvider()),
      shape: SALES,
      scoped: true,
      movements: ([a, b]) => [
        movement({ org_id: a!, label: "x" }, "2026-01-10T10:00:00Z", [4000]),
        movement({ org_id: b!, label: "x" }, "2026-01-10T10:00:00Z", [4000], {
          id: recorderId(2),
        }),
        movement({ org_id: b!, label: "x" }, "2026-02-10T10:00:00Z", [-1000], {
          id: recorderId(3),
        }),
      ],
      expected: ([a, b]) => [
        { org_id: a!, label: "x", qty: qty(4) },
        { org_id: b!, label: "x", qty: qty(3) },
      ],
    },
  ],
]

describe("register virtual tables: K-5 key forms", () => {
  it.each(KEY_FORMS)("%s", async (_, form) => {
    await withRollback(async (client) => {
      await deploy(client, form.files())
      const orgs = form.scoped
        ? [await organization(client), await organization(client)]
        : []
      const movements = form.movements(orgs)
      await write(client, form.shape, movements)
      const all = form.shape.balance
        ? await expectBalance(client, form.shape, movements, null)
        : await expectPeriod(client, form.shape, movements, null, null)
      expect(all).toEqual(sorted(form.expected(orgs)))
      const moments = [
        null,
        ms("2026-01-20T00:00:00Z"),
        ms("2026-02-20T00:00:00Z"),
      ]
      for (const at of moments) {
        if (form.shape.balance)
          await expectBalance(client, form.shape, movements, at)
        for (const to of moments)
          await expectPeriod(client, form.shape, movements, at, to)
      }
      if (!form.shape.balance) {
        const { rows } = await client.query(
          `SELECT to_regclass('public.${form.shape.table}_totals') AS totals,
                  to_regproc('public.${form.shape.table}_balance') AS balance`
        )
        expect(rows).toEqual([{ totals: null, balance: null }])
      }
    })
  })
})

describe("register virtual tables: K-6 period bounds", () => {
  it("whole months come from turnovers, edges from movements; an inverted or open period follows the oracle", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK5a())
      const org = await organization(client)
      const entries: [number | string, number][] = [
        ["2026-01-20T10:00:00Z", 1],
        // Рівно на початку лютого й березня в поясі проєкту, і останній
        // момент лютого.
        [KYIV_MONTH.feb, 2],
        ["2026-02-14T10:00:00Z", 4],
        [KYIV_MONTH.mar - 1, 8],
        [KYIV_MONTH.mar, -16],
        ["2026-03-15T10:00:00Z", 32],
        ["2026-04-10T10:00:00Z", 64],
      ]
      const stock = entries.map(([period, units], i) =>
        movement(
          { org_id: org, label: "e" },
          period,
          [Math.abs(units) * 1000, 0],
          { receipt: units > 0, id: recorderId(i + 1) }
        )
      )
      const sales = entries.map(([period, units], i) =>
        movement({ org_id: org, label: "e" }, period, [units * 1000], {
          id: recorderId(i + 1),
        })
      )
      await write(client, STOCK_K5A, stock)
      await write(client, SALES, sales)

      const jan20 = ms("2026-01-20T10:00:00Z")
      const apr10 = ms("2026-04-10T10:00:00Z")
      const cases: [
        number | null,
        number | null,
        [number, number, number, number],
        number | null,
      ][] = [
        // Один місяць, межі — рівно його початок і останній момент.
        [KYIV_MONTH.feb, KYIV_MONTH.mar - 1, [1, 14, 0, 15], 14],
        // Верхній край — рівно рух на початку наступного місяця.
        [KYIV_MONTH.feb, KYIV_MONTH.mar, [1, 14, 16, -1], -2],
        // Цілий березень — з оборотів, краї — з рухів.
        [KYIV_MONTH.feb, apr10, [1, 110, 16, 95], 94],
        [jan20, apr10, [0, 111, 16, 95], 95],
        // `p_from > p_to`: порожній період, `closing = opening`.
        [
          ms("2026-03-15T10:00:00Z"),
          ms("2026-02-14T10:00:00Z"),
          [-1, 0, 0, -1],
          null,
        ],
        [
          ms("2026-02-20T00:00:00Z"),
          ms("2026-02-10T00:00:00Z"),
          [7, 0, 0, 7],
          null,
        ],
        // Відкриті межі.
        [null, KYIV_MONTH.mar - 1, [0, 15, 0, 15], 15],
        [KYIV_MONTH.mar, null, [15, 96, 16, 95], 80],
        [null, null, [0, 111, 16, 95], 95],
      ]
      for (const [from, to, measures, net] of cases) {
        const rows = await expectPeriod(client, STOCK_K5A, stock, from, to)
        expect(
          rows.map((r) => [
            r.qty_opening,
            r.qty_receipt,
            r.qty_expense,
            r.qty_closing,
          ]),
          `${iso(from)}..${iso(to)}`
        ).toEqual([measures.map(qty)])
        expect(
          (await expectPeriod(client, SALES, sales, from, to)).map(
            (r) => r.qty
          ),
          `${iso(from)}..${iso(to)}`
        ).toEqual(net === null ? [] : [qty(net)])
      }
    })
  })
})

// Ш-3 (спека «Регістри» §5.5, швидкодія): залишок по тенанту на момент читає
// гілку оборотів покривним індексом `turnovers_month` (місяць в умові
// індексу), а гілку хвоста — індексом рухів з `period` в умові. Тип скану не
// фіксується: тест у транзакції без `VACUUM`, карта видимості порожня.
describe("register virtual tables: Ш-3 the balance of one tenant at a moment", () => {
  it("the turnovers branch reads the covering index by month, the tail reads the movements index by period", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      await client.query(
        `INSERT INTO public.organization (id) SELECT gen_random_uuid() FROM generate_series(1, 100)`
      )
      // 100 тенантів по 50 ключів у п'ять місяців: без індексів тенанта
      // читання скануло б усе.
      await client.query(
        `WITH o AS (SELECT id FROM public.organization),
              s AS (INSERT INTO public.sale (org_id, date, posted) SELECT id, now(), true FROM o RETURNING id, org_id)
         INSERT INTO public.stock (org_id, period, recorder_type, recorder_id, line_number, movement_type, label, qty)
         SELECT s.org_id, make_timestamptz(2026, m, 15, 12, 0, 0, 'UTC'), 'sale', s.id, (m - 1) * 50 + g, 'Receipt', 'k' || g, 1
           FROM s, generate_series(1, 50) g, generate_series(1, 5) m`
      )
      await client.query(
        "ANALYZE public.stock, public.stock_totals, public.stock_turnovers_month"
      )
      const org = (
        await client.query<{ id: string }>(
          "SELECT id FROM public.organization LIMIT 1"
        )
      ).rows[0]!.id
      // Покривний індекс Р-К5a-9 — єдиний індекс `turnovers_month` з INCLUDE.
      const covering = (
        await client.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes
            WHERE schemaname = 'public' AND tablename = 'stock_turnovers_month'
              AND indexdef LIKE '%INCLUDE%'`
        )
      ).rows.map((r) => r.indexname)
      expect(covering).toHaveLength(1)
      const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (FORMAT JSON) SELECT * FROM public.stock_balance('2026-03-20T00:00:00Z'::timestamptz, NULL::text, NULL::uuid, false) WHERE org_id = $1`,
        [org]
      )
      const nodes = planNodes(rows[0]!["QUERY PLAN"])
      const arms = (relation: string) =>
        nodes.filter((n) => n.relation === relation).flatMap((n) => n.arms)
      expect(
        arms("stock_turnovers_month").some(
          (arm) => arm.index === covering[0] && arm.condition.includes("month")
        ),
        "turnovers_month"
      ).toBe(true)
      expect(
        arms("stock").some((arm) => arm.condition.includes("period")),
        "stock"
      ).toBe(true)
    })
  })
})
