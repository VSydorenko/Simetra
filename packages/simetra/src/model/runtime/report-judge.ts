import { standardElementId } from "../schemas/element-id"
import type { CatalogEntryAttribute } from "./catalog"
import { formulaMeasures, type CatalogEntryReport } from "./catalog-report"
import { CommandFailure } from "./errors"
import {
  compileFilter,
  filterCollator,
  type FieldInfo,
} from "./filter-evaluator"
import { conditionLeaves } from "../kinds/presentation"
import type { Filter, FilterCondition } from "./read"
import { reportCellAttribute } from "./report-cell"
import {
  actingMeasures,
  refusedReportSettings,
  reportNodePath,
  reportNodes,
  reportPlace,
  reportStandardFieldOf,
  reportStandardPlaces,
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
  /** The columns of `reportFieldColumns`, `recorder` among them. */
  readonly columns: ReadonlyMap<string, CatalogEntryAttribute>
  /** Whether every document of the register is in the catalog. */
  readonly recorderAvailable: boolean
  readonly sortLanguage: string
}

/** What the measures of a report are computed from. */
export function reportMeasureFacts({
  measures,
}: Pick<CatalogEntryReport, "measures">): ReportMeasureFacts {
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
  }
}

/** Every refusal, the one a request is refused with first. */
export function reportSettingsRefusals(
  report: Pick<CatalogEntryReport, "id" | "measures" | "variants">,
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
  parts.forEach((part, p) => {
    for (const side of ["rows", "cols"] as const)
      for (const { node, chain } of reportNodes(part[side]))
        if (!columns.has(chain.at(-1)!.field))
          add(["parts", p, side, ...reportNodePath(node), "field"])
  })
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
        [...place.measures, ...actingMeasures(place, facts.isMeasure)],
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
  const fields: FieldInfo = new Map(
    [
      ...columns,
      ...report.measures.map(
        ({ id }) => [id, reportCellAttribute(id)] as const
      ),
    ].map(([id, attribute]) => [id, { type: attribute.type, attribute }])
  )
  const collator = filterCollator(sortLanguage)
  for (const { at, filters = [] } of written)
    filters.forEach(({ where }, i) => {
      for (const { leaf, pointer } of conditionLeaves<FilterCondition>(
        where as Filter,
        [...at, "filters", i, "where"].join("/")
      ))
        try {
          compileFilter(leaf, fields, collator)
        } catch (error) {
          if (!(error instanceof CommandFailure)) throw error
          // `where.value.0` → `filters.<i>.where.….value.0`.
          const rest = error.error.path!.split(".").slice(1)
          add([...pointer.split("/"), ...rest], error.error.reason)
        }
    })

  if (isMeasured)
    for (const { path, refusal } of refusedReportSettings(
      settings,
      reportStandardFieldOf,
      recorderAvailable,
      facts
    ))
      add(path, refusal)
  return found
}
