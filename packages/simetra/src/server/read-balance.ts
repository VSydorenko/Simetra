import {
  PAIR_LABEL_COLLATION,
  columnsOf,
  finestPeriodStep,
  type ReportPeriodStep,
  type RuntimeAttribute,
} from "simetra/model"
import { ident, literal, type GroupBy } from "./read"
import type { FilterColumn } from "./read-filter"

/**
 * Рядки звіту для плану груп (спека звітів §5.4): одне згортання за
 * найдрібнішими групами, з якого план складає рівні й наростання. Окремої суми
 * рівнів тут немає, лише `FROM`: обороти, залишок на початок і нульові рядки
 * періодів без рухів. Залишок рахується від кінця відрізка: так місяці відрізка
 * читаються один раз.
 */

/** The document of a source by document. */
export interface LevelsRecorder {
  /** Attribute of the document in the source. */
  attribute: string
  /** Column of the earliest moment of the document in a row of the source. */
  moment: string
}

/** One resource whose balance runs over time. */
export interface LevelsResource {
  /** Column of the resource in `source` of {@link LevelsBalance}. */
  balance: string
  /** Attributes of the turnovers, both in `measures`. */
  receipt: string
  expense: string
}

/**
 * The read of the balance at the end of a period: the moment `at`, or the last
 * microsecond before `start` when the period is empty because `start` is later.
 */
export interface LevelsClosing {
  virtualTable: "balance"
  at: string | null
  /** The start of the period of the report: no parameter of the function. */
  start: string | null
}

/**
 * Balances that run over the rows of a source of turnovers by period. A row of
 * a level has the balance after everything that stands before it in time.
 */
export interface LevelsBalance {
  /** Every resource of the register, also one the query does not sum. */
  resources: readonly LevelsResource[]
  /**
   * Where the balances at the end of the period are read, under the filter and
   * the narrowing of the query. The opening balance is this one minus the
   * turnovers of the period.
   */
  source: LevelsClosing
  /** Dates of the period, both included; `null` — an open bound. */
  dates: { from: string | null; to: string | null }
  /**
   * The one document the balances are held to: the documents before it go into
   * the opening balance, those after it are left out. The filter of the query
   * must not name the document. Needs `recorder`.
   */
  document?: { label: string; id: string }
}

/**
 * The rows of the source folded once by the finest groups of the query, before
 * the levels. The source must have ungrouped rows (`rows` of its catalog
 * entry), and the levels must be prefixes of `groupBy`.
 */
export interface LevelsFold {
  /**
   * Every turnover attribute of the source: a row where all of them are zero
   * is no movement and gives no row, whatever the query sums.
   */
  measures: readonly string[]
  balance?: LevelsBalance
}

/** The folded rows as the `FROM` of a groups plan, with the alias `t`. */
export interface LevelRows {
  from: string
  /**
   * Column of the number of groups the row reaches: it shows a row of every
   * level up to it, while its numbers and its moment go into all levels.
   * Absent — every row reaches all of them.
   */
  reach?: string
  /** Column of the opening balance by `balance` of its resource. */
  openings: ReadonlyMap<string, string>
}

/** `FROM` і `WHERE` одного читання, з аліасом `t`. */
interface Selection {
  from: string
  where: string
}

type Bind = (value: string | null, cast?: string) => string

// Нуль — того самого типу, що й сума: точного оператора `numeric` з цілим
// `pg_catalog` не має, тож узявся б підкладений у `public`.
const ZERO = "0::pg_catalog.numeric"

const INTERVALS: Record<ReportPeriodStep, string> = {
  day: "1 day",
  month: "1 month",
  quarter: "3 months",
  year: "1 year",
}
const intervalOf = (step: ReportPeriodStep) =>
  `${literal(INTERVALS[step])}::pg_catalog.interval`

// Через `timestamp`: `date_trunc` над самою датою бере `timestamptz`, і день
// залежав би від поясу сесії.
const startMoment = (date: string, step: ReportPeriodStep) =>
  `pg_catalog.date_trunc(${literal(step)}, ${date}::pg_catalog.timestamp)`

