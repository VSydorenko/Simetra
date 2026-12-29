import {
  PAIR_LABEL_COLLATION,
  REPORT_PERIOD_STEPS,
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
  /**
   * Column of the flag of each group with a `where` of its own: whether the row
   * passed it and those above it on its side. A key of the group: a row that did
   * not pass has no key of it and of the groups inside, and only a group whose
   * flags are all true is shown.
   */
  passed: ReadonlyMap<GroupBy, string>
}

/** `FROM` і `WHERE` одного читання, з аліасом `t`. */
interface Selection {
  from: string
  where: string
  filterColumns: ReadonlyMap<string, FilterColumn>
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

/** Крок періоду як SQL: у рядках за відбором поля він у кожного свій. */
interface Step {
  unit: string
  interval: string
}

// Через `timestamp`: `date_trunc` над самою датою бере `timestamptz`, і день
// залежав би від поясу сесії.
const startMoment = (date: string, unit: string) =>
  `pg_catalog.date_trunc(${unit}, ${date}::pg_catalog.timestamp)`
const startDate = (date: string, unit: string) =>
  `${startMoment(date, unit)}::pg_catalog.date`

/** The first day of the step that `date` lies in. */
export const periodStart = (date: string, step: ReportPeriodStep): string =>
  startDate(date, literal(step))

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
  | { role: "dimension" | "period" | "document" | "moment" | "passed" }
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
 *
 * A group with a `where` of its own narrows itself and the groups inside it alone:
 * a row that does not pass stays for the levels above. Its keys from that group on
 * are emptied and its period is cut to the step above before the fold, so it is one
 * row of the answer there and the bound counts no row nobody sees.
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

  /** Відбір поля разом з усіма над ним на його боці й колонка його ознаки. */
  const passing = new Map<GroupBy, { as: string; where: Filter }>()
  /** Найближча ознака групи: своя або та, що над нею. */
  const guards = new Map<GroupBy, string>()
  for (const side of [rowSide, colSide]) {
    const above: Filter[] = []
    let guard: string | undefined
    for (const group of side) {
      if (group.where !== undefined) {
        above.push(group.where)
        const as = `q${passing.size}`
        guard = `t.${as}`
        passing.set(group, {
          as,
          where: above.length === 1 ? above[0]! : { and: [...above] },
        })
      }
      if (guard !== undefined) guards.set(group, guard)
    }
  }
  /** Нечасові ключі груп і ознаки: ознака часової групи — теж ключ. */
  const keysOf = (groups: readonly GroupBy[]) => [
    ...dimensionsOf(groups).map((name) => `t.k${dimensions.indexOf(name)}`),
    ...groups.flatMap((group) => {
      const own = passing.get(group)
      return own === undefined ? [] : [`t.${own.as}`]
    }),
  ]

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
  const unjudged = [...dimensionColumns(dimensions, "k"), ...rest]
  const physical = new Set(unjudged.map(({ name }) => name))
  const flags = [...passing.values()].map(({ as }, i): Column => ({
    name: freeName(`passed_${i}`, physical),
    ...{ as, role: "passed" },
  }))
  const columns = [...unjudged, ...flags]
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

