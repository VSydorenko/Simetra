import { expect } from "vitest"
import type pg from "pg"
import { attribute, document } from "../../src/compiler/__tests__/helpers"
import { registersK4 } from "../../src/compiler/__tests__/fixtures/registers-k4"
import { type Row, insert } from "./register-totals.support"

/**
 * Оракул віртуальних таблиць регістрів накопичення (`docs/architecture/registers.md`
 * «Віртуальні таблиці»): пряма сума рухів, написана тут — без місяців, поясу,
 * `totals` і без нічого з генератора; рядки рухів, виклики функцій і звірка з
 * оракулом. Спільний для DB-тестів коректності й безпеки віртуальних таблиць.
 */

/** Ресурс регістра: ім'я колонки й масштаб (оракул рахує в мінорних одиницях). */
export interface Resource {
  name: string
  scale: number
}

/** Регістр, яким його бачить тест: таблиця рухів, ключ результату, ресурси. */
export interface Shape {
  table: string
  /** Колонки ключа результату; тест читає їх текстом. */
  key: string[]
  resources: Resource[]
  /** Регістр залишків: рух має вид (прихід чи витрата). */
  balance: boolean
  /** Пояс проєкту фікстури; без поля — Київ. */
  timezone?: string
}

/** Періодичності `turnoversByPeriod` — літерали, а не перелік моделі. */
export const PERIODICITIES = [
  "day",
  "month",
  "quarter",
  "year",
  "recorder",
] as const
export type Periodicity = (typeof PERIODICITIES)[number]

const STOCK_KEY = ["org_id", "label", "at", "blob", "amount", "tags"]
const QTY: Resource = { name: "qty", scale: 3 }

/** `Stock` фікстури регістрів: один ресурс. */
export const STOCK: Shape = {
  table: "stock",
  key: STOCK_KEY,
  resources: [QTY],
  balance: true,
}
/** `Stock` варіанта: другий ресурс `cost` і другий реєстратор `Act`. */
export const STOCK_K5A: Shape = {
  ...STOCK,
  resources: [QTY, { name: "cost", scale: 2 }],
}
/**
 * Варіант фікстури регістрів: `Stock` з другим ресурсом (рядок зникає, лише коли
 * нульові всі ресурси) і другим реєстратором `Act` (мітка `act` у кортежі
 * межі стоїть перед `sale`).
 */
export function registersK5a(): Map<string, string> {
  const files = registersK4()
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
  // Зв'язок документ ↔ регістр — в обидва боки: обидва реєстратори пишуть і
  // новий ресурс `cost` (рухи постійні, таблиць регістрів не читають).
  const salePath = "documents/Sale/Sale.meta.json"
  const sale = JSON.parse(files.get(salePath)!) as {
    posting: { movements: { register: { name: string }; fields: object }[] }
  }
  for (const movement of sale.posting.movements) {
    if (movement.register.name === "Stock") {
      movement.fields = { ...movement.fields, cost: "1" }
    }
  }
  files.set(salePath, JSON.stringify(sale))
  const stockRef = { kind: "AccumulationRegister", name: "Stock" }
  files.set(
    "documents/Act/Act.meta.json",
    JSON.stringify(
      document("Act", {
        scope: "org",
        numbering: { autonumber: false },
        registerMovements: [stockRef],
        posting: {
          movements: [
            {
              register: stockRef,
              source: "document",
              movementType: "Receipt",
              fields: { qty: "1", cost: "1" },
            },
          ],
        },
      })
    )
  )
  return files
}

/**
 * Фікстура регістрів з поясом проєкту `America/Havana`: перехід з літнього часу
 * там — о 01:00 1 листопада 2020 (на 00:00), тож північ 1-го неоднозначна і
 * момент 04:30Z — уже листопад за ключем `turnovers_month`, хоч раніший за
 * `'2020-11-01'::timestamp AT TIME ZONE` (05:00Z).
 */