/** The first day of the step that `date` lies in. */
export const periodStart = (date: string, step: ReportPeriodStep): string =>
  `${startMoment(date, step)}::pg_catalog.date`

const byLabel = (label: string) =>
  `${label} COLLATE pg_catalog.${ident(PAIR_LABEL_COLLATION.name)}`

/**
 * The order of documents in time: the moment, then the label of the kind byte
 * by byte, then the id. One rule for the window of a plan and for «before the
 * document».
 */
const documentPlace = (moment: string, label: string, id: string): string[] => [
  moment,
  byLabel(label),
  id,
]

/** {@link documentPlace} of the rows of `t` as members of `ORDER BY`. */
export const documentOrder = (
  moment: string,
  { pair, column }: RuntimeAttribute
): string[] =>
  documentPlace(
    moment,
    `t.${ident(pair!.typeColumn)}`,
    `t.${ident(column)}`
  ).map((member) => `${member} NULLS FIRST`)

/** Перше вільне ім'я: фізичні імена колонок дає застосунок. */
function freeName(name: string, taken: ReadonlySet<string>): string {
  let free = name
  while (taken.has(free)) free = `_${free}`
  return free
}

/**
 * Колонка рядка. Усередині запиту вона зветься за місцем (`as`): ім'я виміру
 * дає застосунок, і поруч зі службовою колонкою воно могло б збігтися з нею.
 * Своє ім'я (`name`) вона дістає лише в зовнішньому переліку.
 */
type Column = { name: string; as: string } & (
  | { role: "dimension" | "period" | "document" | "moment" }
  | { role: "measure"; of: string }
)

/**
 * Скільки груп від початку мають рядок у періоді без рухів, де залишок не нуль;
 * нуль — таких рядків немає. Рахуються групи до останньої нечасової, що стоїть
 * до документа: рядок глибше повторював би залишок рядка перед ним, тож там
 * період є лише там, де був рух (спека звітів §5.4).
 */
function gridLength(
  groupBy: readonly GroupBy[],
  recorder: LevelsRecorder | undefined
): number {
  const documentAt = groupBy.findIndex(
    ({ attribute }) => attribute === recorder?.attribute
  )
  const before = documentAt === -1 ? groupBy : groupBy.slice(0, documentAt)
  const length =
    before.map(({ step }) => step === undefined).lastIndexOf(true) + 1
  return finestPeriodStep(groupBy.slice(0, length)) === undefined ? 0 : length
}

/**
 * The rows a groups plan with `fold` is formed over, as its `FROM`. They have
 * the columns of the source that the plan names; with a balance or a document
 * also the service ones of {@link LevelRows}. `turnovers` and `closing` are the two reads, each
 * with its own filter and narrowing.
 */
