import {
  monthColumn,
  periodColumn,
  qualifiedDayStartFrom,
  qualifiedPeriodFrom,
  quoteIdent,
  recorderColumns,
  TURNOVER_PERIODICITIES,
  type AttributeCase,
  type PhysicalSnapshot,
  type PhysicalTable,
  type TurnoverPeriodicity,
  type VirtualTableKind,
} from "simetra/model"
import { tableReaders } from "./access-units"
import {
  qualified,
  type AccessContract,
  type PeriodPart,
  type QualifiedName,
  type RegisterContract,
  type VirtualTableColumn,
  type VirtualTableContract,
} from "./contracts"
import { compareStrings } from "./diagnostics"
import { dollarTag } from "./movement-functions"
import type { CreationNode } from "./sql/dependencies"
import { executeGrants } from "./sql/execute-grants"
import type { SqlParser } from "./sql/parse"
import { generatedUnit, type SqlUnit } from "./sql/units"
import { sqlLiteral } from "./stages/model"
import { recorderPairOf, standardColumn } from "./standard-column"
import { derivedParts, type MovementProjection } from "./totals-units"

const q = quoteIdent

/**
 * Тіло не має `search_path` (`docs/architecture/registers.md` «Віртуальні
 * таблиці»): кожен оператор — зі схемою, навіть `=` і унарний мінус.
 */
const op = (operator: string) => `OPERATOR(pg_catalog.${operator})`
const negate = (value: string) => `(${op("-")} (${value}))`
const minus = (a: string, b: string) => `${a} ${op("-")} ${b}`
const sum = (value: string) => `pg_catalog.sum(${value})`

/** Псевдоніми: рядок `totals`, оборотів, гілок `UNION ALL`, момент гілки. */
const STORED = "x"
const ARMS = "u"
const MOMENT = "m"
const keyAlias = (i: number) => `k${i + 1}`
const valueAlias = (i: number) => `v${i + 1}`

/**
 * Внесок гілки в залишок (формула B), у прихід і витрату чи в нетто
 * періоду. Залишок — і `closing` таблиці `balance`, і `opening` таблиці
 * періоду: формула та сама, різниться межа.
 */
type Slot = "balance" | "receipt" | "expense" | "net"

/**
 * Гілка `UNION ALL`: ключ — голі колонки таблиці (умову на код ключа
 * планувальник переносить у гілку лише над колонкою), внески — за
 * слотом на ресурс; слот, якого гілка не дає, — нуль. `month` — місяць рядків
 * гілки за ключем `turnovers_month`; `parts` — колонки періоду, відсутня —
 * `NULL`.
 */
interface Arm {
  key: string[]
  month?: string
  parts?: Partial<Record<PeriodPart, string>>
  from: string
  where: string[]
  values: Partial<Record<Slot, (resource: number) => string>>
}

/** Таблиці й колонки регістра, з яких читають гілки. */
interface Sources {
  projection: MovementProjection
  /**
   * Ресурси в порядку проєкції: тип ресурсу (колонки рухів), тип міри
   * (контракт), колонка `totals` і колонки оборотів.
   */
  resources: {
    resourceId: string
    type: string
    measure: string
    total?: string
    turnovers: { receipt: string; expense: string } | { column: string }
  }[]
  totals?: QualifiedName
  turnovers: { table: QualifiedName; month: string }
  timezone: string
}

function tableOf(physical: PhysicalSnapshot, name: QualifiedName) {
  const found = physical.tables.find(
    (t) => t.schema === name.schema && t.name === name.name
  )
  if (found === undefined)
    throw new Error(`internal: missing register table ${qualified(name)}`)
  return found
}

function resourceColumn(table: PhysicalTable, resourceId: string) {
  const found = table.columns.find((c) => c.origin.elementId === resourceId)
  if (found === undefined)
    throw new Error(`internal: missing resource on ${table.name}`)
  return found
}

/** Тип міри ресурсу — з контракту: однаковий у кожній мірі кожної таблиці. */
function measureOf(register: RegisterContract, resourceId: string): string {
  const found = register.virtualTables
    .flatMap((t) => t.columns)
    .find((c) => c.source?.resourceId === resourceId)
  if (found === undefined)
    throw new Error(`internal: no measure of resource ${resourceId}`)
  return found.type
}

