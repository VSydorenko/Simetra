import {
  PAIR_LABEL_COLLATION,
  columnsOf,
  conditionLeaves,
  finestPeriodStep,
  type ReportPeriodStep,
  type Filter,
  type FilterCondition,
  type RuntimeAttribute,
} from "simetra/model"
import { ident, literal, textArray, utcText, type GroupBy } from "./read"
import { renderFilter, type FilterColumn } from "./read-filter"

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
   * Another query shows the same periods in its rows: an open end is then the
   * last period of all folded movements, also of those that come to zero.
   */
  sharesPeriods?: boolean
  /**
   * The one document the balances are held to: the documents before it go into
   * the opening balance, those after it are left out. The filter of the query
   * must not name the document. Needs `recorder`.
   */
  document?: {
    label: string
    id: string
    /**
     * Where it stands in time, as `utcText`, whatever else the query filters
     * by; `null` — it has no movements in the period, and no balance.
     */
    moment: string | null
  }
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

/** One object on the way from a dimension to an attribute. */
export interface LevelsStep {
  /** The table of the object, rendered, and its key. */
  table: string
  key: string
  /**
   * Columns of the attribute taken from it: of every step but the last it is the
   * one column that refers to the object of the next step.
   */
  columns: readonly string[]
}

/**
 * An attribute that references lead to from a dimension, taken as a dimension of
 * the query: `attribute` names it and its columns in the folded rows, the columns
 * of the last step are the same ones in the table of its object.
 */
export interface LevelsThrough {
  attribute: RuntimeAttribute
  /** Column of the dimension in the source. */
  dimension: string
  /** At least one. */
  steps: readonly LevelsStep[]
  /**
   * The code of the application gives the value for the object the steps lead
   * to: the last step takes the key of its own row. Without `values` the
   * attribute is that key, empty for a row the reader may not see.
   */
  computed?: { values?: ComputedValues }
}

/** What the code gave, by position: an empty value is `null`. */
export interface ComputedValues {
  /** Every object it was asked about, also one without a value. */
  ids: readonly string[]
  /** The value as the text of a parameter of the type of the attribute. */
  values: readonly (string | null)[]
}

/** Column of the flag that a row on the way to the value is not visible. */
export const hiddenColumn = ({ column }: RuntimeAttribute): string =>
  `${column}_hidden`

/**
 * The same attributes under short names of their columns, none of `taken`: the
 * query names such an attribute by its path, and the database cuts a longer name
 * at 63 bytes, so a value and its flag, or two paths, would become one column.
 */
export function shortThrough(
  through: readonly LevelsThrough[],
  taken: readonly string[]
): LevelsThrough[] {
  return through.map(({ attribute, ...rest }, i) => {
    const { pair } = attribute
    // Усі похідні імена починаються з цього, тож вільним мусить бути початок.
    let column = `f${i}`
    while (taken.some((name) => name.startsWith(column))) column = `_${column}`
    return {
      ...rest,
      attribute: {
        ...attribute,
        column,
        ...(pair === undefined
          ? {}
          : { pair: { ...pair, typeColumn: `${column}_type` } }),
      },
    }
  })
}

/** Поле з коду в рядках після з'єднань: `at` — `id` видимого об'єкта. */
interface CodedColumn {
  attribute: RuntimeAttribute
  given: ComputedValues
  at: string
  value: string
}

/**
 * Рядки `rows`, з'єднані зі значеннями з коду. `OFFSET 0` не дає базі злити їхній
 * відбір із судом {@link judgedComputed}: рядок, який відбір прибрав, у переліку
 * кода не стоїть, і суд, узятий першим, відмовив би правильному звітові.
 */
const withComputed = (
  rows: string,
  coded: readonly CodedColumn[],
  bind: Bind
): string =>
  `SELECT ${[
    "t.*",
    ...coded.flatMap(({ attribute, at, value }) => [
      `${value}.value::${attribute.castType} AS ${value}`,
      `(t.${at} IS NOT NULL AND ${value}.id IS NULL) AS ${value}_lost`,
    ]),
  ].join(", ")} FROM (${rows} OFFSET 0) t` +
  coded
    .map(
      ({ given, at, value }) =>
        ` LEFT JOIN unnest(${bind(textArray(given.ids), "uuid[]")}, ${bind(textArray(given.values), "text[]")}) ${value}(id, value) ON ${value}.id = t.${at}`
    )
    .join("")

