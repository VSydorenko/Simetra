import { isDate } from "../schemas/value-type"
import type { CatalogEntryAttribute } from "./catalog"
import {
  reportFieldBases,
  type ReportColumns,
  type ReportFieldPaths,
} from "./catalog-report"
import { encodeFilterValue } from "./filter-evaluator"
import {
  periodDates,
  periodStepDates,
  type PeriodDates,
} from "./period-selection"
import type { Filter, FilterCondition } from "./read"
import {
  filterFields,
  reportFilterSides,
  reportFiltersOverLimits,
  reportPlace,
  reportSettingsSchema,
  reportStandardFieldOf,
  reportTimeNode,
  type ReportApplied,
  type ReportKeyPart,
  type ReportNode,
  type ReportPeriodStep,
  type ReportSettings,
} from "./report"

/*
 * Дії з клітинкою звіту. Розшифровка: той самий звіт, звужений до ланцюга клітинки й
 * згрупований за іншим полем. Одна функція для екрана й доказу «підсумок
 * розшифровки дорівнює клітинці»: друга копія правила розійшлася б із числом.
 */

const REFUSALS = {
  "report.drill-field":
    "A field of the cell or of the new group is not a field of this report. Fields are those of the report, `period`, and `recorder` where it is available. Take the columns of the catalog that has the `readHash` of the result.",
  "report.drill-value":
    "A value of the cell cannot become a filter. A key value has the type of the column of its field, and a period is never empty. Pass the `key` of a row and the `path` of a column of the result as they came.",
  "report.drill-no-access":
    "A group of the cell takes its value from a row the reader may not see. Such rows are one group without an id, and no filter names them. Drill down from a cell without this group, or give the reader the right to read the object behind the field.",
  "report.drill-period":
    "The periods of the cell have no common day inside the period of the report. The key of a cell lies within it. Pass the key and the applied settings of one result.",
  "report.drill-limits":
    "The filters of the report with those of the cell exceed the limits of a filter tree. The cell adds a condition for each group of its key. Remove a filter of the report, or drill down from a cell with fewer groups.",
  "report.drill-group":
    "The new group does not make valid settings. Only a group by `period` has a `step`, and it is required there. Fix `step` of the group.",
} as const

/** Why a cell cannot be drilled down; `message` is for a developer. */
export interface ReportDrillRefusal {
  code: keyof typeof REFUSALS
  message: string
  /** The field at fault, by `id`. */
  field?: string
}

/** A cell of a report and what its key is read with. */
export interface ReportCellPlace {
  /**
   * `applied` of the result the cell stands in; its `settings` may be those the
   * report was formed with, with what no request carries.
   */
  applied: Omit<ReportApplied, "settings"> & { settings: ReportSettings }
  /** `timezone` of the catalog. */
  timezone: string
  /**
   * `reportFields` of the catalog; without `recorder` where
   * `reportRecorderAvailable` says no, or the request refuses it.
   */
  columns: ReportColumns & ReportFieldPaths
  /**
   * `reportKeyParts` of the row and of the column of the cell, together.
   */
  key: readonly ReportKeyPart[]
  /**
   * Those filters of `applied` that the person sees and changes, each by one
   * field: the condition of the cell stands instead of the one by its field, for
   * two conditions by one field would show one and hold the other. The rest of
   * the filters stay in force.
   */
  shown?: NonNullable<ReportSettings["filters"]>
}

/** What to break the numbers down by; `step` only of `period`. */
export interface ReportDrillGroup {
  field: string
  step?: ReportPeriodStep
}

/** What a cell of a report is drilled down with. */
export interface ReportDrill extends ReportCellPlace {
  group: ReportDrillGroup
  /** The place of the part of the cell in `parts`: each has its own measures. */
  part: number
  /** `node` of the row and of the column: the filters of their fields go along. */
  row?: readonly number[]
  col?: readonly number[]
  /** The measures of the report: a filter by them does not go along. */
  measures: readonly { id: string }[]
}

/** New settings, or why there are none. */
export type ReportDrillResult =
  { settings: ReportSettings } | { refused: ReportDrillRefusal }