function sourcesOf(
  register: RegisterContract,
  physical: PhysicalSnapshot,
  attributeCase: AttributeCase
): Sources {
  const turnovers = register.turnoversMonth
  const projection = derivedParts(register, physical, attributeCase)
  if (turnovers === undefined || projection === undefined)
    throw new Error(`internal: no turnovers for ${register.movements.name}`)
  const totals =
    register.totals === undefined
      ? undefined
      : tableOf(physical, register.totals)
  const movements = tableOf(physical, register.movements)
  return {
    projection,
    resources: turnovers.resources.map((r) => ({
      resourceId: r.resourceId,
      type: resourceColumn(movements, r.resourceId).type,
      measure: measureOf(register, r.resourceId),
      ...(totals === undefined
        ? {}
        : { total: resourceColumn(totals, r.resourceId).name }),
      turnovers:
        "column" in r
          ? { column: r.column }
          : { receipt: r.receipt, expense: r.expense },
    })),
    ...(register.totals === undefined ? {} : { totals: register.totals }),
    turnovers: {
      table: turnovers.table,
      month: standardColumn(
        tableOf(physical, turnovers.table),
        monthColumn(),
        attributeCase
      ).name,
    },
    timezone: turnovers.timezone,
  }
}

/**
 * Внески ресурсу `i` зі спільної проєкції: її ресурси й ресурси оборотів
 * контракту — той самий список у тому самому порядку, розбіжність — дефект.
 */
function contribution(
  sources: Sources,
  i: number
): MovementProjection["resources"][number] {
  const found = sources.projection.resources[i]
  if (found?.resourceId !== sources.resources[i]!.resourceId)
    throw new Error(`internal: projection resources of ${i}`)
  return found
}

/**
 * Значення ресурсу `i` у типі міри: арифметика рядка (різниця обороту,
 * мінус) рахується вже в розширеному типі, тож рядок місяця не переповнює
 * тип ресурсу; `numeric` без typmod зберігає масштаб значення.
 */
function widened(sources: Sources, value: string, i: number): string {
  return `(${value})::${sources.resources[i]!.measure}`
}

const must = (value: string | undefined, what: string): string => {
  if (value === undefined) throw new Error(`internal: no ${what}`)
  return value
}

/**
 * Будівник гілок одного регістра. Параметри — позиційні (`$n`): у тілі
 * SQL-функції ім'я колонки перемагає ім'я параметра, а імена вимірів дає
 * застосунок.
 */