  /** Ознаки рядка; `IS TRUE`: порожнє й сховане не третя група, а «ні». */
  const flagsOver = (of: ReadonlyMap<string, FilterColumn>) =>
    [...passing.values()].map(({ as, where }) => {
      const rendered = renderFilter(where, of, bind, "where")
      if ("error" in rendered)
        throw new Error("a filter of a group was not judged before it")
      return `(${rendered.sql}) IS TRUE AS ${as}`
    })
  /** Значення ключа, який мають групи з такими ознаками, у решті рядків порожнє. */
  const guarded = (value: string, by: readonly (string | undefined)[]) =>
    by.includes(undefined)
      ? value
      : `CASE WHEN ${by.join(" OR ")} THEN ${value} END`
  /** Те, що дає найдрібніший крок періоду, який рядок ще має; інакше `NULL`. */
  const byStep = (
    groups: readonly GroupBy[],
    of: (step: ReportPeriodStep) => string
  ): string => {
    const cases: string[] = []
    const written = () => cases.join(" ")
    for (const one of REPORT_PERIOD_STEPS)
      for (const group of groups) {
        if (group.step !== one) continue
        const guard = guards.get(group)
        if (guard !== undefined) cases.push(`WHEN ${guard} THEN ${of(one)}`)
        else
          return cases.length === 0
            ? of(one)
            : `CASE ${written()} ELSE ${of(one)} END`
      }
    return `CASE ${written()} END`
  }
  /** Ключ рядка, який не пройшов відбору поля: від цього поля вглиб його немає. */
  const cut = (column: Column, value: string): string => {
    if (passing.size === 0) return value
    switch (column.role) {
      case "dimension":
        return guarded(
          value,
          groupBy
            .filter(
              (group) =>
                !isTimed(group) &&
                keyColumnsOf(group.attribute).includes(column.name)
            )
            .map((group) => guards.get(group))
        )
      case "period":
        return byStep(groupBy, (one) =>
          one === step ? value : periodStart(value, one)
        )
      case "document":
      case "moment":
        // За документом, який тримає залишок частини, ділять час усі рядки.
        return held !== undefined
          ? value
          : guarded(
              value,
              groupBy
                .filter(({ attribute }) => attribute === recorder?.attribute)
                .map((group) => guards.get(group))
            )
      default:
        return value
    }
  }