export function levelRows(
  {
    groupBy,
    max,
    recorder,
    fold: { measures, balance },
  }: {
    groupBy: readonly GroupBy[]
    max: number
    recorder?: LevelsRecorder
    fold: LevelsFold
  },
  attributes: ReadonlyMap<string, FilterColumn>,
  turnovers: Selection,
  closing: Selection | undefined,
  bind: Bind
): LevelRows {
  const attributeOf = (name: string): RuntimeAttribute => {
    const attribute = attributes.get(name)?.attribute
    // Запит уже звірено з каталогом; далі ті самі імена судить план груп.
    if (attribute === undefined)
      throw new Error("the rows of levels name an unknown attribute")
    return attribute
  }
  const isTimed = ({ attribute, step }: GroupBy) =>
    step !== undefined || attribute === recorder?.attribute
  /** Аліаси вимірів перших груп: вони — початок переліку вимірів. */
  const dimensionsOf = (groups: readonly GroupBy[]) => [
    ...new Set(
      groups
        .filter((group) => !isTimed(group))
        .flatMap(({ attribute }) => columnsOf(attributeOf(attribute)))
    ),
  ]
  const keysOf = (groups: readonly GroupBy[]) =>
    dimensionsOf(groups).map((_, i) => `t.k${i}`)

  const period = groupBy.find(({ step }) => step !== undefined)
  const step = finestPeriodStep(groupBy)
  const held = balance?.document
  const document =
    held !== undefined ||
    groupBy.some(({ attribute }) => attribute === recorder?.attribute)
      ? attributeOf(recorder!.attribute)
      : undefined
  const columns: Column[] = [
    ...dimensionsOf(groupBy).map((name, i): Column => ({
      name,
      as: `k${i}`,
      role: "dimension",
    })),
    ...(period === undefined
      ? []
      : [
          {
            name: attributeOf(period.attribute).column,
            as: "p",
            role: "period" as const,
          },
        ]),
    ...(document === undefined
      ? []
      : [
          { name: document.column, as: "di", role: "document" as const },
          {
            name: document.pair!.typeColumn,
            as: "dt",
            role: "document" as const,
          },
          { name: recorder!.moment, as: "m", role: "moment" as const },
        ]),
    ...measures.map((name, i) => ({
      name: attributeOf(name).column,
      as: `v${i}`,
      role: "measure" as const,
      of: name,
    })),
  ]
  /** Значення колонок за місцем: гілки `UNION ALL` мають один перелік. */
  const row = (of: (column: Column) => string) =>
    columns.map((column) => `${of(column)} AS ${column.as}`)
  const own = ({ as }: Column) => `t.${as}`
  const castOf = (name: string) => attributeOf(name).castType
  // Нуль — у типі міри: гілки `UNION ALL` різних типів база не розгортає.
  const zeroOf = (name: string) => `0::${castOf(name)}`
  /** Колонка рядка, що рухом не є. */
  const noMovement = (column: Column) =>
    column.role === "measure" ? zeroOf(column.of) : "NULL"
  /** Сума — у типі міри: сума цілих інакше стає `numeric`. */
  const sumOf = (value: string, name: string) =>
    `pg_catalog.sum(${value})::${castOf(name)}`
  const resources = balance?.resources ?? []
  const each = (of: (resource: LevelsResource, i: number) => string) =>
    resources.map(of)

  const read = [
    `SELECT ${[
      ...row(({ name, role }) =>
        role === "period"
          ? periodStart(`t.${ident(name)}`, step!)
          : `t.${ident(name)}`
      ),
      ...each(({ receipt }, i) => `${zeroOf(receipt)} AS b${i}`),
    ].join(", ")} FROM ${turnovers.from}${turnovers.where}`,
    ...(closing === undefined
      ? []
      : [
          `SELECT ${[
            ...row((column) =>
              column.role === "dimension"
                ? `t.${ident(column.name)}`
                : noMovement(column)
            ),
            ...each(({ balance: name }, i) => `t.${ident(name)} AS b${i}`),
          ].join(", ")} FROM ${closing.from}${closing.where}`,
        ]),
  ].join(" UNION ALL ")
  const folding = columns
    .filter(({ role }) => role !== "measure" && role !== "moment")
    .map(own)
  const groupedBy = (keys: readonly string[]) =>
    keys.length === 0 ? "" : ` GROUP BY ${keys.join(", ")}`
  const folded = `SELECT ${[
    ...row((column) =>
      column.role === "measure"
        ? sumOf(own(column), column.of)
        : column.role === "moment"
          ? `pg_catalog.min(${own(column)})`
          : own(column)
    ),
    ...each(({ receipt }, i) => `${sumOf(`t.b${i}`, receipt)} AS b${i}`),
  ].join(", ")} FROM (${read}) t${groupedBy(folding)}`

  // Рух — рядок, де хоч одна міра таблиці не нуль. Кожен такий рядок —
  // найдрібніший рядок відповіді, тож межа спиняє оператор ще до рівнів.
  const moved = `(${measures
    .map((name, i) => `t.v${i} <> ${zeroOf(name)}`)
    .join(" OR ")})`
  const limit = () => ` LIMIT ${bind(String(max + 1))}`
  const listed = (of: (column: Column) => string, rest: readonly string[]) =>
    [
      ...columns.map((column) => `${of(column)} AS ${ident(column.name)}`),
      ...rest,
    ].join(", ")
  if (balance === undefined && document === undefined) {
    return {
      from: `(SELECT ${listed(own, [])} FROM (${folded}) t WHERE ${moved}${limit()}) t`,
      openings: new Map(),
    }
  }

  const net = ({ receipt, expense }: LevelsResource) =>
    `t.v${measures.indexOf(receipt)} - t.v${measures.indexOf(expense)}`
  const ctes = [`f AS (${folded})`]
  let source = "f"
  let taken = (resource: LevelsResource) => `(${net(resource)})`
  if (held !== undefined) {
    // Момент — документа, а не руху: сусід, чиї рухи стоять по обидва боки від
    // цього документа, стоїть перед ним цілим або після нього цілим.
    const [label, id] = [
      `${bind(held.label)}::pg_catalog.text`,
      `${bind(held.id)}::pg_catalog.uuid`,
    ]
    const isHeld = `t.dt = ${label} AND t.di = ${id}`
    source = "x"
    ctes.push(
      `x AS (SELECT t.*, ${isHeld} AS own, ` +
        `pg_catalog.min(t.m) OVER (PARTITION BY t.dt, t.di) AS first, ` +
        `pg_catalog.min(t.m) FILTER (WHERE ${isHeld}) OVER () AS held FROM f t)`
    )
    const before =
      `(${documentPlace("t.first", "t.dt", "t.di").join(", ")}) < ` +
      `(${documentPlace("t.held", label, id).join(", ")})`
    // Документа немає — місця в часі немає теж: віднімається весь відрізок.
    taken = (resource) => `CASE WHEN ${before} THEN 0 ELSE ${net(resource)} END`
  }

  /*
   * Рядок початку: за всіма вимірами груп, без часу. Його числа потрібні всім
   * рівням, а рядок показу він дає лише групам, що стоять до часу, і лише коли
   * початок не нуль саме в них: під часом доданки +5 і −5 рядка не мають.
   */
  const keys = keysOf(groupBy)
  const timedAt = groupBy.findIndex(isTimed)
  const outer = timedAt === -1 ? groupBy.length : timedAt
  const outerKeys = keysOf(groupBy.slice(0, outer))
  const opening = (resource: LevelsResource, i: number) =>
    `pg_catalog.sum(t.b${i} - ${taken(resource)})`
  const openings = each(
    (resource, i) =>
      `${opening(resource, i)}::${castOf(resource.receipt)} AS o${i}`
  )
  const anyOpening = (of: (value: string) => string) =>
    each((resource, i) => `${of(opening(resource, i))} <> ${ZERO}`).join(" OR ")
  const whole = outerKeys.length === keys.length
  const openingReach =
    outer === 0 || whole
      ? String(outer)
      : `CASE WHEN ${anyOpening((value) => `pg_catalog.sum(${value}) OVER (PARTITION BY ${outerKeys.join(", ")})`)} THEN ${outer} ELSE 0 END`
  const zeros = each(({ receipt }, i) => `${zeroOf(receipt)} AS o${i}`)
  const movements = (reached: number, where: string) =>
    `SELECT ${[...row(own), ...zeros, `${reached} AS reach`].join(", ")} FROM ${source} t WHERE ${held === undefined ? "" : "t.own AND "}${where}`
  ctes.push(
    `v AS (${movements(groupBy.length, moved)}${limit()})`,
    `s AS (SELECT * FROM v${
      balance === undefined
        ? ""
        : ` UNION ALL (SELECT ${[
            ...row((column) =>
              column.role === "dimension" ? own(column) : noMovement(column)
            ),
            ...openings,
            `${openingReach} AS reach`,
          ].join(
            ", "
          )} FROM ${source} t${groupedBy(keys)} HAVING ${anyOpening((value) => value)}` +
          // Кожен рядок початку — рядок відповіді, лише коли він і є групою до
          // часу.
          `${outer > 0 && whole ? limit() : ""})`
    })`
  )
  /*
   * Рядок, чиї рухи дали нуль, показу не дає, а момент його документа лишається:
   * місце документа в часі — за найранішим з усіх рухів, і документ із самих
   * нулів у відрізку є. Стоїть поза `s`: сітка не має вважати його рухом. Коли
   * рухів більше за межу, звіт уже відмовлено, тож решту згорнутого не читаємо.
   */
  const rest = ["SELECT * FROM s"]
  if (document !== undefined)
    rest.push(
      movements(
        0,
        `t.m IS NOT NULL AND NOT ${moved} AND ` +
          `(SELECT pg_catalog.count(*) FROM v) <= ${bind(String(max))}::pg_catalog.int8`
      )
    )

  const names = new Set(columns.map(({ name }) => name))
  const reach = freeName("reach", names)
  const openingNames = new Map(
    each(({ balance: name }) => name).map((name, i) => [
      name,
      freeName(`opening_${i}`, names),
    ])
  )
  const result = (): LevelRows => ({
    from: `(WITH ${ctes.join(", ")} SELECT ${listed(own, [
      ...[...openingNames.values()].map(
        (name, i) => `t.o${i} AS ${ident(name)}`
      ),
      `t.reach AS ${ident(reach)}`,
    ])} FROM (${rest.join(" UNION ALL ")}) t) t`,
    openings: openingNames,
    reach,
  })
  const grid = groupBy.slice(
    0,
    balance === undefined || held !== undefined
      ? 0
      : gridLength(groupBy, recorder)
  )
  if (balance === undefined || grid.length === 0) return result()

  /*
   * Період без рухів показує залишок, що тягнеться з попереднього. Рядок
   * дописується лише там, де залишок не нуль, тож кожен дописаний рядок — рядок
   * відповіді, і межа рядків спиняє розгортання раніше, ніж воно стане дорогим.
   */
  const gridStep = finestPeriodStep(grid)!
  const gridKeys = keysOf(grid)
  const partition =
    gridKeys.length === 0 ? "" : `PARTITION BY ${gridKeys.join(", ")} `
  const cut = periodStart("t.p", gridStep)
  const bound = (date: string | null) =>
    startMoment(`${bind(date)}::pg_catalog.date`, gridStep)
  const next = `t.p::pg_catalog.timestamp + ${intervalOf(gridStep)}`
  const last = `t.next::pg_catalog.timestamp - ${intervalOf(gridStep)}`
  const { dates } = balance
  const end = dates.to === null ? "t.last" : bound(dates.to)
  ctes.push(
    `e AS (SELECT ${[
      ...gridKeys,
      "t.p",
      "pg_catalog.lead(t.p) OVER w AS next",
      "pg_catalog.max(t.p) OVER () AS last",
      ...each((_, i) => `pg_catalog.sum(t.n${i}) OVER w AS n${i}`),
    ].join(", ")} FROM (SELECT ${[
      ...gridKeys,
      `${cut} AS p`,
      ...each(
        (resource, i) => `pg_catalog.sum(t.o${i} + ${net(resource)}) AS n${i}`
      ),
    ].join(", ")} FROM s t GROUP BY ${[...gridKeys, cut].join(", ")}) t ` +
      `WINDOW w AS (${partition}ORDER BY t.p NULLS FIRST ROWS UNBOUNDED PRECEDING))`,
    // Ряд — у переліку `SELECT`, а не у `FROM`: там база склала б його цілим
    // до того, як межа його спинить.
    `g AS (SELECT ${[
      ...gridKeys,
      `pg_catalog.generate_series(coalesce(${next}, ${bound(dates.from)}), ` +
        `coalesce(${last}, ${end}), ${intervalOf(gridStep)})::pg_catalog.date AS p`,
    ].join(", ")} FROM e t WHERE ${each((_, i) => `t.n${i} <> ${ZERO}`).join(
      " OR "
    )}${limit()})`
  )
  rest.push(
    `SELECT ${[
      ...row((column) =>
        column.role === "period" || gridKeys.includes(own(column))
          ? own(column)
          : noMovement(column)
      ),
      ...zeros,
      `${grid.length} AS reach`,
    ].join(", ")} FROM g t`
  )
  return result()
}