function armsOf(sources: Sources) {
  const { projection } = sources
  const widen = (value: string, i: number) => widened(sources, value, i)
  const mv = projection.alias
  const movements = `${qualified(projection.movements)} ${mv}`
  const stored = (table: QualifiedName) => `${qualified(table)} ${STORED}`
  const storedKey = projection.key.map((k) => `${STORED}.${q(k.column)}`)
  const movementKey = projection.key.map((k) => k.value)
  const month = `${STORED}.${q(sources.turnovers.month)}`
  // Місяць моменту в поясі проєкту — той самий вираз, що ключ
  // `turnovers_month` (спільна проєкція).
  const monthOf = (at: string) =>
    qualifiedPeriodFrom(at, "'month'", sqlLiteral(sources.timezone))
  // Належність руху до місяця моменту — тим самим виразом, що ключ
  // `turnovers_month`: північ 1-го в поясі проєкту буває неоднозначною
  // (перехід з літнього часу о 01:00 1-го), тож момент початку місяця з
  // ключем рухів не збігається.
  const inMonthOf = (at: string) =>
    `${projection.month} ${op("=")} ${monthOf(at)}`
  // Межі моментів місяця — лише умова індексу рухів, тож з запасом на день
  // назовні. Зсув — над датою до `AT TIME ZONE`: `timestamptz ± interval`
  // залежав би від поясу сесії.
  const startOf = (date: string) =>
    qualifiedDayStartFrom(date, sqlLiteral(sources.timezone))
  const afterMonthOf = (at: string) =>
    startOf(`${monthOf(at)} ${op("+")} '1 month 1 day'::pg_catalog.interval`)
  const beforeMonthOf = (at: string) =>
    startOf(`${monthOf(at)} ${op("-")} '1 day'::pg_catalog.interval`)
  const storedTurnover = (i: number) => sources.resources[i]!.turnovers
  const storedNet = (i: number) => {
    const t = storedTurnover(i)
    return "column" in t
      ? widen(`${STORED}.${q(t.column)}`, i)
      : minus(
          widen(`${STORED}.${q(t.receipt)}`, i),
          widen(`${STORED}.${q(t.expense)}`, i)
        )
  }
  const storedPart = (part: "receipt" | "expense") => (i: number) => {
    const t = storedTurnover(i)
    if ("column" in t) throw new Error(`internal: no ${part} turnover`)
    return widen(`${STORED}.${q(t[part])}`, i)
  }
  const movementPart = (part: "receipt" | "expense") => (i: number) => {
    const t = contribution(sources, i).turnover
    if ("net" in t) throw new Error(`internal: no ${part} contribution`)
    return widen(t[part], i)
  }
  const movementNet = (i: number) => {
    const t = contribution(sources, i).turnover
    return "net" in t
      ? widen(t.net, i)
      : minus(widen(t.receipt, i), widen(t.expense, i))
  }
  const movementTurnovers = {
    receipt: movementPart("receipt"),
    expense: movementPart("expense"),
    net: movementNet,
  }

  return {
    /**
     * Формула B (регістри «Віртуальні таблиці»): `totals` мінус обороти місяців після місяця
     * моменту `at` мінус активні рухи місяця моменту з межі `tail` і далі.
     * Місяць руху — ключем `turnovers_month`, діапазон моментів `[at, кінець
     * місяця + день)` — лише умова індексу, `tail` — фільтр над ним. `at`
     * NULL порожнить обидві гілки віднімання.
     */
    balance(at: string, tail?: string, guard?: string): Arm[] {
      if (sources.totals === undefined)
        throw new Error("internal: balance without totals")
      return [
        {
          key: storedKey,
          from: stored(sources.totals),
          where: guard === undefined ? [] : [guard],
          values: {
            balance: (i) =>
              widen(
                `${STORED}.${q(must(sources.resources[i]!.total, "total"))}`,
                i
              ),
          },
        },
        {
          key: storedKey,
          from: stored(sources.turnovers.table),
          where: [`${month} ${op(">")} ${monthOf(at)}`],
          values: { balance: (i) => negate(storedNet(i)) },
        },
        {
          key: movementKey,
          from: movements,
          where: [
            projection.active,
            `${projection.period} ${op(">=")} ${at}`,
            `${projection.period} ${op("<")} ${afterMonthOf(at)}`,
            inMonthOf(at),
            ...(tail === undefined ? [] : [tail]),
          ],
          values: {
            balance: (i) =>
              negate(
                widen(must(contribution(sources, i).balance, "balance"), i)
              ),
          },
        },
      ]
    },

    /**
     * Рухи періоду `[from, to]` (регістри «Віртуальні таблиці»): цілі місяці —
     * з оборотів, краї — з рухів. Нижній край — місяць `from` до `to`, верхній
     * — місяць `to`, лише коли він пізніший за місяць `from`: рух одного місяця
     * рахується одним краєм. `NULL` — межа відкрита: краю немає, місяці не
     * обмежені. `from > to` порожнить кожну гілку.
     */
    turnovers(from: string, to: string): Arm[] {
      return [
        {
          key: storedKey,
          month,
          from: stored(sources.turnovers.table),
          where: [
            `(${from} IS NULL OR ${month} ${op(">")} ${monthOf(from)})`,
            `(${to} IS NULL OR ${month} ${op("<")} ${monthOf(to)})`,
          ],
          values: {
            receipt: storedPart("receipt"),
            expense: storedPart("expense"),
            net: storedNet,
          },
        },
        {
          key: movementKey,
          month: projection.month,
          from: movements,
          where: [
            projection.active,
            `${projection.period} ${op(">=")} ${from}`,
            `${projection.period} ${op("<")} ${afterMonthOf(from)}`,
            inMonthOf(from),
            `(${to} IS NULL OR ${projection.period} ${op("<=")} ${to})`,
          ],
          values: movementTurnovers,
        },
        {
          key: movementKey,
          month: projection.month,
          from: movements,
          where: [
            projection.active,
            `${projection.period} ${op(">=")} ${beforeMonthOf(to)}`,
            `${projection.period} ${op("<=")} ${to}`,
            inMonthOf(to),
            `(${from} IS NULL OR ${monthOf(to)} ${op(">")} ${monthOf(from)})`,
          ],
          values: movementTurnovers,
        },
      ]
    },

    /**
     * Рухи `[from, to]` за днем у поясі проєкту: `recorder` — ще й за парою
     * реєстратора, з моментом руху. Обороти дня в похідних таблицях немає, тож
     * уся відповідь — з рухів. Відкрита межа — нескінченність через `CASE`: над
     * `IS NULL OR` загальний план не взяв би індексу рухів, а `COALESCE`
     * Postgres вважає здатним витекти (`contain_leaked_vars`), тож під RLS
     * умова лишилась би фільтром над усією історією тенанта.
     */
    days(from: string, to: string, recorder: boolean): Arm {
      const bound = (at: string, open: string) =>
        `CASE WHEN ${at} IS NULL THEN '${open}'::pg_catalog.timestamptz ELSE ${at} END`
      return {
        key: movementKey,
        parts: {
          period: qualifiedPeriodFrom(
            projection.period,
            "'day'",
            sqlLiteral(sources.timezone)
          ),
          ...(recorder
            ? {
                recorderType: projection.recorderType,
                recorderId: projection.recorderId,
                recorderMoment: projection.period,
              }
            : {}),
        },
        from: movements,
        where: [
          projection.active,
          `${projection.period} ${op(">=")} ${bound(from, "-infinity")}`,
          `${projection.period} ${op("<=")} ${bound(to, "infinity")}`,
        ],
        values: movementTurnovers,
      }
    },
  }
}