  const readOf = (list: Column[], isLast = false) =>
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
        ...(isLast ? flagsOver(turnovers.filterColumns) : []),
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
              ...(isLast ? flagsOver(closing.filterColumns) : []),
            ].join(", ")} FROM ${closing.from}${closing.where}`,
          ]),
    ].join(" UNION ALL ")
  const groupedBy = (keys: readonly string[]) =>
    keys.length === 0 ? "" : ` GROUP BY ${keys.join(", ")}`
  /**
   * Рядки `from`, згорнуті за всім, крім мір і моменту документа. Ключі ріже лише
   * останнє згортання, за `columns`: перед ним рядок ще має все, що судять ознаки.
   */
  const foldedFrom = (
    from: string,
    list = columns,
    dimension: (column: Column) => string = own,
    where = ""
  ) => {
    const isLast = list === columns
    const value = (column: Column) => {
      const whole =
        column.role === "dimension" ? dimension(column) : own(column)
      return isLast ? cut(column, whole) : whole
    }
    const folding = list
      .filter(({ role }) => role !== "measure" && role !== "moment")
      .map(value)
    return `SELECT ${[
      ...row(
        (column) =>
          column.role === "measure"
            ? sumOf(own(column), column.of)
            : column.role === "moment"
              ? `pg_catalog.min(${value(column)})`
              : value(column),
        list
      ),
      ...each(({ receipt }, i) => `${sumOf(`t.b${i}`, receipt)} AS b${i}`),
      // Кінець відкритого періоду — з усіх рухів, а період тут уже обрізано.
      ...(isLast && passing.size > 0 && period !== undefined
        ? ["pg_catalog.max(t.p) AS e"]
        : []),
    ].join(", ")} FROM (${from}) t${where}${groupedBy(folding)}`
  }

  /*
   * Поля через посилання: рухи й залишок спершу згорнуто за вимірами, тоді
   * кожен крок раз з'єднано з рядком своєї цілі під RLS читача, відібрано й
   * згорнуто за ключами груп. Нуль, межу рядків, сітку й місце документа далі
   * судять над цими групами, як і без таких полів.
   */
  const joinedRows = () => {
    const leaves = [
      joined,
      computed,
      ...[...passing.values()].map(({ where }) => where),
    ].flatMap((filter) =>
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
    const placedColumns = () =>
      new Map(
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
    const conditionOf = (filter: Filter) => {
      const rendered = renderFilter(filter, placedColumns(), bind, "where")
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
    // Тут видно все: рухи, посилання, значення з коду й ознаки «не видно», тож
    // тут судять і відбори полів. Їхні ознаки — колонки рядків перед згортанням:
    // за ними воно ріже кожен ключ.
    const fold = (rows: string, where: string) => {
      const isJudged = passing.size > 0
      return foldedFrom(
        isJudged
          ? `SELECT ${["t.*", ...flagsOver(placedColumns())].join(", ")} FROM (${rows}) t${where}`
          : rows,
        columns,
        ({ name }) => `t.${places.get(name)!}`,
        isJudged ? "" : where
      )
    }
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
    !groupBy.some(({ attribute, where }) =>
      [attribute, ...(where === undefined ? [] : filterAttributes(where))].some(
        isThrough
      )
    )
      ? foldedFrom(readOf(unjudged, true))
      : joinedRows()

  const listed = (of: (column: Column) => string, rest: readonly string[]) =>
    [
      ...columns.map((column) => `${of(column)} AS ${ident(column.name)}`),
      ...rest,
    ].join(", ")
  const passed = new Map(
    [...passing.keys()].map((group, i) => [group, flags[i]!.name])
  )
  if (measures.length === 0)
    return {
      from: `(SELECT ${listed(own, [])} FROM (${folded}) t) t`,
      openings: new Map(),
      passed,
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
      passed,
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
              column.role === "dimension" || column.role === "passed"
                ? own(column)
                : noMovement(column)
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
    passed,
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
   *
   * Рядки, що не пройшли відбору поля, мають свою сітку — кроком, який їм
   * лишився над цим полем; без такого кроку її немає зовсім.
   */
  const rowsAt = beforeDocument(rowSide, recorder)
  const colsAt = beforeDocument(colSide, recorder)
  const steady = rowsAt.slice(0, steadyLength(rowSide, recorder))
  const gridGroups = [...steady, ...colsAt]
  const gridKeys = keysOf(gridGroups)
  const rowKeys = keysOf(steady)
  const isRanked =
    rowsAt.length > steady.length && colsAt.length > 0 && rowKeys.length > 0

  const { dates } = balance
  const nonZero = each((_, i) => `t.n${i} <> ${ZERO}`).join(" OR ")
  /** Крок сітки груп: в обрізаних рядках — той, що їм лишився. */
  const stepOf = (groups: readonly GroupBy[]): Step => ({
    unit: byStep(groups, literal),
    interval: byStep(groups, intervalOf),
  })
  /** Залишок за ключами сітки від одного періоду з рухами до наступного. */
  const runs = (name: string, keys: readonly string[], { unit }: Step) => {
    const start = startDate("t.p", unit)
    const partition =
      keys.length === 0 ? "" : `PARTITION BY ${keys.join(", ")} `
    ctes.push(
      `${name} AS (SELECT ${[
        ...keys,
        "t.p",
        "pg_catalog.lead(t.p) OVER w AS next",
        // Останній період, спільний сусіднім ланцюгам, — з усіх рухів, також
        // тих, що звелися до нуля: нуль у кожного ланцюга свій. За відбору поля
        // кінець теж один: рядки над полем і під ним мають ті самі місяці.
        passing.size > 0
          ? `${startDate("(SELECT pg_catalog.max(t.e) FROM f t)", unit)} AS last`
          : colSide.length === 0 && balance.sharesPeriods !== true
            ? "pg_catalog.max(t.p) OVER () AS last"
            : `(SELECT ${startDate("pg_catalog.max(t.p)", unit)} FROM f t) AS last`,
        ...each((_, i) => `pg_catalog.sum(t.n${i}) OVER w AS n${i}`),
        // Номер замість ключів: порожній ключ рівний порожньому, а за
        // `IS NOT DISTINCT FROM` база хешем не з'єднує.
        ...(isRanked
          ? [
              `pg_catalog.dense_rank() OVER (ORDER BY ${rowKeys.join(", ")}) AS r`,
            ]
          : []),
      ].join(", ")} FROM (SELECT ${[
        ...keys,
        `${start} AS p`,
        ...each(
          (resource, i) => `pg_catalog.sum(t.o${i} + ${net(resource)}) AS n${i}`
        ),
      ].join(", ")} FROM s t GROUP BY ${[...keys, start].join(", ")}) t ` +
        `WINDOW w AS (${partition}ORDER BY t.p NULLS FIRST ROWS UNBOUNDED PRECEDING))`
    )
  }
  /** Періоди без рухів між двома періодами з рухами: перший і останній. */
  const gapOf = ({ unit, interval }: Step): [string, string] => {
    const bound = (date: string | null) =>
      startMoment(`${bind(date)}::pg_catalog.date`, unit)
    const next = `t.p::pg_catalog.timestamp + ${interval}`
    const last = `t.next::pg_catalog.timestamp - ${interval}`
    const end = dates.to === null ? "t.last" : bound(dates.to)
    return [
      `coalesce(${next}, ${bound(dates.from)})`,
      `coalesce(${last}, ${end})`,
    ]
  }
  /** Рядки сітки `name` за періодами `gap` і їхня глибина. */
  const unfold = (
    name: string,
    keys: readonly string[],
    { interval }: Step,
    source: string,
    [first, last]: [string, string],
    reached: readonly string[],
    where = nonZero
  ) => {
    // Ряд — у переліку `SELECT`, а не у `FROM`: там база склала б його цілим
    // до того, як межа його спинить.
    ctes.push(
      `${name} AS (SELECT ${[
        ...keys,
        `pg_catalog.generate_series(${first}, ` +
          `${last}, ${interval})::pg_catalog.date AS p`,
      ].join(", ")} FROM ${source} WHERE ${where}${limit()})`
    )
    shownRows.push(
      `SELECT ${[
        ...row((column) =>
          column.role === "period" || keys.includes(own(column))
            ? own(column)
            : noMovement(column)
        ),
        ...zeros,
        ...reached,
      ].join(", ")} FROM ${name} t`
    )
  }
  const gridStep =
    finestPeriodStep(gridGroups) === undefined ? undefined : stepOf(gridGroups)
  // Крок і ключі → згорнутий за ними залишок: такі самі сітки мають його спільним.
  const folds = new Map<string, string>()
  const foldId = (keys: readonly string[], { unit }: Step) =>
    [unit, ...keys].join()
  const foldedBy = (keys: readonly string[], by: Step): string => {
    const id = foldId(keys, by)
    let name = folds.get(id)
    if (name === undefined) {
      name =
        gridStep !== undefined && id === foldId(gridKeys, gridStep)
          ? "e"
          : `e${folds.size}`
      folds.set(id, name)
      runs(name, keys, by)
    }
    return name
  }
  if (gridStep !== undefined)
    unfold(
      "g",
      gridKeys,
      gridStep,
      `${foldedBy(gridKeys, gridStep)} t`,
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
    const fillStep = stepOf([...own, ...colsAt])
    // Глибше за `steady` стоять самі періоди, тож додаються лише їхні ознаки.
    const keys = keysOf([...own, ...colsAt])
    const balances = foldedBy(keys, fillStep)
    // Рядки цієї глибини мають лише ті, хто пройшов відбори полів до неї.
    const guard = guards.get(own.at(-1)!)
    const passes = guard === undefined ? "" : ` AND ${guard}`
    const shown = `d${depth}`
    ctes.push(
      `${shown} AS (SELECT DISTINCT ${[
        ...(isRanked ? ["t.r"] : []),
        `${startMoment("t.p", literal(rowStep))} AS p`,
      ].join(", ")} FROM ${balances} t WHERE t.p IS NOT NULL${passes})`
    )
    const [first, last] = gapOf(fillStep)
    unfold(
      `h${depth}`,
      keys,
      fillStep,
      `${balances} t ${isRanked ? `JOIN ${shown} d ON d.r = t.r` : `CROSS JOIN ${shown} d`}`,
      [
        `greatest(${first}, d.p)`,
        `least(${last}, d.p + ${intervalOf(rowStep)} - ${fillStep.interval})`,
      ],
      reaching(depth, colsAt.length),
      // Проміжок без жодного періоду відпадає ще до з'єднання з показаними:
      // ряд відкинув би його аж на кожній парі, а в щільних даних такі всі.
      `(${nonZero})${passes} AND ${first} <= ${last}`
    )
  }
  return result()
}