const refuse = (
  code: ReportDrillRefusal["code"],
  field?: string
): { refused: ReportDrillRefusal } => ({
  refused: {
    code,
    message: `${REFUSALS[code]} [${code}]`,
    ...(field === undefined ? {} : { field }),
  },
})

/** «The field has the value of the key»; `undefined` — no condition says it. */
export function reportKeyCondition(
  { field, value }: ReportKeyPart,
  column: CatalogEntryAttribute
): FilterCondition | undefined {
  if (value.type === "empty") return { attribute: field, op: "isNull" }
  // Рядка зі значенням читач не бачить: `isNull` дав би іншу групу.
  if (value.type === "noAccess") return undefined
  const operands = (): unknown[] => {
    if (value.type !== "value") {
      if (column.pair === undefined) return [value.id]
      return value.ref === null
        ? []
        : [{ type: `${value.ref.kind}.${value.ref.name}`, id: value.id }]
    }
    // Ціле ключ несе текстом, а відбір за ним бере лише число; яку форму
    // приймає колонка, каже її кодек, а не ще одна таблиця типів. Порожній
    // текст — не 0.
    return /^-?\d+$/.test(String(value.value))
      ? [value.value, Number(value.value)]
      : [value.value]
  }
  for (const operand of operands()) {
    const encoded = encodeFilterValue(column, operand, "value", "structural")
    if (!("error" in encoded)) {
      return { attribute: field, op: "eq", value: operand }
    }
  }
  return undefined
}

/** Спільні дні двох періодів; `null` — відкрита межа. */
const common = (a: PeriodDates, b: PeriodDates): PeriodDates => ({
  from:
    a.from === null || (b.from !== null && b.from > a.from) ? b.from : a.from,
  to: a.to === null || (b.to !== null && b.to < a.to) ? b.to : a.to,
})

/** Чи людина вже поставила цю умову: другою вона нічого не звузить. */
const holds = (filters: ReportSettings["filters"], where: Filter): boolean => {
  const text = JSON.stringify(where)
  const has = (node: Filter): boolean =>
    JSON.stringify(node) === text || ("and" in node && node.and.some(has))
  return (filters ?? []).some((filter) => has(filter.where as Filter))
}

/**
 * The key without the values that others of their own row already say: "Bolt M8,
 * pcs" is the group of the product. A condition by the unit would narrow nothing
 * more, and one the reader may not see would take the drill down away for nothing.
 */
export const reportIndependentKey = (
  columns: ReportFieldPaths,
  key: readonly ReportKeyPart[]
): ReportKeyPart[] =>
  key.filter(({ field, beside = [] }) => {
    // Лише серед названих: за самою одиницею ключ її умову тримає.
    const named = beside.filter((one) => key.some((part) => part.field === one))
    return reportFieldBases(columns, field, named).length === 0
  })

/**
 * The settings of a report narrowed to one cell: its filters and those of the
 * cell, and the period of the cell in dates. Groups, measures and order stay.
 * A part of the key narrows to that part alone; of the fields of one row only the
 * independent ones do ({@link reportIndependentKey}). A cell that cannot be written as
 * settings is refused with a value, never widened.
 */
export function reportCellSettings({
  applied,
  timezone,
  columns,
  key,
  shown = [],
}: ReportCellPlace): ReportDrillResult {
  const { settings } = applied
  let filters = settings.filters ?? []
  const own: { where: Filter }[] = []
  // Назву періоду розкриває момент результату, а не «зараз»: завтра «сьогодні»
  // було б уже іншим днем, а число на екрані — вчорашнє.
  let dates = periodDates(settings.period, timezone, applied.formedAt)
  for (const part of reportIndependentKey(columns, key)) {
    const { field, step, value } = part
    const column = columns.get(field)
    if (column === undefined) return refuse("report.drill-field", field)
    if (value.type === "noAccess")
      return refuse("report.drill-no-access", field)
    if (reportStandardFieldOf(field) !== "period") {
      const where = reportKeyCondition(part, column)
      if (where === undefined) return refuse("report.drill-value", field)
      if (holds(filters, where)) continue
      // Рядок звіту вже пройшов попередню умову, тож число те саме.
      const seen = shown
        .filter((one) =>
          filterFields(one.where as Filter).every((f) => f === field)
        )
        .map((one) => JSON.stringify(one))
      filters = filters.filter((one) => !seen.includes(JSON.stringify(one)))
      own.push({ where })
      continue
    }
    if (
      step === undefined ||
      value.type !== "value" ||
      typeof value.value !== "string" ||
      !isDate(value.value)
    ) {
      return refuse("report.drill-value", field)
    }
    dates = common(dates, periodStepDates(value.value, step))
    if (dates.from !== null && dates.to !== null && dates.from > dates.to) {
      return refuse("report.drill-period", field)
    }
  }
  const joined = [...filters, ...own]
  const narrowed = {
    ...settings,
    period: dates,
    ...(joined.length === 0 ? {} : { filters: joined }),
  }
  return reportFiltersOverLimits(narrowed).length === 0
    ? { settings: narrowed }
    : refuse("report.drill-limits")
}