/** Періодичності, рядки яких складаються з цілих місяців. */
const MONTHLY = [
  "month",
  "quarter",
  "year",
] as const satisfies readonly TurnoverPeriodicity[]

/**
 * Умова-ввімкнення гілки `turnoversByPeriod`: свої періодичності — `true`, інші
 * відомі — `false`, тож гілка не виконується; невідома чи `NULL` — відмова: текст
 * не приводиться до `boolean`, і Postgres показує його в помилці. Мовчазна
 * порожнеча видала б описку за відсутність рухів. Умова — у кожній гілці:
 * відбір за реєстратором викидає інші гілки разом з їхньою умовою. Текст
 * містить параметр, бо сталий вираз планувальник згорнув би в помилку і для
 * дозволеного значення; `quote_nullable` — бо `||` з `NULL` дав би `NULL`.
 */
function enabledFor(
  parameter: string,
  own: readonly TurnoverPeriodicity[]
): string {
  const among = (values: readonly string[]) =>
    `${parameter} ${op("=")} ANY (ARRAY[${values.map(sqlLiteral).join(", ")}])`
  const known = TURNOVER_PERIODICITIES.join(", ")
  const refusal = [
    `${sqlLiteral("read.periodicity-unknown: turnovers by period have no periodicity ")}::pg_catalog.text`,
    `pg_catalog.quote_nullable(${parameter})`,
    sqlLiteral(
      `. A row covers one period, so the periodicity is one of ${known}; pass one of them as p_periodicity.`
    ),
  ].join(` ${op("||")} `)
  return (
    `CASE WHEN ${among(own)} THEN true ` +
    `WHEN ${among(TURNOVER_PERIODICITIES)} THEN false ` +
    `ELSE (${refusal})::pg_catalog.bool END`
  )
}

/** Слоти, з яких складаються міри колонок результату. */
const MEASURE_SLOTS: Record<
  NonNullable<VirtualTableContract["columns"][number]["source"]>["measure"],
  Slot[]
> = {
  opening: ["balance"],
  receipt: ["receipt"],
  expense: ["expense"],
  turnover: ["net"],
  // Залишок на кінець — залишок на початок плюс рух періоду; у таблиці
  // `balance` періоду немає, тож це сам залишок на момент.
  closing: ["balance", "receipt", "expense"],
}

/**
 * `NULL` колонки періоду, якої гілка не дає, — типу й колляції колонки, щоб
 * гілки `UNION ALL` збігалися явно, а не за правилом виведення Postgres.
 * Колляцію результату викликачеві це не дає: її повертає `virtualTableSource`.
 */
function absentPart(column: VirtualTableColumn, part: PeriodPart): string {
  switch (part) {
    case "recorderType": {
      const { collation } = column
      const suffix =
        collation === undefined
          ? ""
          : ` COLLATE ${q(collation.schema ?? "pg_catalog")}.${q(collation.name)}`
      return `NULL::pg_catalog.text${suffix}`
    }
    case "recorderId":
      return "NULL::pg_catalog.uuid"
    case "recorderMoment":
      return "NULL::pg_catalog.timestamptz"
    case "period":
      throw new Error("internal: a branch without a period")
  }
}

