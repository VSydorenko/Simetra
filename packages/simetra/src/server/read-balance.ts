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
  /**
   * Column of the opening balance in `source` of {@link LevelsBalance}; the rows
   * of `balanceRows` carry it under the same name.
   */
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

/**
 * Колонка рядка. Усередині запиту вона зветься за місцем (`as`): ім'я виміру
 * дає застосунок, і поруч зі службовою колонкою воно могло б збігтися з нею.
 * Своє ім'я (`name`) вона дістає лише в зовнішньому переліку; там унікальність
 * тримає перевірка імен регістра (`register.measure-name-clash`).
 */
type Column = { name: string; as: string } & (
  | { role: "dimension" | "period" | "document" | "moment" | "sum" }
  | { role: "opening"; resource: LevelsResource }
)
const isAmount = ({ role }: Column) => role === "sum" || role === "opening"

/**
 * The rows a groups plan with `balance` is formed over, as its `FROM`. They
 * have the columns of the source that the plan names, with the `opening` column
 * of every resource. `turnovers` and `opening` are the two reads, each with its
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
  const dimensionsOf = (groups: readonly GroupBy[]) => [
    ...new Set(
      groups
        .filter(
          ({ attribute, step }) =>
            step === undefined && attribute !== recorder?.attribute
        )
        .flatMap(({ attribute }) => columnsOf(attributeOf(attribute)))
    ),
  ]
  const period = groupBy.find(({ step }) => step !== undefined)
  const step = finestPeriodStep(groupBy)
  const documentAt = groupBy.findIndex(
    ({ attribute }) => attribute === recorder?.attribute
  )

  const placed = (role: "dimension" | "document", as: string, of: string[]) =>
    of.map((name, i): Column => ({ name, as: `${as}${i}`, role }))
  const columns: Column[] = [
    ...placed("dimension", "k", dimensionsOf(groupBy)),
    ...(period === undefined
      ? []
      : [
          {
            name: attributeOf(period.attribute).column,
            as: "p",
            role: "period" as const,
          },
        ]),
    ...(documentAt === -1
      ? []
      : placed("document", "d", columnsOf(attributeOf(recorder!.attribute)))),
    ...(recorder === undefined
      ? []
      : [{ name: recorder.moment, as: "m", role: "moment" as const }]),
    ...sum.map((name, i) => ({
      name: attributeOf(name).column,
      as: `v${i}`,
      role: "sum" as const,
    })),
    ...resources.map((resource, i) => ({
      name: resource.opening,
      as: `o${i}`,
      role: "opening" as const,
      resource,
    })),
  ]
  /** Рядок рівно цих колонок: гілки `UNION ALL` стоять за місцем. */
  const row = (of: (column: Column) => string) =>
    columns.map((column) => `${of(column)} AS ${column.as}`).join(", ")
  /** Ті самі рядки під іменами джерела. */
  const named = (rows: string) =>
    `(SELECT ${columns.map(({ as, name }) => `t.${as} AS ${ident(name)}`).join(", ")} FROM (${rows}) t) t`
  const read = ({ name, role }: Column) =>
    role === "period"
      ? periodStart(`t.${ident(name)}`, step!)
      : `t.${ident(name)}`
  const net = ({ receipt, expense }: LevelsResource) =>
    `t.v${sum.indexOf(receipt)} - t.v${sum.indexOf(expense)}`
  /** Рядок, згорнутий за всім, крім моменту й чисел. */
  const folded = row((column) =>
    column.role === "moment"
      ? `pg_catalog.min(t.${column.as})`
      : isAmount(column)
        ? `pg_catalog.sum(t.${column.as})`
        : `t.${column.as}`
  )
  const folding = columns
    .filter((column) => !isAmount(column) && column.role !== "moment")
    .map(({ as }) => `t.${as}`)

  /** Гілка початку після `rows`; `first` — її колонки перед спільними. */
  const withOpening = (rows: string, first = "") =>
    opening === undefined
      ? rows
      : `${rows} UNION ALL SELECT ${first}${row((column) => {
          switch (column.role) {
            case "dimension":
            case "opening":
              return `t.${ident(column.name)}`
            case "sum":
              return "0"
            default:
              return "NULL"
          }
        })} FROM ${opening.from}${opening.where}`

  if (document !== undefined) {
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
    const before =
      `(${documentPlace("t.first", "t.label", "t.id").join(", ")}) < ` +
      `(${documentPlace("t.held", held[0], held[1]).join(", ")})`
    const documents = `SELECT t.own, ${row((of) => {
      switch (of.role) {
        case "dimension":
          return `t.${of.as}`
        case "sum":
          return `CASE WHEN t.own THEN t.${of.as} ELSE 0 END`
        case "opening":
          return `CASE WHEN t.own THEN 0 ELSE ${net(of.resource)} END`
        default:
          return `CASE WHEN t.own THEN t.${of.as} END`
      }
    })} FROM (SELECT ${[
      ...columns
        .filter(({ role }) => role !== "opening")
        .map((of) => `${read(of)} AS ${of.as}`),
      `${label} AS label`,
      `${id} AS id`,
      `(${isHeld}) AS own`,
      `pg_catalog.min(${moment}) OVER (PARTITION BY ${label}, ${id}) AS first`,
      `pg_catalog.min(${moment}) FILTER (WHERE ${isHeld}) OVER () AS held`,
    ].join(
      ", "
    )} FROM ${turnovers.from}${turnovers.where}) t WHERE t.own OR ${before}`
    // Без рухів документа рядок стоїть лише з ненульовим залишком. Нуль
    // судиться за ключами звіту: його складають і початок, і документи до цього.
    const kept = resources.map((_, i) => `pg_catalog.sum(t.o${i}) <> ${ZERO}`)
    return named(
      `SELECT ${folded} FROM (${withOpening(documents, "false, ")}) t GROUP BY ${["t.own", ...folding].join(", ")} ` +
        `HAVING t.own OR ${kept.join(" OR ")}`
    )
  }

  const rows = withOpening(
    `SELECT ${row((column) =>
      column.role === "opening"
        ? // Тип — явно: без читання початку іншої гілки, що дала б його, немає.
          `0::${attributeOf(column.resource.receipt).castType}`
        : read(column)
    )} FROM ${turnovers.from}${turnovers.where}`
  )

  // Сітка — над групами до документа: під ним рядків без рухів не буває.
  const grid = documentAt === -1 ? groupBy : groupBy.slice(0, documentAt)
  const gridStep = finestPeriodStep(grid)
  if (gridStep === undefined) return named(rows)

  /*
   * Період без рухів показує залишок, що тягнеться з попереднього. Рядок
   * дописується лише там, де залишок не нуль, тож кожен дописаний рядок — рядок
   * відповіді, і межа рядків спиняє розгортання раніше, ніж воно стане дорогим.
   */
  // Виміри груп до документа — початок переліку вимірів.
  const keys = dimensionsOf(grid).map((_, i) => `k${i}`)
  const listed = keys.map((key) => `t.${key}`)
  const partition =
    listed.length === 0 ? "" : `PARTITION BY ${listed.join(", ")} `
  const cut = periodStart("t.p", gridStep)
  const bound = (date: string | null) =>
    startMoment(`${bind(date)}::pg_catalog.date`, gridStep)
  const next = `t.p::pg_catalog.timestamp + ${intervalOf(gridStep)}`
  const last = `t.next::pg_catalog.timestamp - ${intervalOf(gridStep)}`
  const end = dates.to === null ? "t.last" : bound(dates.to)
  return named(
    `WITH f AS (SELECT ${folded} FROM (${rows}) t GROUP BY ${folding.join(", ")}), ` +
      `e AS (SELECT ${[
        ...listed,
        "t.p",
        "pg_catalog.lead(t.p) OVER w AS next",
        "pg_catalog.max(t.p) OVER () AS last",
        ...resources.map((_, i) => `pg_catalog.sum(t.n${i}) OVER w AS n${i}`),
      ].join(", ")} FROM (SELECT ${[
        ...listed,
        `${cut} AS p`,
        ...resources.map(
          (resource, i) => `pg_catalog.sum(t.o${i} + ${net(resource)}) AS n${i}`
        ),
      ].join(", ")} FROM f t GROUP BY ${[...listed, cut].join(", ")}) t ` +
      `WINDOW w AS (${partition}ORDER BY t.p NULLS FIRST ROWS UNBOUNDED PRECEDING)), ` +
      // Ряд — у переліку `SELECT`, а не у `FROM`: там база склала б його цілим
      // до того, як межа його спинить.
      `g AS (SELECT ${[
        ...listed,
        `pg_catalog.generate_series(coalesce(${next}, ${bound(dates.from)}), ` +
          `coalesce(${last}, ${end}), ${intervalOf(gridStep)})::pg_catalog.date AS p`,
      ].join(", ")} FROM e t WHERE ${resources
        .map((_, i) => `t.n${i} <> ${ZERO}`)
        .join(" OR ")} LIMIT ${bind(String(max + 1))}) ` +
      `SELECT ${row(({ as }) => `t.${as}`)} FROM f t UNION ALL SELECT ${row(
        (column) =>
          column.role === "period" || keys.includes(column.as)
            ? `t.${column.as}`
            : isAmount(column)
              ? "0"
              : "NULL"
      )} FROM g t`
  )
}