export function registersHavana(): Map<string, string> {
  const files = registersK4()
  const path = "project.meta.json"
  const project = JSON.parse(files.get(path)!) as { timezone: string }
  project.timezone = "America/Havana"
  files.set(path, JSON.stringify(project))
  return files
}

/** Фікстура регістрів, де ресурс `qty` оборотного `Sales` і залишків `Cash` — `Integer`. */
export function registersIntegerResources(): Map<string, string> {
  const files = registersK4()
  for (const name of ["Sales", "Cash"]) {
    const path = `accumulation-registers/${name}/${name}.meta.json`
    const register = JSON.parse(files.get(path)!) as { resources: unknown[] }
    register.resources = [attribute("qty", { type: "Integer" })]
    files.set(path, JSON.stringify(register))
  }
  return files
}

/** Рух у формі оракула: ключ текстом, момент у мс, ресурси в мінорних одиницях. */
export interface Movement {
  key: Record<string, string | null>
  period: number
  type: string
  id: string
  active: boolean
  receipt: boolean
  amounts: number[]
}

/** Мінорні одиниці → текст `numeric(p, scale)`, як його друкує Postgres. */
export function decimal(minor: number, scale: number): string {
  const unit = 10 ** scale
  const abs = Math.abs(minor)
  const fraction = String(abs % unit).padStart(scale, "0")
  return `${minor < 0 ? "-" : ""}${Math.floor(abs / unit)}.${fraction}`
}

export const ms = (iso: string) => Date.parse(iso)
export const iso = (moment: number | null) =>
  moment === null ? null : new Date(moment).toISOString()

/** Ідентифікатор реєстратора: зростає з `n` (порядок uuid — побайтовий). */
export const recorderId = (n: number) =>
  `a0000000-0000-4000-8000-${n.toString().padStart(12, "0")}`