/**
 * Тіла функції й її двійника над одним `UNION ALL` гілок. Функція групує за
 * ключем, і рядок зникає, лише коли нульові всі слоти (тоді нульові й усі
 * міри). Двійник (`rows` контракту) віддає рядки гілок як є: міри лінійні над
 * слотами, тож сума його рядків — те саме число, а групує той, хто кличе. Чим є
 * колонка — ключем, моментом чи мірою, — каже контракт.
 */
function renderBodies(
  table: VirtualTableContract,
  sources: Sources,
  arms: readonly Arm[]
): { grouped: string; rows: string } {
  const partOf = (arm: Arm, column: VirtualTableColumn, part: PeriodPart) =>
    arm.parts?.[part] ?? absentPart(column, part)
  const keyColumns = table.columns.slice(0, table.key.length)
  const moments = table.columns.filter((c) => c.part === "recorderMoment")
  const measures = table.columns.filter(
    (c) => !keyColumns.includes(c) && !moments.includes(c)
  )
  const measured = measures.map((column) => {
    if (column.source === undefined)
      throw new Error(`internal: unmeasured column ${column.name}`)
    const index = sources.resources.findIndex(
      (r) => r.resourceId === column.source!.resourceId
    )
    if (index < 0) throw new Error(`internal: unknown resource ${column.name}`)
    return { column, index, measure: column.source.measure }
  })
  // Слоти, яких потребує хоча б одна гілка й міра: `closing` таблиці
  // `balance` бере лише `balance`.
  const given = new Set(arms.flatMap((a) => Object.keys(a.values) as Slot[]))
  const slots = sources.resources.flatMap((_, index) =>
    (["balance", "receipt", "expense", "net"] as const)
      .filter(
        (slot) =>
          given.has(slot) &&
          measured.some(
            (m) => m.index === index && MEASURE_SLOTS[m.measure].includes(slot)
          )
      )
      .map((slot) => ({ index, slot }))
  )
  const alias = (index: number, slot: Slot) =>
    valueAlias(slots.findIndex((s) => s.index === index && s.slot === slot))
  // Нуль слоту, якого гілка не дає, — у типі міри, як і внески гілок: гілки
  // `UNION ALL` тих самих типів Postgres розгортає в один `Append`
  // (`is_simple_union_all`). Нуль спершу — типу ресурсу з typmod: масштаб
  // нуля — масштаб ресурсу, тож і міра з самих нулів його має.
  const zeroOf = (index: number) =>
    widened(sources, `0::${sources.resources[index]!.type}`, index)
  const renderArm = (arm: Arm) => {
    const list = [
      ...keyColumns.map((column, i) => {
        const value =
          column.part === undefined
            ? must(arm.key[i], `key ${column.name}`)
            : partOf(arm, column, column.part)
        return `${value} AS ${keyAlias(i)}`
      }),
      ...moments.map((c) => `${partOf(arm, c, "recorderMoment")} AS ${MOMENT}`),
      ...slots.map(
        (s, i) =>
          `${arm.values[s.slot]?.(s.index) ?? zeroOf(s.index)} AS ${valueAlias(i)}`
      ),
    ]
    const where =
      arm.where.length === 0 ? "" : ` WHERE ${arm.where.join(" AND ")}`
    return `SELECT ${list.join(", ")} FROM ${arm.from}${where}`
  }
  /** Міра зі слотів: `value` — сума слоту ключа чи слот самого рядка. */
  const measure = (
    { index, measure }: (typeof measured)[number],
    value: (slot: string) => string
  ) => {
    const term = (slot: Slot) => value(`${ARMS}.${alias(index, slot)}`)
    const present = MEASURE_SLOTS[measure].filter((slot) =>
      slots.some((s) => s.index === index && s.slot === slot)
    )
    const [first, ...rest] = present
    if (first === undefined) throw new Error(`internal: no slot for ${measure}`)
    return rest.reduce(
      (terms, slot) =>
        `${terms} ${op(slot === "expense" ? "-" : "+")} ${term(slot)}`,
      term(first)
    )
  }
  const keys = keyColumns.map((_, i) => `${ARMS}.${keyAlias(i)}`)
  const select = (
    moment: (value: string) => string,
    value: (slot: string) => string
  ) =>
    [
      ...keys,
      ...moments.map((c) => `${moment(`${ARMS}.${MOMENT}`)} AS ${q(c.name)}`),
      ...measured.map(
        (m) => `(${measure(m, value)})::${m.column.type} AS ${q(m.column.name)}`
      ),
    ].join(", ")
  const from = `FROM (${arms.map(renderArm).join(" UNION ALL ")}) ${ARMS}`
  const zero = slots
    .map((s, i) => `${sum(`${ARMS}.${valueAlias(i)}`)} ${op("=")} 0`)
    .join(" AND ")
  const own = (value: string) => value
  return {
    grouped:
      `SELECT ${select((moment) => `pg_catalog.min(${moment})`, sum)} ${from}` +
      (keys.length === 0 ? "" : ` GROUP BY ${keys.join(", ")}`) +
      ` HAVING NOT (${zero})`,
    rows: `SELECT ${select(own, own)} ${from}`,
  }
}