/**
 * Відбір `condition` за значеннями з коду, а перед ним — суд: видимий об'єкт, про
 * який код не питали, — вада платформи, і оператор падає. Порожнє значення сховало
 * б її, а умова мовчки прибрала б рядок. Колонка в аргументі — щоб база не
 * порахувала помилки ще в плані; значення її в текст помилки не йде.
 */
const judgedComputed = (
  coded: readonly CodedColumn[],
  condition: string
): string =>
  `CASE ${coded
    .map(
      ({ at, value }) =>
        `WHEN t.${value}_lost THEN pg_catalog.encode(pg_catalog.uuid_send(t.${at}), 'report-computed-lost') IS NULL `
    )
    .join("")}ELSE ${condition} END`

/** The folded rows as the `FROM` of a groups plan, with the alias `t`. */
export interface LevelRows {
  from: string
  /**
   * Column of the number of groups the row reaches: it shows a row of every
   * level up to it, while its numbers and its moment go into all levels.
   * Absent — every row reaches all of them.
   */
  reach?: string
  /** The same for the groups of columns; absent without them. */
  across?: string
  /** Column of the opening balance by `balance` of its resource. */
  openings: ReadonlyMap<string, string>
}

/** `FROM` і `WHERE` одного читання, з аліасом `t`. */
interface Selection {
  from: string
  where: string
}

/** Реквізити, які називають листи відбору. */
const filterAttributes = (filter: Filter): string[] =>
  conditionLeaves<FilterCondition>(filter, "").map(({ leaf }) => leaf.attribute)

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

/**
 * {@link documentPlace} of a row of `t` as text that sorts byte by byte in the
 * same order: a rank of one statement says nothing of a row of another. The
 * separator is below any character of a label: a space would put a label after
 * a longer one that begins with it.
 */
export const documentPlaceText = (
  moment: string,
  { pair, column }: RuntimeAttribute
): string =>
  `pg_catalog.concat_ws(pg_catalog.chr(1), ${[
    utcText(moment),
    `t.${ident(pair!.typeColumn)}`,
    `t.${ident(column)}`,
  ].join(", ")})`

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

/** Групи боку, що стоять до документа. */
function beforeDocument(
  groups: readonly GroupBy[],
  recorder: LevelsRecorder | undefined
): readonly GroupBy[] {
  const at = groups.findIndex(
    ({ attribute }) => attribute === recorder?.attribute
  )
  return at === -1 ? groups : groups.slice(0, at)
}

/**
 * Скільки груп РЯДКІВ від початку мають рядок у періоді без рухів, де залишок
 * не нуль: до останньої нечасової, що стоїть до документа. Рядок глибше
 * повторював би залишок рядка перед ним, тож там період є лише там, де був рух
 * (спека звітів §5.4).
 */
const steadyLength = (
  rows: readonly GroupBy[],
  recorder: LevelsRecorder | undefined
): number =>
  beforeDocument(rows, recorder)
    .map(({ step }) => step === undefined)
    .lastIndexOf(true) + 1

/**
 * The rows a groups plan with `fold` is formed over, as its `FROM`. They have
 * the columns of the source that the plan names; with a balance or a document
 * also the service ones of {@link LevelRows}. `turnovers` and `closing` are the two reads, each
 * with its own filter and narrowing; `joined` is the rest of the filter, the one
 * that needs an attribute of `through`, and `computed` the branches of it that name
 * a value of the code. Without `measures` nothing says what a movement is, and
 * every folded row stays, also one that comes to zero. The groups after the first `rowGroups` are
 * those of columns.
 */