/** Записує рухи регістра; номер рядка — порядковий, тож ключ рухів унікальний. */
export async function write(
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

/**
 * Межа залишку з реєстратором (`docs/architecture/registers.md` «Віртуальні
 * таблиці»): заданий, коли не `NULL` обидва.
 */
export interface Recorder {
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
export function balanceOracle(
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
export function balanceAndTurnoversOracle(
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
export function turnoversOracle(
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

/** Міри `<reg>_turnovers_by_period`: у регістра залишків їх дві. */
const periodMeasures = (shape: Shape) =>
  shape.balance ? ["receipt", "expense"] : [""]

const measureColumn = (resource: Resource, measure: string) =>
  measure === "" ? resource.name : `${resource.name}_${measure}`

/**
 * Дата початку періоду моменту в поясі проєкту — календарем JS, без SQL
 * сторони, яку перевіряє тест.
 */
function periodStart(
  moment: number,
  periodicity: Periodicity,
  timezone = "Europe/Kyiv"
): string {
  const part = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(moment)
      .map((p) => [p.type, p.value])
  )
  const month = Number(part.month)
  const first = {
    day: month,
    recorder: month,
    month,
    quarter: month - ((month - 1) % 3),
    year: 1,
  }[periodicity]
  const day =
    periodicity === "day" || periodicity === "recorder" ? part.day : "01"
  return `${part.year}-${String(first).padStart(2, "0")}-${day}`
}

/**
 * Оракул `<reg>_turnovers_by_period`: рухи `[from, to]` за ключем, початком
 * періоду й, для `recorder`, реєстратором; рядок зникає, лише коли нульові всі
 * міри всіх ресурсів.
 */
export function turnoversByPeriodOracle(
  shape: Shape,
  movements: readonly Movement[],
  from: number | null,
  to: number | null,
  periodicity: Periodicity
): Row[] {
  const recorded = periodicity === "recorder"
  return grouped(shape, movements).flatMap(({ key, group }) => {
    const rows = new Map<string, Movement[]>()
    for (const m of group) {
      if (!within(m, from, to)) continue
      const id = JSON.stringify([
        periodStart(m.period, periodicity, shape.timezone),
        ...(recorded ? [m.type, m.id] : []),
      ])
      rows.set(id, [...(rows.get(id) ?? []), m])
    }
    return [...rows.values()].flatMap((row) => {
      const measures = shape.resources.flatMap((r, j) =>
        periodMeasures(shape).map((measure) => ({
          column: measureColumn(r, measure),
          scale: r.scale,
          sum: total(row, (m) =>
            measure === "" || m.receipt === (measure === "receipt")
              ? m.amounts[j]!
              : 0
          ),
        }))
      )
      if (measures.every((m) => m.sum === 0)) return []
      const [first] = row as [Movement, ...Movement[]]
      return [
        {
          ...key,
          period: periodStart(first.period, periodicity, shape.timezone),
          recorder_type: recorded ? first.type : null,
          recorder_id: recorded ? first.id : null,
          recorder_moment: recorded
            ? String(Math.min(...row.map((m) => m.period)))
            : null,
          ...Object.fromEntries(
            measures.map((m) => [m.column, decimal(m.sum, m.scale)])
          ),
        },
      ]
    })
  })
}

/** Рядки в сталому порядку: порівнюється множина, а не порядок функції. */
export const sorted = (rows: readonly Row[]): Row[] =>
  [...rows].sort((a, b) => {
    const x = JSON.stringify(Object.entries(a).sort())
    const y = JSON.stringify(Object.entries(b).sort())
    return x < y ? -1 : x > y ? 1 : 0
  })

/**
 * Що читає виклик: функцію чи її двійника без згортання (`<функція>_rows`).
 * Двійника згортає сам запит — за повним ключем і з тим самим правилом нуля, тож
 * відповідь має збігтися з функцією рядок у рядок.
 */
export type Form = "function" | "rows"

/** Колонки результату текстом: ключ і міри ресурсів. */
function selectList(
  shape: Shape,
  measures: string[],
  form: Form = "function"
): string {
  return [
    ...shape.key.map((k) => `${k}::text AS ${k}`),
    ...shape.resources.flatMap((r) =>
      measures.map((m) => {
        const column = measureColumn(r, m)
        return `${form === "rows" ? `sum(${column})` : column}::text AS ${column}`
      })
    ),
  ].join(", ")
}

/**
 * Згортання двійника. Рівність — зі схемою: виклик перевіряється й під шляхом,
 * де `=` затінено.
 */
function regrouped(
  shape: Shape,
  measures: string[],
  form: Form,
  extra: string[] = []
): string {
  if (form === "function") return ""
  const key = [...extra, ...shape.key]
  const zero = shape.resources.flatMap((r) =>
    measures.map((m) => `sum(${measureColumn(r, m)}) OPERATOR(pg_catalog.=) 0`)
  )
  return (
    (key.length === 0 ? "" : ` GROUP BY ${key.join(", ")}`) +
    ` HAVING NOT (${zero.join(" AND ")})`
  )
}

const suffix = (form: Form) => (form === "rows" ? "_rows" : "")

async function read(
  client: pg.Client,
  sql: string,
  params: unknown[]
): Promise<Row[]> {
  return sorted((await client.query(sql, params)).rows as Row[])
}

/** Запит до віртуальної таблиці: текст і параметри. */
export interface Call {
  sql: string
  params: unknown[]
}

/** Виклик `<reg>_balance` з усіма чотирма аргументами. */
export function balanceCall(
  shape: Shape,
  at: number | null,
  recorder?: Recorder,
  form: Form = "function"
): Call {
  return {
    sql: `SELECT ${selectList(shape, [""], form)}
       FROM public.${shape.table}_balance${suffix(form)}($1::timestamptz, $2::text, $3::uuid, $4::boolean)${regrouped(shape, [""], form)}`,
    params: [
      iso(at),
      recorder?.type ?? null,
      recorder?.id ?? null,
      recorder?.inclusive ?? false,
    ],
  }
}

/** Виклик `<reg>_balance_and_turnovers`. */
export function balanceAndTurnoversCall(
  shape: Shape,
  from: number | null,
  to: number | null
): Call {
  return {
    sql: `SELECT ${selectList(shape, ["opening", "receipt", "expense", "closing"])}
       FROM public.${shape.table}_balance_and_turnovers($1::timestamptz, $2::timestamptz)`,
    params: [iso(from), iso(to)],
  }
}

/** Колонки періоду текстом: момент — у мс, тож без поясу сесії. */
const periodColumns = (form: Form) =>
  `period::text AS period, recorder_type, recorder_id::text AS recorder_id,
       ((extract(epoch FROM ${form === "rows" ? "min(recorder_moment)" : "recorder_moment"}) * 1000)::bigint)::text AS recorder_moment`

/** Колонки періоду, що входять у ключ рядка. */
const PERIOD_KEY = ["period", "recorder_type", "recorder_id"]

/** Виклик `<reg>_turnovers_by_period`. */
export function turnoversByPeriodCall(
  shape: Shape,
  from: number | null,
  to: number | null,
  periodicity: string | null,
  form: Form = "function"
): Call {
  const measures = periodMeasures(shape)
  return {
    sql: `SELECT ${periodColumns(form)}, ${selectList(shape, measures, form)}
       FROM public.${shape.table}_turnovers_by_period${suffix(form)}($1::timestamptz, $2::timestamptz, $3::text)${regrouped(shape, measures, form, PERIOD_KEY)}`,
    params: [iso(from), iso(to), periodicity],
  }
}

export function turnoversByPeriod(
  client: pg.Client,
  shape: Shape,
  from: number | null,
  to: number | null,
  periodicity: Periodicity
): Promise<Row[]> {
  const { sql, params } = turnoversByPeriodCall(shape, from, to, periodicity)
  return read(client, sql, params)
}

/** Рядки кожної періодичності одним запитом: сітка моментів інакше довга. */
async function everyPeriodicity(
  client: pg.Client,
  shape: Shape,
  from: number | null,
  to: number | null,
  form: Form
): Promise<Record<Periodicity, Row[]>> {
  const measures = periodMeasures(shape)
  const { rows } = await client.query<Row & { periodicity: Periodicity }>(
    `SELECT p.periodicity, ${periodColumns(form)}, ${selectList(shape, measures, form)}
       FROM unnest($3::text[]) p(periodicity),
            LATERAL public.${shape.table}_turnovers_by_period${suffix(form)}($1::timestamptz, $2::timestamptz, p.periodicity) t${regrouped(shape, measures, form, ["p.periodicity", ...PERIOD_KEY])}`,
    [iso(from), iso(to), PERIODICITIES]
  )
  const own = (periodicity: Periodicity) =>
    sorted(
      rows
        .filter((row) => row.periodicity === periodicity)
        .map((row) =>
          Object.fromEntries(
            Object.entries(row).filter(([name]) => name !== "periodicity")
          )
        )
    )
  return Object.fromEntries(PERIODICITIES.map((p) => [p, own(p)])) as Record<
    Periodicity,
    Row[]
  >
}

/** `<reg>_balance` з усіма чотирма аргументами. */
export function balance(
  client: pg.Client,
  shape: Shape,
  at: number | null,
  recorder?: Recorder,
  form: Form = "function"
): Promise<Row[]> {
  const { sql, params } = balanceCall(shape, at, recorder, form)
  return read(client, sql, params)
}

export function balanceAndTurnovers(
  client: pg.Client,
  shape: Shape,
  from: number | null,
  to: number | null
): Promise<Row[]> {
  const { sql, params } = balanceAndTurnoversCall(shape, from, to)
  return read(client, sql, params)
}

export function turnovers(
  client: pg.Client,
  shape: Shape,
  from: number | null,
  to: number | null,
  form: Form = "function"
): Promise<Row[]> {
  return read(
    client,
    `SELECT ${selectList(shape, [""], form)}
       FROM public.${shape.table}_turnovers${suffix(form)}($1::timestamptz, $2::timestamptz)${regrouped(shape, [""], form)}`,
    [iso(from), iso(to)]
  )
}

/**
 * Звірка функції з оракулом і її двійника з функцією; повідомлення називає
 * функцію й точку. Рядки порівнюються текстом, разом з масштабом міри.
 */
export async function expectBalance(
  client: pg.Client,
  shape: Shape,
  movements: readonly Movement[],
  at: number | null,
  recorder?: Recorder
): Promise<Row[]> {
  const point = `(${iso(at)}, ${JSON.stringify(recorder ?? null)})`
  const actual = await balance(client, shape, at, recorder)
  expect(actual, `${shape.table}_balance${point}`).toEqual(
    sorted(balanceOracle(shape, movements, at, recorder))
  )
  expect(
    await balance(client, shape, at, recorder, "rows"),
    `${shape.table}_balance_rows${point}`
  ).toEqual(actual)
  return actual
}

/**
 * Звірка таблиць періоду: спершу обороти за весь відрізок, далі — за кожною
 * періодичністю, з оракулом і з сумою самих оборотів за ключем. Двійник, де
 * він є, — з функцією.
 */
export async function expectPeriod(
  client: pg.Client,
  shape: Shape,
  movements: readonly Movement[],
  from: number | null,
  to: number | null
): Promise<Row[]> {
  const label = `(${iso(from)}, ${iso(to)})`
  const whole = shape.balance
    ? await balanceAndTurnovers(client, shape, from, to)
    : await turnovers(client, shape, from, to)
  expect(
    whole,
    `${shape.table}_${shape.balance ? "balance_and_turnovers" : "turnovers"}${label}`
  ).toEqual(
    sorted(
      shape.balance
        ? balanceAndTurnoversOracle(shape, movements, from, to)
        : turnoversOracle(shape, movements, from, to)
    )
  )
  if (!shape.balance)
    expect(
      await turnovers(client, shape, from, to, "rows"),
      `${shape.table}_turnovers_rows${label}`
    ).toEqual(whole)
  const expected = totalsByKey(shape, whole)
  const periods = await everyPeriodicity(client, shape, from, to, "function")
  expect(
    await everyPeriodicity(client, shape, from, to, "rows"),
    `${shape.table}_turnovers_by_period_rows${label}`
  ).toEqual(periods)
  for (const periodicity of PERIODICITIES) {
    const name = `${shape.table}_turnovers_by_period${label} ${periodicity}`
    const rows = periods[periodicity]
    expect(rows, name).toEqual(
      sorted(turnoversByPeriodOracle(shape, movements, from, to, periodicity))
    )
    expect(totalsByKey(shape, rows), `sum of ${name}`).toEqual(expected)
  }
  return whole
}

/**
 * Обороти за ключем, складені з рядків функції; нульові відкинуто, бо рядок
 * таблиці залишків лишається й заради залишку на початок.
 */
function totalsByKey(shape: Shape, rows: readonly Row[]) {
  const sums = new Map<string, Record<string, number>>()
  for (const row of rows) {
    const id = JSON.stringify(shape.key.map((k) => row[k]))
    const sum = sums.get(id) ?? {}
    for (const r of shape.resources)
      for (const measure of periodMeasures(shape)) {
        const column = measureColumn(r, measure)
        const minor = Math.round(Number(row[column]) * 10 ** r.scale)
        sum[column] = (sum[column] ?? 0) + minor
      }
    sums.set(id, sum)
  }
  return Object.fromEntries(
    [...sums]
      .filter(([, sum]) => Object.values(sum).some((v) => v !== 0))
      .sort(([a], [b]) => (a < b ? -1 : 1))
  )
}

/** Рух з типовими полями: активний прихід `sale` реєстратора 1. */
export function movement(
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