/** Позиційне посилання на параметр контракту. */
function parameters(table: VirtualTableContract) {
  return (name: VirtualTableContract["parameters"][number]["name"]) => {
    const index = table.parameters.findIndex((p) => p.name === name)
    if (index < 0) throw new Error(`internal: no parameter ${name}`)
    return `$${index + 1}`
  }
}

/** Колонки моменту руху: ними впорядковано рухи одного ключа. */
type MomentColumns = Pick<
  MovementProjection,
  "period" | "recorderType" | "recorderId"
>

/** Оператори сторони межі: без реєстратора, `p_inclusive`, строго до документа. */
const BOUND_SIDES = {
  /** Рухи після межі — хвіст `balance`. */
  after: { moment: ">", inclusive: ">", exclusive: ">=" },
  /** Записи до межі — зріз. */
  until: { moment: "<=", inclusive: "<=", exclusive: "<" },
} as const

/** Мітка виду документа-межі під колляцією колонки, а не того, хто кличе. */
function recorderLabel(table: VirtualTableContract): string {
  const collation = table.momentCollation
  if (collation === undefined)
    throw new Error(`internal: no moment collation on ${table.function.name}`)
  return `${parameters(table)("p_recorder_type")} COLLATE pg_catalog.${q(collation)}`
}

/**
 * Межа за моментом документа (регістри «Віртуальні таблиці»), одна для залишку
 * й зрізу: без реєстратора (хоч один із пари `NULL`) межа — `p_at` включно, з
 * ним — кортеж, за `p_inclusive` разом із самим документом. Сторони — точні
 * доповнення; доповнює оператор, а не `NOT` над кортежем. `CASE`, а не `OR`:
 * `p_inclusive` `NULL` діє як `false`, а не порожнить вибірку.
 */
function momentBound(
  table: VirtualTableContract,
  moment: MomentColumns,
  side: keyof typeof BOUND_SIDES
): string {
  const $ = parameters(table)
  const is = BOUND_SIDES[side]
  const tuple = `ROW(${moment.period}, ${moment.recorderType}, ${moment.recorderId})`
  const bound = `ROW(${$("p_at")}, ${recorderLabel(table)}, ${$("p_recorder_id")})`
  return (
    `CASE WHEN ${$("p_recorder_type")} IS NULL OR ${$("p_recorder_id")} IS NULL ` +
    `THEN ${moment.period} ${op(is.moment)} ${$("p_at")} ` +
    `WHEN ${$("p_inclusive")} THEN ${tuple} ${op(is.inclusive)} ${bound} ` +
    `ELSE ${tuple} ${op(is.exclusive)} ${bound} END`
  )
}

/**
 * Межа «до документа» — стан без самого документа: його запис на старішому
 * моменті (документу змінили дату, період був обрізаний) кортеж не виключає.
 * `IS NOT TRUE`: неповна пара не порожнить вибірку.
 */
function withoutDocument(
  table: VirtualTableContract,
  moment: MomentColumns
): string {
  const $ = parameters(table)
  return (
    `(${$("p_inclusive")} IS TRUE OR ` +
    `(${moment.recorderType} ${op("=")} ${recorderLabel(table)} AND ${moment.recorderId} ${op("=")} ${$("p_recorder_id")}) IS NOT TRUE)`
  )
}

/** Віртуальні таблиці з рухів і похідних таблиць, а не з самих записів. */
type MovementTableKind = Exclude<VirtualTableKind, "sliceLast">

