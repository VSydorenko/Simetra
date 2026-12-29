import {
  reportFieldRef,
  reportFields,
  reportFieldsWithout,
  reportName,
  reportPathNames,
  reportRecorderAvailable,
  reportStandardFieldOf,
  standardElementId,
  type CatalogEntryAttribute,
  type CatalogEntryReport,
  type CatalogIndex,
  type MetadataRef,
  type ReportDrillGroup,
  type ReportFields,
} from "simetra/model"
import {
  resolveText,
  resolveTitle,
  type MessageKey,
  type TextOptions,
} from "simetra/ui/model"

/*
 * Поля звіту для показу й для дій: оголошені автором і дві стандартні групи,
 * які дає регістр, — період і документ.
 */

export interface ReportOf {
  readonly report: CatalogEntryReport
  readonly catalog: CatalogIndex
}

/** The fields of a report, `period` and `recorder` among them. */
export const reportColumns = ({
  report,
  catalog,
}: ReportOf): ReportFields<CatalogEntryAttribute> =>
  // Регістр джерела гарантує схема каталогу.
  reportFields(report, catalog.registerById.get(report.sources[0]!.register)!, [
    ...catalog.byId.values(),
  ])

/** Ті, за якими звіт можна ще раз групувати й відбирати. */
export function actionColumns(
  of: ReportOf
): ReportFields<CatalogEntryAttribute> {
  const fields = reportColumns(of)
  const recorder = standardElementId(of.report.id, { logicalName: "recorder" })
  return reportRecorderAvailable(
    fields.declared.get(recorder)!,
    ({ kind, name }) => of.catalog.byRef.has(`${kind}.${name}`)
  )
    ? fields
    : reportFieldsWithout(fields, recorder)
}

const STEPS = {
  day: "report.day",
  month: "report.month",
  quarter: "report.quarter",
  year: "report.year",
} as const satisfies Record<NonNullable<ReportDrillGroup["step"]>, MessageKey>

type Element = Pick<CatalogEntryReport["fields"][number], "name" | "title">

/** The title of a field, a measure or a variant the report declares. */
export const elementTitle = (
  report: CatalogEntryReport,
  { name, title }: Element,
  options: TextOptions
): string =>
  resolveTitle(`catalog.${reportName(report)}.${name}`, title, name, options)

/**
 * Назва поля чи групи; період групи зветься своїм кроком. Вільний шлях зве
 * найдовший початок, який звіт оголосив, — його назву дав розробник, — а без
 * такого вимір; далі назви реквізитів через крапку. Чого звіт не має, зветься
 * своїм записом.
 */
export function fieldTitle(
  { report, catalog }: ReportOf,
  { field, step }: ReportDrillGroup,
  options: TextOptions
): string {
  const standard = reportStandardFieldOf(field)
  if (standard === "recorder") return resolveText("report.recorder", options)
  if (standard === "period")
    return resolveText(
      step === undefined ? "report.period" : STEPS[step],
      options
    )
  const names = reportPathNames(field)
  const declaredAt = (length: number) => {
    const ref = reportFieldRef(report, names.slice(0, length).join("/"))
    return report.fields.find(({ id }) => id === ref)
  }
  const titled = (of: MetadataRef, one: Element) =>
    resolveTitle(
      `catalog.${of.kind}.${of.name}.${one.name}`,
      ...[one.title, one.name, options]
    )
  const whole = declaredAt(names.length)
  if (whole !== undefined) {
    const own = elementTitle(report, whole, options)
    // Значення з коду зветься як реквізит об'єкта, до якого належить.
    return "computed" in whole
      ? `${fieldTitle({ report, catalog }, { field: whole.computed.of }, options)}.${own}`
      : own
  }
  const path = reportColumns({ report, catalog }).path(field)
  if ("refused" in path || "of" in path) return field
  const after = path.steps.map(({ object, attribute }) =>
    titled(catalog.byId.get(object)!, attribute)
  )
  for (let length = names.length - 1; length > 0; length--) {
    const start = declaredAt(length)
    if (start !== undefined)
      return [
        elementTitle(report, start, options),
        ...after.slice(length - 1),
      ].join(".")
  }
  const register = catalog.registerById.get(report.sources[0]!.register)!
  return [titled(register, path.root), ...after].join(".")
}
