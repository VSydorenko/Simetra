import {
  PAIR_LABEL_COLLATION,
  columnsOf,
  finestPeriodStep,
  type RegisterReadQuery,
  type ReportPeriodStep,
  type RuntimeAttribute,
} from "simetra/model"
import { ident, literal, type GroupBy } from "./read"
import type { FilterColumn } from "./read-filter"

/**
 * Залишок у часі для плану груп (спека звітів §5.4): рядки, з яких план
 * складає рівні й наростання. Окремої суми рівнів тут немає, лише `FROM`:
 * обороти за періодом, залишок на початок і нульові рядки періодів без рухів.
 * Рядок початку й рядок без рухів не мають періоду чи документа: план додає їх
 * у суму, а у відповідь не пускає.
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
  /** Column of the opening balance in `source` of {@link LevelsBalance}. */
  opening: string
  /** Attributes of the turnovers, both in `sum`. */
  receipt: string
  expense: string
}

/**
 * Balances that run over the rows of a source of turnovers by period. A row of
 * a level has the balance after everything that stands before it in time.
 */
export interface LevelsBalance {
  resources: readonly LevelsResource[]
  /**
   * Where the balances at the start of the period are read, under the filter
   * and the narrowing of the query; absent — the period has no start.
   */
  source?: Exclude<RegisterReadQuery["source"], string>
  /** Dates of the period, both included; `null` — an open bound. */
  dates: { from: string | null; to: string | null }
  /**
   * The one document the balances are held to: the documents before it go into
   * the opening balance, those after it are left out. The filter of the query
   * must not name the document. Needs `recorder`.
   */
  document?: { label: string; id: string }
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

/** Колонка початку ресурсу `i`: із префіксом, бо поряд стоять виміри. */
export const openingColumn = (i: number): string =>
  ident(`simetra_opening_${i}`)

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

/**
 * Whether a key of time stands in the answer: a collapsed key does not count,
 * and an empty one is a row that only adds to the totals.
 */
export const isPresentKey = (key: string): string =>
  `(GROUPING(${key}) = 1 OR ${key} IS NOT NULL)`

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

/** Чим колонка є в рядку: від цього залежить, що в ній має рядок без рухів. */
type Column = { sql: string } & (
  | { role: "dimension" | "period" | "document" | "moment" | "sum" }
  | { role: "opening"; resource: LevelsResource }
)

/**
 * The rows a groups plan with `balance` is formed over, as its `FROM`. They
 * have the columns of the source that the plan names, with `openingColumn` of
 * every resource. `turnovers` and `opening` are the two reads, each with its
 * own filter and narrowing.
 */
export function balanceRows(
  {
    groupBy,
    sum = [],
    max,
    recorder,
    balance: { resources, dates, document },
  }: {
    groupBy: readonly GroupBy[]
    sum?: readonly string[] | undefined
    max: number
    recorder?: LevelsRecorder
    balance: LevelsBalance
  },
  attributes: ReadonlyMap<string, FilterColumn>,
  turnovers: Selection,
  opening: Selection | undefined,
  bind: Bind
): string {
  const attributeOf = (name: string): RuntimeAttribute => {
    const attribute = attributes.get(name)?.attribute
    // Запит уже звірено з каталогом; далі ті самі імена судить план груп.
    if (attribute === undefined)
      throw new Error("a balance names an unknown attribute")
    return attribute
  }
  const columnOf = (name: string) => ident(attributeOf(name).column)
  const isDimension = ({ attribute, step }: GroupBy) =>
    step === undefined && attribute !== recorder?.attribute
  const dimensionsOf = (groups: readonly GroupBy[]) => [
    ...new Set(
      groups
        .filter(isDimension)
        .flatMap(({ attribute }) => columnsOf(attributeOf(attribute)))
        .map(ident)
    ),
  ]
  const period = groupBy.find(({ step }) => step !== undefined)
  const step = finestPeriodStep(groupBy)
  const byDocument = groupBy.some((g) => g.attribute === recorder?.attribute)

  const columns: Column[] = [
    ...dimensionsOf(groupBy).map((sql) => ({
      sql,
      role: "dimension" as const,
    })),
    ...(period === undefined
      ? []
      : [{ sql: columnOf(period.attribute), role: "period" as const }]),
    ...(byDocument
      ? columnsOf(attributeOf(recorder!.attribute)).map((column) => ({
          sql: ident(column),
          role: "document" as const,
        }))
      : []),
    ...(recorder === undefined
      ? []
      : [{ sql: ident(recorder.moment), role: "moment" as const }]),
    ...sum.map((name) => ({ sql: columnOf(name), role: "sum" as const })),
    ...resources.map((resource, i) => ({
      sql: openingColumn(i),
      role: "opening" as const,
      resource,
    })),
  ]
  /** Рядок рівно цих колонок: гілки `UNION ALL` стоять за місцем. */
  const row = (of: (column: Column) => string) =>
    columns.map((column) => `${of(column)} AS ${column.sql}`).join(", ")
  const own = ({ sql, role }: Column) =>
    role === "period" ? periodStart(`t.${sql}`, step!) : `t.${sql}`
  const net = ({ receipt, expense }: LevelsResource) =>
    `t.${columnOf(receipt)} - t.${columnOf(expense)}`

  let rows: string
  if (document === undefined) {
    rows = `SELECT ${row((column) =>
      column.role === "opening"
        ? // Тип — явно: без читання початку іншої гілки, що дала б його, немає.
          `0::${attributeOf(column.resource.receipt).castType}`
        : own(column)
    )} FROM ${turnovers.from}${turnovers.where}`
  } else {
    // Момент — документа, а не руху: сусід, чиї рухи стоять по обидва боки від
    // цього документа, стоїть перед ним цілим або після нього цілим.
    const { pair, column } = attributeOf(recorder!.attribute)
    const label = `t.${ident(pair!.typeColumn)}`
    const id = `t.${ident(column)}`
    const moment = `t.${ident(recorder!.moment)}`
    const held = [
      `${bind(document.label)}::pg_catalog.text`,
      `${bind(document.id)}::pg_catalog.uuid`,
    ] as const
    const isHeld = `${label} = ${held[0]} AND ${id} = ${held[1]}`
    const read = [
      ...new Set([
        ...columns
          .filter(({ role }) => role !== "opening")
          .map(({ sql }) => sql),
        ident(pair!.typeColumn),
        ident(column),
      ]),
    ].map((sql) => `t.${sql}`)
    const before =
      `(${documentPlace("t.simetra_moment", label, id).join(", ")}) < ` +
      `(${documentPlace("t.simetra_held", held[0], held[1]).join(", ")})`
    rows =
      `SELECT ${row((of) => {
        switch (of.role) {
          case "dimension":
            return own(of)
          case "sum":
            return `CASE WHEN t.simetra_own THEN ${own(of)} ELSE 0 END`
          case "opening":
            return `CASE WHEN t.simetra_own THEN 0 ELSE ${net(of.resource)} END`
          default:
            return `CASE WHEN t.simetra_own THEN ${own(of)} END`
        }
      })} FROM (SELECT ${read.join(", ")}, ` +
      `(${isHeld}) AS simetra_own, ` +
      `pg_catalog.min(${moment}) OVER (PARTITION BY ${label}, ${id}) AS simetra_moment, ` +
      `pg_catalog.min(${moment}) FILTER (WHERE ${isHeld}) OVER () AS simetra_held ` +
      `FROM ${turnovers.from}${turnovers.where}) t WHERE t.simetra_own OR ${before}`
  }
  if (opening !== undefined) {
    rows += ` UNION ALL SELECT ${row((column) => {
      switch (column.role) {
        case "dimension":
          return `t.${column.sql}`
        case "opening":
          return `t.${ident(column.resource.opening)}`
        case "sum":
          return "0"
        default:
          return "NULL"
      }
    })} FROM ${opening.from}${opening.where}`
  }

  // Сітка — над групами до документа: під ним рядків без рухів не буває.
  const documentAt = groupBy.findIndex(
    ({ attribute }) => attribute === recorder?.attribute
  )
  const grid = documentAt === -1 ? groupBy : groupBy.slice(0, documentAt)
  const gridStep = finestPeriodStep(grid)
  if (document !== undefined || gridStep === undefined) return `(${rows}) t`

  /*
   * Період без рухів показує залишок, що тягнеться з попереднього. Рядок
   * дописується лише там, де залишок не нуль, тож кожен дописаний рядок — рядок
   * відповіді, і межа рядків спиняє розгортання раніше, ніж воно стане дорогим.
   */
  const at = columnOf(period!.attribute)
  const keys = dimensionsOf(grid)
  const listed = keys.map((key) => `t.${key}`)
  const partition =
    listed.length === 0 ? "" : `PARTITION BY ${listed.join(", ")} `
  const cut = periodStart(`t.${at}`, gridStep)
  const bound = (date: string | null) =>
    startMoment(`${bind(date)}::pg_catalog.date`, gridStep)
  const next = `t.${at}::pg_catalog.timestamp + ${intervalOf(gridStep)}`
  const last = `t.simetra_next::pg_catalog.timestamp - ${intervalOf(gridStep)}`
  const end = dates.to === null ? "t.simetra_last" : bound(dates.to)
  const folding = columns.filter(({ role }) =>
    ["dimension", "period", "document"].includes(role)
  )
  return (
    `(WITH f AS (SELECT ${row(({ sql, role }) =>
      role === "moment"
        ? `pg_catalog.min(t.${sql})`
        : role === "sum" || role === "opening"
          ? `pg_catalog.sum(t.${sql})`
          : `t.${sql}`
    )} FROM (${rows}) t GROUP BY ${folding.map(({ sql }) => `t.${sql}`).join(", ")}), ` +
    `e AS (SELECT ${[
      ...listed,
      `t.${at}`,
      `pg_catalog.lead(t.${at}) OVER w AS simetra_next`,
      `pg_catalog.max(t.${at}) OVER () AS simetra_last`,
      ...resources.map(
        (_, i) =>
          `pg_catalog.sum(t.simetra_net_${i}) OVER w AS simetra_net_${i}`
      ),
    ].join(", ")} FROM (SELECT ${[
      ...listed,
      `${cut} AS ${at}`,
      ...resources.map(
        (resource, i) =>
          `pg_catalog.sum(t.${openingColumn(i)} + ${net(resource)}) AS simetra_net_${i}`
      ),
    ].join(", ")} FROM f t GROUP BY ${[...listed, cut].join(", ")}) t ` +
    `WINDOW w AS (${partition}ORDER BY t.${at} NULLS FIRST ROWS UNBOUNDED PRECEDING)), ` +
    // Ряд — у переліку `SELECT`, а не у `FROM`: там база склала б його цілим
    // до того, як межа його спинить.
    `g AS (SELECT ${[
      ...listed,
      `pg_catalog.generate_series(coalesce(${next}, ${bound(dates.from)}), ` +
        `coalesce(${last}, ${end}), ${intervalOf(gridStep)})::pg_catalog.date AS ${at}`,
    ].join(", ")} FROM e t WHERE ${resources
      .map((_, i) => `t.simetra_net_${i} <> ${ZERO}`)
      .join(" OR ")} LIMIT ${bind(String(max + 1))}) ` +
    `SELECT ${row(({ sql }) => `t.${sql}`)} FROM f t UNION ALL SELECT ${row(
      ({ sql, role }) =>
        role === "period" || keys.includes(sql)
          ? `t.${sql}`
          : role === "sum" || role === "opening"
            ? "0"
            : "NULL"
    )} FROM g t) t`
  )
}