/** Гілки віртуальної таблиці виду. */
function armsFor(
  kind: MovementTableKind,
  table: VirtualTableContract,
  sources: Sources
): Arm[] {
  const arms = armsOf(sources)
  const $ = parameters(table)
  switch (kind) {
    case "balance":
      return arms.balance(
        $("p_at"),
        momentBound(table, sources.projection, "after")
      )
    case "balanceAndTurnovers":
      // Залишок на початок — з `period < p_from`: хвіст — увесь діапазон
      // `[p_from, …)`; без `p_from` залишок нульовий, тож і `totals` немає.
      return [
        ...arms.balance($("p_from"), undefined, `${$("p_from")} IS NOT NULL`),
        ...arms.turnovers($("p_from"), $("p_to")),
      ]
    case "turnovers":
      return arms.turnovers($("p_from"), $("p_to"))
    case "turnoversByPeriod": {
      const [from, to] = [$("p_from"), $("p_to")]
      const periodicity = $("p_periodicity")
      const enabled = (arm: Arm, own: readonly TurnoverPeriodicity[]): Arm => ({
        ...arm,
        where: [enabledFor(periodicity, own), ...arm.where],
      })
      return [
        // Початок періоду — над місяцем рядка, а не над моментом руху: місяць
        // гілки вже є ключем `turnovers_month` у поясі проєкту.
        ...arms.turnovers(from, to).map((arm) =>
          enabled(
            {
              ...arm,
              parts: {
                period: `pg_catalog.date_trunc(${periodicity}, ${must(arm.month, "month")}::pg_catalog.timestamp)::pg_catalog.date`,
              },
            },
            MONTHLY
          )
        ),
        enabled(arms.days(from, to, false), ["day"]),
        enabled(arms.days(from, to, true), ["recorder"]),
      ]
    }
  }
}

/** Чим зріз читає записи регістра. */
interface SliceRecords {
  table: QualifiedName
  period: string
  /** Лише в регістра з реєстратором. */
  recorder?: { type: string; id: string; active: string }
}

/**
 * Тіло зрізу останніх (регістри «Віртуальні таблиці»): активний запис кожного
 * ключа з найбільшим періодом до межі. Ключ — голі колонки таблиці: лише над
 * такими планувальник переносить умову запиту під `DISTINCT ON`, до індексу
 * ключа запису. Порожній ключ — один запис на таблицю, а `DISTINCT ON ()`
 * Postgres не приймає, тож його дає `LIMIT 1`. Де ключ запису несе реєстратор,
 * записи одного моменту впорядковує він, у порядку залишку.
 */
function renderSlice(
  table: VirtualTableContract,
  records: SliceRecords
): string {
  const column = (name: string) => `t.${q(name)}`
  const at = parameters(table)("p_at")
  const key = table.key.map(column)
  const single = key.length === 0
  const { recorder } = records
  const moment = {
    period: column(records.period),
    recorderType: recorder === undefined ? "" : column(recorder.type),
    recorderId: recorder === undefined ? "" : column(recorder.id),
  }
  const byDocument = table.momentCollation !== undefined
  const until = byDocument
    ? momentBound(table, moment, "until")
    : `${moment.period} ${op("<=")} ${at}`
  const latest = byDocument
    ? [moment.period, moment.recorderType, moment.recorderId]
    : [moment.period]
  const bound = `${at} IS NULL OR ${until}`
  const own = [
    ...(recorder === undefined ? [] : [column(recorder.active)]),
    ...(byDocument ? [withoutDocument(table, moment)] : []),
  ]
  return (
    `SELECT ${single ? "" : `DISTINCT ON (${key.join(", ")}) `}` +
    `${table.columns.map((c) => column(c.name)).join(", ")} ` +
    `FROM ${qualified(records.table)} t ` +
    `WHERE ${own.length === 0 ? bound : [...own, `(${bound})`].join(" AND ")} ` +
    `ORDER BY ${[...key, ...latest.map((c) => `${c} DESC`)].join(", ")}` +
    (single ? " LIMIT 1" : "")
  )
}

const DEFAULTS: Partial<
  Record<VirtualTableContract["parameters"][number]["name"], string>
> = { p_inclusive: "false" }

/**
 * Функція віртуальної таблиці (регістри «Віртуальні таблиці»): `LANGUAGE sql STABLE
 * SECURITY INVOKER`, без `SET` і без `STRICT` — лише таку Postgres інлайнить
 * у запит, тож таблиці регістра читаються під RLS того, хто кличе.
 */
