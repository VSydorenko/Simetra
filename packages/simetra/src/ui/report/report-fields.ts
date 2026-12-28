import {
  reportFieldColumns,
  reportRecorderAvailable,
  reportStandardFieldOf,
  type CatalogEntryAttribute,
  type CatalogEntryReport,
  type CatalogIndex,
  type ReportDrillGroup,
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

/** The columns behind the fields of a report, `period` and `recorder` among them. */
export function reportColumns({
  report,
  catalog,
}: ReportOf): Map<string, CatalogEntryAttribute> {
  const register = catalog.registerById.get(report.sources[0]!.register)
  return register === undefined
    ? new Map()
    : reportFieldColumns(report, register, [...catalog.byId.values()])
}

/** Ті, за якими звіт можна ще раз групувати й відбирати. */
export function actionColumns(
  of: ReportOf
): Map<string, CatalogEntryAttribute> {
  const columns = reportColumns(of)
  for (const [id, column] of columns) {
    if (
      reportStandardFieldOf(id) === "recorder" &&
      !reportRecorderAvailable(column, ({ kind, name }) =>
        of.catalog.byRef.has(`${kind}.${name}`)
      )
    )
      columns.delete(id)
  }
  return columns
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