/** Налаштування, дерево яких уже має нову групу. */
function judged(
  settings: ReportSettings,
  { field }: ReportDrillGroup
): ReportDrillResult {
  const result = reportSettingsSchema.safeParse(settings)
  return result.success
    ? { settings: result.data }
    : refuse("report.drill-group", field)
}

/**
 * The settings that break one cell of a report down by another field: those of
 * {@link reportCellSettings} with this field as the only group. The filters are
 * those of the place of the cell, of its fields too, and all of them stand in the
 * new report itself; the measures, the order and the rules of look are of the part.
 * A filter by measures chose the rows of the report and said nothing of the
 * movements under them, so the new report does not have it. The total of the formed
 * report is the cell.
 */
export function reportDrillSettings({
  group,
  part,
  row,
  col,
  measures,
  ...place
}: ReportDrill): ReportDrillResult {
  if (!place.columns.has(group.field))
    return refuse("report.drill-field", group.field)
  const { settings } = place.applied
  const { variant, period } = settings
  const isMeasure = (id: string) => measures.some((one) => one.id === id)
  // Порядок — частини: порядок поля стосувався рядків, яких тут немає.
  const acting = reportPlace(settings, part)
  const { format } = settings.parts[part]!
  // За переліком показників, а не за колонками: поле, якого в колонках немає,
  // мовчки зникло б, і числа стали б ширші за клітинку.
  const { fields } = reportFilterSides(
    reportPlace(settings, part, row, col).filters,
    isMeasure
  )
  const cell = reportCellSettings({
    ...place,
    applied: {
      ...place.applied,
      settings: {
        ...{ variant, period, measures: acting.measures },
        parts: [
          {
            rows: [reportTimeNode(group, acting.order, isMeasure)],
            ...(format === undefined ? {} : { format }),
          },
        ],
        ...(fields.length === 0 ? {} : { filters: fields }),
        ...(acting.order.length === 0 ? {} : { order: acting.order }),
      },
    },
  })
  return "refused" in cell ? cell : judged(cell.settings, group)
}

/** A place of the rows of a report. */
export interface ReportRowPlace {
  /** The place of the part in `settings.parts`. */
  part: number
  /** `node` of the row; `[]` — of the total. */
  node: readonly number[]
}

/**
 * The settings of the same report with one more field inside the field of a row,
 * after those it already has; from the row of the total — beside the first ones.
 * What the report, its parts and its fields have of their own stays.
 * `measures` — of the report.
 */
export function reportGroupSettings(
  settings: ReportSettings,
  group: ReportDrillGroup,
  { part: at, node }: ReportRowPlace,
  measures: readonly { id: string }[]
): ReportDrillResult {
  const added = reportTimeNode(group, reportPlace(settings, at).order, (id) =>
    measures.some((one) => one.id === id)
  )
  const under = (
    nodes: readonly ReportNode[],
    [index, ...rest]: readonly number[]
  ): ReportNode[] =>
    index === undefined
      ? [...nodes, added]
      : nodes.map((one, i) =>
          i === index ? { ...one, rows: under(one.rows ?? [], rest) } : one
        )
  return judged(
    {
      ...settings,
      parts: settings.parts.map((part, i) =>
        i === at ? { ...part, rows: under(part.rows, node) } : part
      ),
    },
    group
  )
}
