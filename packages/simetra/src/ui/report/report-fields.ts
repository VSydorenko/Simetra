import {
  reportFields,
  reportFieldsWithout,
  reportRecorderAvailable,
  reportStandardFieldOf,
  standardElementId,
  type CatalogEntryAttribute,
  type CatalogEntryReport,
  type CatalogIndex,
  type ReportDrillGroup,
  type ReportFields,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"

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

type Measure = CatalogEntryReport["measures"][number]

/** Назва поля чи групи; період групи зветься своїм кроком. */
export function fieldTitle(
  report: CatalogEntryReport,
  { field, step }: ReportDrillGroup,
  words: {
    title(element: CatalogEntryReport["fields"][number] | Measure): string
    message(key: MessageKey): string
  }
): string {
  const standard = reportStandardFieldOf(field)
  if (standard === "recorder") return words.message("report.recorder")
  if (standard === "period")
    return words.message(step === undefined ? "report.period" : STEPS[step])
  const own = report.fields.find(({ id }) => id === field)
  return own === undefined ? field : words.title(own)
}