function renderFunction(
  table: VirtualTableContract,
  name: QualifiedName,
  body: string
): string {
  const tag = dollarTag(body)
  const params = table.parameters.map((p) =>
    [
      p.name,
      p.type,
      ...(DEFAULTS[p.name] === undefined
        ? []
        : [`DEFAULT ${DEFAULTS[p.name]}`]),
    ].join(" ")
  )
  const columns = table.columns.map((c) => `${q(c.name)} ${c.type}`)
  return (
    `CREATE OR REPLACE FUNCTION ${qualified(name)}(${params.join(", ")})\n` +
    `RETURNS TABLE(${columns.join(", ")})\n` +
    `LANGUAGE sql STABLE SECURITY INVOKER\n` +
    `AS ${tag}\n${body}\n${tag};`
  )
}

export interface VirtualTableInput {
  registers: readonly RegisterContract[]
  access: readonly Pick<AccessContract, "table" | "publicRead">[]
  physical: PhysicalSnapshot
  attributeCase: AttributeCase
  module: string
  parse: SqlParser
}

/** Тіла функції й двійника та таблиці, з яких вони читають. */
function bodiesOf(
  table: VirtualTableContract,
  register: RegisterContract,
  { physical, attributeCase }: VirtualTableInput
): { grouped: string; rows?: string; reads: QualifiedName[] } {
  const { kind } = table
  if (kind === "sliceLast") {
    const records = tableOf(physical, register.movements)
    const period = standardColumn(records, periodColumn(), attributeCase).name
    const [, , active] = recorderColumns()
    const recorder =
      register.source === "records"
        ? undefined
        : recorderPairOf(records, attributeCase)
    return {
      grouped: renderSlice(table, {
        table: register.movements,
        period,
        ...(recorder === undefined
          ? {}
          : {
              recorder: {
                type: recorder.type.name,
                id: recorder.id.name,
                active: standardColumn(records, active!, attributeCase).name,
              },
            }),
      }),
      reads: [register.movements],
    }
  }
  const sources = sourcesOf(register, physical, attributeCase)
  // Ключ регістра в результаті — той самий, що в проєкції: оболонка проведення
  // рендерить умову коду за `key` контракту, а гілки проєктують ключ проєкції.
  // Решта ключа — колонки періоду.
  const key = sources.projection.key.map((k) => k.column)
  const own = table.columns
    .slice(0, table.key.length)
    .filter((c) => c.part === undefined)
  if (own.length !== key.length || own.some((c, i) => c.name !== key[i]))
    throw new Error(`internal: key of ${table.function.name}`)
  return {
    ...renderBodies(table, sources, armsFor(kind, table, sources)),
    reads: [
      register.movements,
      sources.turnovers.table,
      ...(sources.totals === undefined ? [] : [sources.totals]),
    ],
  }
}

/**
 * Генератор `virtualTables` (регістри «Віртуальні таблиці»): функції віртуальних
 * таблиць кожного регістра з контракту. `EXECUTE` — читачам основної таблиці
 * (`tableReaders`, те саме правило, що `SELECT` таблиць регістра), `PUBLIC` —
 * ні.
 */
export function buildVirtualTableUnits(input: VirtualTableInput): SqlUnit[] {
  const units: SqlUnit[] = []
  for (const register of input.registers) {
    const movementsAccess = input.access.find(
      (a) =>
        a.table.schema === register.movements.schema &&
        a.table.name === register.movements.name
    )
    const readers =
      movementsAccess === undefined ? [] : tableReaders(movementsAccess)
    const add = (sql: string, extra: Partial<SqlUnit> = {}) =>
      units.push({
        ...generatedUnit(sql, register.movements.schema, input.parse),
        module: input.module,
        generator: "virtualTables",
        ownerObjectId: register.registerId,
        ...extra,
      })
    for (const table of register.virtualTables) {
      if (table.key.some((c, i) => c !== table.columns[i]?.name))
        throw new Error(`internal: key of ${table.function.name}`)
      const { grouped, rows, reads } = bodiesOf(table, register, input)
      const functions: [QualifiedName, string][] = [[table.function, grouped]]
      if (table.rows !== undefined)
        functions.push([table.rows, must(rows, `rows of ${table.kind}`)])
      for (const [name, body] of functions) {
        add(renderFunction(table, name, body), {
          requires: reads.map((name): CreationNode => ({
            type: "table",
            ...name,
          })),
        })
        const signature = `${qualified(name)}(${table.parameters.map((p) => p.type).join(", ")})`
        for (const sql of executeGrants(signature, readers)) add(sql)
      }
    }
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}