export function levelRows(
  {
    groupBy,
    rowGroups = groupBy.length,
    max,
    recorder,
    fold: { measures, balance },
    through = [],
  }: {
    groupBy: readonly GroupBy[]
    rowGroups?: number
    max: number
    recorder?: LevelsRecorder
    fold: LevelsFold
    through?: readonly LevelsThrough[]
  },
  attributes: ReadonlyMap<string, FilterColumn>,
  turnovers: Selection,
  closing: Selection | undefined,
  joined: Filter | undefined,
  bind: Bind,
  computed?: Filter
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
  const rowSide = groupBy.slice(0, rowGroups)
  const colSide = groupBy.slice(rowGroups)
  /** Колонки ключа: порожнє значення й невидимий рядок — різні групи. */
  const keyColumnsOf = (name: string) => {
    const own = columnsOf(attributeOf(name))
    const { hidden } = attributes.get(name)!
    return [...own, ...(hidden === undefined ? [] : [hidden])]
  }
  /** Фізичні колонки вимірів груп, кожна раз. */
  const dimensionsOf = (groups: readonly GroupBy[]) => [
    ...new Set(
      groups
        .filter((group) => !isTimed(group))
        .flatMap(({ attribute }) => keyColumnsOf(attribute))
    ),
  ]
  const dimensions = dimensionsOf(groupBy)
  const keysOf = (groups: readonly GroupBy[]) =>
    dimensionsOf(groups).map((name) => `t.k${dimensions.indexOf(name)}`)

  const period = groupBy.find(({ step }) => step !== undefined)
  const step = finestPeriodStep(groupBy)
  const held = balance?.document
  const document =
    held !== undefined ||
    groupBy.some(({ attribute }) => attribute === recorder?.attribute)
      ? attributeOf(recorder!.attribute)
      : undefined
  const dimensionColumns = (names: readonly string[], prefix: string) =>
    names.map((name, i): Column => ({
      name,
      as: `${prefix}${i}`,
      role: "dimension",
    }))
  const rest: Column[] = [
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
  const columns = [...dimensionColumns(dimensions, "k"), ...rest]
  /** Значення колонок за місцем: гілки `UNION ALL` мають один перелік. */
  const row = (of: (column: Column) => string, list = columns) =>
    list.map((column) => `${of(column)} AS ${column.as}`)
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

  const readOf = (list: Column[]) =>
    [
      `SELECT ${[
        ...row(
          ({ name, role }) =>
            role === "period"
              ? periodStart(`t.${ident(name)}`, step!)
              : `t.${ident(name)}`,
          list
        ),
        ...each(({ receipt }, i) => `${zeroOf(receipt)} AS b${i}`),
      ].join(", ")} FROM ${turnovers.from}${turnovers.where}`,
      ...(closing === undefined
        ? []
        : [
            `SELECT ${[
              ...row(
                (column) =>
                  column.role === "dimension"
                    ? `t.${ident(column.name)}`
                    : noMovement(column),
                list
              ),
              ...each(({ balance: name }, i) => `t.${ident(name)} AS b${i}`),
            ].join(", ")} FROM ${closing.from}${closing.where}`,
          ]),
    ].join(" UNION ALL ")
  const groupedBy = (keys: readonly string[]) =>
    keys.length === 0 ? "" : ` GROUP BY ${keys.join(", ")}`
  /** Рядки `from`, згорнуті за всім, крім мір і моменту документа. */
  const foldedFrom = (
    from: string,
    list = columns,
    dimension: (column: Column) => string = own,
    where = ""
  ) => {
    const value = (column: Column) =>
      column.role === "dimension" ? dimension(column) : own(column)
    const folding = list
      .filter(({ role }) => role !== "measure" && role !== "moment")
      .map(value)
    return `SELECT ${[
      ...row(
        (column) =>
          column.role === "measure"
            ? sumOf(own(column), column.of)
            : column.role === "moment"
              ? `pg_catalog.min(${own(column)})`
              : value(column),
        list
      ),
      ...each(({ receipt }, i) => `${sumOf(`t.b${i}`, receipt)} AS b${i}`),
    ].join(", ")} FROM (${from}) t${where}${groupedBy(folding)}`
  }

  /*
   * Поля через посилання: рухи й залишок спершу згорнуто за вимірами, тоді
   * кожен крок раз з'єднано з рядком своєї цілі під RLS читача, відібрано й
   * згорнуто за ключами груп. Нуль, межу рядків, сітку й місце документа далі
   * судять над цими групами, як і без таких полів.
   */
  const joinedRows = () => {
    const leaves = [joined, computed].flatMap((filter) =>
      filter === undefined ? [] : filterAttributes(filter)
    )
    const used = through.filter(({ attribute: { name } }) =>
      [...groupBy.map(({ attribute }) => attribute), ...leaves].includes(name)
    )
    // Виміри груп, з'єднань і відбору над ними; останні друге згортання скидає.
    const source = [
      ...new Set([
        ...dimensionsOf(groupBy.filter((g) => !isThrough(g.attribute))),
        ...used.map(({ dimension }) => dimension),
        ...leaves
          .filter((name) => !isThrough(name))
          .flatMap((name) => columnsOf(attributeOf(name))),
      ]),
    ]
    const list = [...dimensionColumns(source, "d"), ...rest]
    /** З'єднання: спільний початок шляхів — раз, за виміром і колонками кроків. */
    const joins = new Map<string, { alias: string; sql: string }>()
    /** Місце колонки після з'єднання: за іменем, яким її зве запит. */
    const places = new Map(source.map((name, i) => [name, `d${i}`]))
    const values = used.flatMap(({ attribute, dimension, steps }, i) => {
      let from = `t.${places.get(dimension)!}`
      let taken: string[] = []
      const prefix = [dimension]
      const hidden = steps.map(({ table, key, columns }) => {
        const id = JSON.stringify(prefix)
        let join = joins.get(id)
        if (join === undefined) {
          const alias = `r${joins.size}`
          join = {
            alias,
            sql: ` LEFT JOIN ${table} ${alias} ON ${alias}.${ident(key)} = ${from}`,
          }
          joins.set(id, join)
        }
        const { alias } = join
        // Порожнє посилання рядка не має теж, але ховати там нічого.
        const flag = `(${from} IS NOT NULL AND ${alias}.${ident(key)} IS NULL)`
        taken = columns.map((column) => `${alias}.${ident(column)}`)
        from = taken[0]!
        prefix.push(columns[0]!)
        return flag
      })
      columnsOf(attribute).forEach((name, n) => places.set(name, `c${i}_${n}`))
      places.set(hiddenColumn(attribute), `h${i}`)
      return [
        ...taken.map((column, n) => `${column} AS c${i}_${n}`),
        // Посилання схованого рядка порожнє, тож дальші кроки самі сховали б
        // його за «порожньо»: досить одного схованого на шляху.
        `${hidden.length === 1 ? hidden[0]! : `(${hidden.join(" OR ")})`} AS h${i}`,
      ]
    })
    const from =
      `SELECT ${["t.*", ...values].join(", ")} FROM (${foldedFrom(readOf(list), list)}) t` +
      [...joins.values()].map(({ sql }) => sql).join("")
    const conditionOf = (filter: Filter) => {
      const placed = new Map(
        leaves.map((name): [string, FilterColumn] => {
          const column = attributes.get(name)!
          const { pair } = column.attribute!
          return [
            name,
            {
              ...column,
              column: places.get(column.column)!,
              attribute: {
                ...column.attribute!,
                ...(pair === undefined
                  ? {}
                  : {
                      pair: {
                        ...pair,
                        typeColumn: places.get(pair.typeColumn)!,
                      },
                    }),
              },
              ...(column.hidden === undefined
                ? {}
                : { hidden: places.get(column.hidden)! }),
            },
          ]
        })
      )
      const rendered = renderFilter(filter, placed, bind, "where")
      if ("error" in rendered)
        throw new Error("a filter after the join was not judged before it")
      return rendered.sql
    }
    const where = joined === undefined ? "" : ` WHERE ${conditionOf(joined)}`
    const coded = used.flatMap(({ attribute, computed: code }, i) =>
      code?.values === undefined
        ? []
        : [{ attribute, given: code.values, at: `c${i}_0`, value: `g${i}` }]
    )
    // Тут видно все: рухи, посилання, значення з коду й ознаки «не видно».
    // Нова ознака рядка — ще одна колонка поруч із `where`.
    const fold = (rows: string, where: string) =>
      foldedFrom(rows, columns, ({ name }) => `t.${places.get(name)!}`, where)
    if (coded.length === 0) return fold(from, where)
    for (const { attribute, value } of coded)
      places.set(attribute.column, value)
    return fold(
      withComputed(`SELECT * FROM (${from}) t${where}`, coded, bind),
      ` WHERE ${judgedComputed(coded, computed === undefined ? "true" : conditionOf(computed))}`
    )
  }
  const isThrough = (name: string) => attributes.get(name)?.hidden !== undefined
  const folded =
    joined === undefined &&
    computed === undefined &&
    !groupBy.some(({ attribute }) => isThrough(attribute))
      ? foldedFrom(readOf(columns))
      : joinedRows()

  const listed = (of: (column: Column) => string, rest: readonly string[]) =>
    [
      ...columns.map((column) => `${of(column)} AS ${ident(column.name)}`),
      ...rest,
    ].join(", ")
  if (measures.length === 0)
    return {
      from: `(SELECT ${listed(own, [])} FROM (${folded}) t) t`,
      openings: new Map(),
    }

  // Рух — рядок, де хоч одна міра таблиці не нуль. Кожен такий рядок —
  // найдрібніший рядок відповіді, тож межа спиняє оператор ще до рівнів.
  const moved = `(${measures
    .map((name, i) => `t.v${i} <> ${zeroOf(name)}`)
    .join(" OR ")})`
  const limit = () => ` LIMIT ${bind(String(max + 1))}`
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
    // цього документа, стоїть перед ним цілим або після нього цілим. Момент
    // самого документа приходить параметром: серед цих рядків його рухів могло
    // не лишитись, бо їх прибрав інший відбір.
    const [label, id, moment] = [
      `${bind(held.label)}::pg_catalog.text`,
      `${bind(held.id)}::pg_catalog.uuid`,
      `${bind(held.moment)}::pg_catalog.timestamptz`,
    ] as const
    const isHeld = `t.dt = ${label} AND t.di = ${id}`
    source = "x"
    ctes.push(
      `x AS (SELECT t.*, ${isHeld} AS own, ` +
        `pg_catalog.min(t.m) OVER (PARTITION BY t.dt, t.di) AS first FROM f t)`
    )
    const before =
      `(${documentPlace("t.first", "t.dt", "t.di").join(", ")}) < ` +
      `(${documentPlace(moment, label, id).join(", ")})`
    // Документа немає — місця в часі немає теж: віднімається весь відрізок.
    taken = (resource) => `CASE WHEN ${before} THEN 0 ELSE ${net(resource)} END`
  }

  /** Глибина рядка: у групах рядків і, коли вони є, у групах колонок. */
  const reaching = (rows: number | string, cols: number | string) => [
    `${rows} AS reach`,
    ...(colSide.length === 0 ? [] : [`${cols} AS across`]),
  ]
  /*
   * Рядок початку: за всіма вимірами груп, без часу. Його числа потрібні всім
   * рівням, а рядок показу він дає лише групам, що стоять до часу, і лише коли
   * початок не нуль саме в них: під часом доданки +5 і −5 рядка не мають.
   */
  const keys = keysOf(groupBy)
  const timeless = (groups: readonly GroupBy[]) => {
    const at = groups.findIndex(isTimed)
    return at === -1 ? groups : groups.slice(0, at)
  }
  const [outerRows, outerCols] = [timeless(rowSide), timeless(colSide)]
  const outerKeys = keysOf([...outerRows, ...outerCols])
  const hasOuter = outerRows.length + outerCols.length > 0
  const opening = (resource: LevelsResource, i: number) =>
    `pg_catalog.sum(t.b${i} - ${taken(resource)})`
  const openings = each(
    (resource, i) =>
      `${opening(resource, i)}::${castOf(resource.receipt)} AS o${i}`
  )
  const anyOpening = (of: (value: string) => string) =>
    each((resource, i) => `${of(opening(resource, i))} <> ${ZERO}`).join(" OR ")
  const whole = outerKeys.length === keys.length
  const openingReach = ({ length }: readonly GroupBy[]) =>
    !hasOuter || whole
      ? String(length)
      : `CASE WHEN ${anyOpening((value) => `pg_catalog.sum(${value}) OVER (PARTITION BY ${outerKeys.join(", ")})`)} THEN ${length} ELSE 0 END`
  const zeros = each(({ receipt }, i) => `${zeroOf(receipt)} AS o${i}`)
  const movements = (reached: readonly string[], where: string) =>
    `SELECT ${[...row(own), ...zeros, ...reached].join(", ")} FROM ${source} t WHERE ${held === undefined ? "" : "t.own AND "}${where}`
  ctes.push(
    `v AS (${movements(reaching(rowSide.length, colSide.length), moved)}${limit()})`,
    `s AS (SELECT * FROM v${
      balance === undefined
        ? ""
        : ` UNION ALL (SELECT ${[
            ...row((column) =>
              column.role === "dimension" ? own(column) : noMovement(column)
            ),
            ...openings,
            ...reaching(openingReach(outerRows), openingReach(outerCols)),
          ].join(
            ", "
          )} FROM ${source} t${groupedBy(keys)} HAVING ${anyOpening((value) => value)}` +
          // Кожен рядок початку — рядок відповіді, лише коли він і є групою до
          // часу.
          `${hasOuter && whole ? limit() : ""})`
    })`
  )
  /*
   * Рядок, чиї рухи дали нуль, показу не дає, а момент його документа лишається:
   * місце документа в часі — за найранішим з усіх рухів. Стоїть поза `s`: сітка
   * не має вважати його рухом. Коли рухів більше за межу, звіт уже відмовлено,
   * тож решту згорнутого не читаємо.
   */
  const shownRows = ["SELECT * FROM s"]
  if (document !== undefined)
    shownRows.push(
      movements(
        reaching(0, 0),
        `t.m IS NOT NULL AND NOT ${moved} AND ` +
          `(SELECT pg_catalog.count(*) FROM v) <= ${bind(String(max))}::pg_catalog.int8`
      )
    )

  const names = new Set(columns.map(({ name }) => name))
  const reach = freeName("reach", names)
  const across = colSide.length === 0 ? undefined : freeName("across", names)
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
      ...(across === undefined ? [] : [`t.across AS ${ident(across)}`]),
    ])} FROM (${shownRows.join(" UNION ALL ")}) t) t`,
    openings: openingNames,
    reach,
    ...(across === undefined ? {} : { across }),
  })
  if (balance === undefined || held !== undefined) return result()

  /*
   * Період без рухів показує залишок, що тягнеться з попереднього. Рядок
   * дописується лише там, де залишок не нуль, тож кожен дописаний рядок — рядок
   * відповіді, і межа рядків спиняє розгортання раніше, ніж воно стане дорогим.
   *
   * Кожен бік ріжеться до документа окремо: «документ × місяць» має місяці без
   * рухів у підсумковому рядку. У колонках період без рухів лишається завжди, у
   * рядках — лише над нечасовою групою. Глибший рядок періоду показує рух хоч в
   * одній колонці, а залишок такий рядок має в кожній: сітки `h` дописують його
   * пари, рядка не додаючи.
   */
  const rowsAt = beforeDocument(rowSide, recorder)
  const colsAt = beforeDocument(colSide, recorder)
  const steady = rowsAt.slice(0, steadyLength(rowSide, recorder))
  // Глибше за `steady` стоять самі періоди, тож ключі в обох сіток одні.
  const gridKeys = keysOf([...steady, ...colsAt])
  const rowKeys = keysOf(steady)
  const gridStep = finestPeriodStep([...steady, ...colsAt])
  const isRanked =
    rowsAt.length > steady.length && colsAt.length > 0 && rowKeys.length > 0

  const partition =
    gridKeys.length === 0 ? "" : `PARTITION BY ${gridKeys.join(", ")} `
  const { dates } = balance
  const nonZero = each((_, i) => `t.n${i} <> ${ZERO}`).join(" OR ")
  /** Залишок за ключами сітки від одного періоду з рухами до наступного. */
  const runs = (name: string, by: ReportPeriodStep) => {
    const cut = periodStart("t.p", by)
    ctes.push(
      `${name} AS (SELECT ${[
        ...gridKeys,
        "t.p",
        "pg_catalog.lead(t.p) OVER w AS next",
        // Останній період, спільний сусіднім ланцюгам, — з усіх рухів, також
        // тих, що звелися до нуля: нуль у кожного ланцюга свій.
        colSide.length === 0 && balance.sharesPeriods !== true
          ? "pg_catalog.max(t.p) OVER () AS last"
          : `(SELECT ${periodStart("pg_catalog.max(t.p)", by)} FROM f t) AS last`,
        ...each((_, i) => `pg_catalog.sum(t.n${i}) OVER w AS n${i}`),
        // Номер замість ключів: порожній ключ рівний порожньому, а за
        // `IS NOT DISTINCT FROM` база хешем не з'єднує.
        ...(isRanked
          ? [
              `pg_catalog.dense_rank() OVER (ORDER BY ${rowKeys.join(", ")}) AS r`,
            ]
          : []),
      ].join(", ")} FROM (SELECT ${[
        ...gridKeys,
        `${cut} AS p`,
        ...each(
          (resource, i) => `pg_catalog.sum(t.o${i} + ${net(resource)}) AS n${i}`
        ),
      ].join(", ")} FROM s t GROUP BY ${[...gridKeys, cut].join(", ")}) t ` +
        `WINDOW w AS (${partition}ORDER BY t.p NULLS FIRST ROWS UNBOUNDED PRECEDING))`
    )
  }
  /** Періоди без рухів між двома періодами з рухами: перший і останній. */
  const gapOf = (by: ReportPeriodStep): [string, string] => {
    const bound = (date: string | null) =>
      startMoment(`${bind(date)}::pg_catalog.date`, by)
    const next = `t.p::pg_catalog.timestamp + ${intervalOf(by)}`
    const last = `t.next::pg_catalog.timestamp - ${intervalOf(by)}`
    const end = dates.to === null ? "t.last" : bound(dates.to)
    return [
      `coalesce(${next}, ${bound(dates.from)})`,
      `coalesce(${last}, ${end})`,
    ]
  }
  /** Рядки сітки `name` за періодами `gap` і їхня глибина. */
  const unfold = (
    name: string,
    by: ReportPeriodStep,
    source: string,
    [first, last]: [string, string],
    reached: readonly string[],
    where = nonZero
  ) => {
    // Ряд — у переліку `SELECT`, а не у `FROM`: там база склала б його цілим
    // до того, як межа його спинить.
    ctes.push(
      `${name} AS (SELECT ${[
        ...gridKeys,
        `pg_catalog.generate_series(${first}, ` +
          `${last}, ${intervalOf(by)})::pg_catalog.date AS p`,
      ].join(", ")} FROM ${source} WHERE ${where}${limit()})`
    )
    shownRows.push(
      `SELECT ${[
        ...row((column) =>
          column.role === "period" || gridKeys.includes(own(column))
            ? own(column)
            : noMovement(column)
        ),
        ...zeros,
        ...reached,
      ].join(", ")} FROM ${name} t`
    )
  }
  // Крок → згорнутий за ним залишок: сітки одного кроку мають його спільним.
  const folds = new Map<ReportPeriodStep, string>()
  const foldedBy = (by: ReportPeriodStep): string => {
    let name = folds.get(by)
    if (name === undefined) {
      name = by === gridStep ? "e" : `e${folds.size}`
      folds.set(by, name)
      runs(name, by)
    }
    return name
  }
  if (gridStep !== undefined)
    unfold(
      "g",
      gridStep,
      `${foldedBy(gridStep)} t`,
      gapOf(gridStep),
      reaching(steady.length, colsAt.length)
    )
  if (colsAt.length === 0) return result()
  // Кожна глибина рядків має власну сітку зі своїм кроком: рік показано й у
  // місяцях, де його кварталу немає, а дрібніший крок лічив би пару року в
  // межу кілька разів.
  for (let depth = steady.length + 1; depth <= rowsAt.length; depth++) {
    const own = rowsAt.slice(0, depth)
    const rowStep = finestPeriodStep(own)!
    const fillStep = finestPeriodStep([...own, ...colsAt])!
    const balances = foldedBy(fillStep)
    const shown = `d${depth}`
    ctes.push(
      `${shown} AS (SELECT DISTINCT ${[
        ...(isRanked ? ["t.r"] : []),
        `${startMoment("t.p", rowStep)} AS p`,
      ].join(", ")} FROM ${balances} t WHERE t.p IS NOT NULL)`
    )
    const [first, last] = gapOf(fillStep)
    unfold(
      `h${depth}`,
      fillStep,
      `${balances} t ${isRanked ? `JOIN ${shown} d ON d.r = t.r` : `CROSS JOIN ${shown} d`}`,
      [
        `greatest(${first}, d.p)`,
        `least(${last}, d.p + ${intervalOf(rowStep)} - ${intervalOf(fillStep)})`,
      ],
      reaching(depth, colsAt.length),
      // Проміжок без жодного періоду відпадає ще до з'єднання з показаними:
      // ряд відкинув би його аж на кожній парі, а в щільних даних такі всі.
      `(${nonZero}) AND ${first} <= ${last}`
    )
  }
  return result()
}
