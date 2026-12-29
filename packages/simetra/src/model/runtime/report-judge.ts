import { standardElementId } from "../schemas/element-id"
import {
  formulaMeasures,
  type CatalogEntryReport,
  type ReportColumns,
} from "./catalog-report"
import { CommandFailure } from "./errors"
import { compileFilter, filterCollator } from "./filter-evaluator"
import { conditionLeaves } from "../kinds/presentation"
import type { Filter, FilterCondition } from "./read"
import { reportCellAttribute } from "./report-cell"
import {
  refusedReportSettings,
  reportActingMeasures,
  reportPlace,
  reportStandardFieldOf,
  reportStandardPlaces,
  reportTreeFields,
  reportWritten,
  withinAggregateLimit,
  type ReportMeasureFacts,
  type ReportRequestSettings,
} from "./report"
import { isDate } from "../schemas/value-type"

/*
 * Чого схема налаштувань не бачить: чи `id` оголошені, чи поле має джерело, лист
 * відбору за типом поля й межа різних агрегатів. Один
 * порядок суду: сервер відмовляє першою відмовою, а вікно налаштувань показує
 * всі, кожну біля свого рядка.
 */

/** Why settings of a valid form cannot be formed; `path` — from their root. */
export interface ReportSettingsRefusal {
  readonly path: readonly PropertyKey[]
  /** Only where the code of the refusal says less than there is to say. */
  readonly reason?: string | undefined
}

export interface ReportJudgeOptions {
  /** `reportFields` of the catalog, `recorder` among them. */
  readonly columns: ReportColumns
  /** Whether every document of the register is in the catalog. */
  readonly recorderAvailable: boolean
  readonly sortLanguage: string
}

/** What the measures of a report are computed from. */
export function reportMeasureFacts({
  fields,
  measures,
}: Pick<CatalogEntryReport, "fields" | "measures">): ReportMeasureFacts {
  const byId = new Map(measures.map((one) => [one.id, one]))
  return {
    isMeasure: (id) => byId.has(id),
    componentsOf: (id) => {
      const measure = byId.get(id)
      return measure !== undefined && "formula" in measure
        ? formulaMeasures(measure.formula)
        : []
    },
    valueOf: (id) => {
      const measure = byId.get(id)
      return measure === undefined || "formula" in measure
        ? undefined
        : measure.value
    },
    isComputed: reportIsComputed({ fields }),
  }
}

/** Whether a reference names a field of the report that code computes. */
export const reportIsComputed =
  ({ fields }: { fields: readonly { id: string }[] }) =>
  (ref: string): boolean =>
    fields.some((field) => field.id === ref && "computed" in field)

/** Every refusal, the one a request is refused with first. */
export function reportSettingsRefusals(
  report: Pick<CatalogEntryReport, "id" | "fields" | "measures" | "variants">,
  settings: ReportRequestSettings,
  { columns, recorderAvailable, sortLanguage }: ReportJudgeOptions
): ReportSettingsRefusal[] {
  const found: ReportSettingsRefusal[] = []
  const add = (path: readonly PropertyKey[], reason?: string) =>
    void found.push(reason === undefined ? { path } : { path, reason })
  const { variant, period, parts } = settings

  if (!report.variants.some((one) => one.id === variant)) add(["variant"])
  // Поле іншого звіту — не поле цього, хоч як воно зветься.
  for (const { path, ref, standard } of reportStandardPlaces(
    settings,
    reportStandardFieldOf
  ))
    if (ref !== standardElementId(report.id, { logicalName: standard }))
      add(path)
  // Рік 0000 — дата для ISO, а для Postgres помилка: без звірки він відмовив
  // би внутрішньою помилкою вже в транзакції.
  if (!("named" in period))
    for (const bound of ["from", "to"] as const) {
      const date = period[bound]
      if (date !== null && !isDate(date)) add(["period", bound])
    }

  // Поле без колонки в цьому джерелі для нього не існує.
  for (const { field, path } of reportTreeFields(parts))
    if (!columns.has(field)) add(path)
  const measures = new Map(report.measures.map((one) => [one.id, one]))
  // Назване судять скрізь, де його написано, також там, де воно не діє.
  const written = reportWritten(settings)
  let isMeasured = true
  for (const { at, measures: list = [] } of written)
    list.forEach((id, i) => {
      if (measures.has(id)) return
      add([...at, "measures", i])
      isMeasured = false
    })
  for (const { at, order = [] } of written)
    order.forEach(({ by }, i) => {
      if (!measures.has(by) && !columns.has(by)) add([...at, "order", i, "by"])
    })

  const facts = reportMeasureFacts(report)
  if (isMeasured) {
    // Частини зі спільними показниками мають одну відмову.
    const beyond = new Set<string>()
    parts.forEach((_, p) => {
      const place = reportPlace(settings, p)
      const within = withinAggregateLimit(
        [
          ...place.measures,
          ...reportActingMeasures(settings, p, facts.isMeasure),
        ],
        facts.componentsOf,
        (id) => {
          const measure = measures.get(id)!
          return "formula" in measure
            ? undefined
            : [measure.source, measure.resource, measure.value]
        }
      )
      const { measures: at } = place.at
      if (within || beyond.has(at.join("."))) return
      beyond.add(at.join("."))
      add(at)
    })
  }

  // Лист судить той самий суддя, що й умови оголошення.
  const infoOf = (id: string) => {
    const attribute = measures.has(id)
      ? reportCellAttribute(id)
      : columns.get(id)
    return new Map(
      attribute && [[id, { type: attribute.type, attribute }] as const]
    )
  }
  const collator = filterCollator(sortLanguage)
  for (const { at, filters = [] } of written)
    filters.forEach(({ where }, i) => {
      for (const { leaf, pointer } of conditionLeaves<FilterCondition>(
        where as Filter,
        [...at, "filters", i, "where"].join("/")
      ))
        try {
          compileFilter(leaf, infoOf(leaf.attribute), collator)
        } catch (error) {
          if (!(error instanceof CommandFailure)) throw error
          // `where.value.0` → `filters.<i>.where.….value.0`.
          const rest = error.error.path!.split(".").slice(1)
          add([...pointer.split("/"), ...rest], error.error.reason)
        }
    })

  // Невідомого показника факти не мають, тож решти суду він не спиняє.
  for (const { path, refusal } of refusedReportSettings(
    settings,
    reportStandardFieldOf,
    recorderAvailable,
    facts
  ))
    add(path, refusal)
  return found
}
