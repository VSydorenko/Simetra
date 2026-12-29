import {
  reportFieldBases,
  reportFieldRef,
  reportFields,
  reportFieldsWithout,
  reportName,
  reportNodeFields,
  reportPathNames,
  reportRecorderAvailable,
  reportStandardFieldOf,
  standardElementId,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogEntryReport,
  type CatalogIndex,
  type MetadataRef,
  type ReportDrillGroup,
  type ReportFields,
  type ReportPath,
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
  /** Whether the person may read any record of the object; none — not asked. */
  readonly isReadable?:
    ((object: Pick<CatalogEntry, "id">) => boolean) | undefined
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

/** The title of an attribute of an object or of a register. */
export const attributeTitle = (
  of: MetadataRef,
  { name, title }: Element,
  options: TextOptions
): string =>
  resolveTitle(`catalog.${of.kind}.${of.name}.${name}`, title, name, options)

/**
 * Шлях поля, яке людині доступне; `undefined` — каталог його не має або він іде
 * через об'єкт, закритий людині. Значення з коду — ще один крок за своїм об'єктом.
 */
function openPath(
  { report, catalog, isReadable = () => true }: ReportOf,
  field: string
): ReportPath<CatalogEntryAttribute> | undefined {
  const columns = reportColumns({ report, catalog })
  const path = columns.path(field)
  if ("refused" in path) return undefined
  const { root, steps } = "of" in path ? path.of : path
  const object = (steps.at(-1)?.attribute ?? root).ref?.object
  const all =
    "of" in path
      ? // Без об'єкта таке поле шляху не має.
        [...steps, { object: object!, attribute: columns.get(field)! }]
      : steps
  return all.every(
    ({ object: id, attribute: { ref } }) =>
      isReadable({ id }) &&
      (ref === undefined || isReadable({ id: ref.object }))
  )
    ? { root, steps: all }
    : undefined
}

/** Whether nothing may be said of the field to the person, not even its name. */
export const isFieldGone = (of: ReportOf, field: string): boolean =>
  openPath(of, field) === undefined

/**
 * Назва поля чи групи; період групи зветься своїм кроком. Вільний шлях зве
 * найдовший початок, який звіт оголосив, — його назву дав розробник, — а без
 * такого вимір; далі назви реквізитів через крапку. Чого звіт не має, зветься
 * словами: запис поля — це `id`, і людині він нічого не каже. Так само шлях через
 * об'єкт, закритий людині (`isReadable`).
 */
export function fieldTitle(
  of: ReportOf,
  { field, step }: ReportDrillGroup,
  options: TextOptions
): string {
  const { report, catalog } = of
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
  const whole = declaredAt(names.length)
  if (whole !== undefined && !("computed" in whole))
    return elementTitle(report, whole, options)
  const path = openPath(of, field)
  if (path === undefined) return resolveText("report.goneAccess", options)
  // Значення з коду зветься як реквізит об'єкта, до якого належить.
  if (whole !== undefined)
    return `${fieldTitle(of, { field: whole.computed.of }, options)}.${elementTitle(report, whole, options)}`
  const after = path.steps.map(({ object, attribute }) =>
    attributeTitle(catalog.byId.get(object)!, attribute, options)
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
  return [attributeTitle(register, path.root, options), ...after].join(".")
}

/**
 * The titles of the fields of one row. A field that goes on from another one there
 * leaves its title out: "Product" and "Unit", not "Product.Unit" again.
 */
export function nodeTitles(
  of: ReportOf,
  node: Parameters<typeof reportNodeFields>[0],
  options: TextOptions
): string[] {
  const fields = reportNodeFields(node)
  const titles = fields.map((one) => fieldTitle(of, one, options))
  if (fields.length === 1) return titles
  const columns = reportColumns(of)
  const names = fields.map(({ field }) => field)
  return titles.map((title, i) => {
    const starts = reportFieldBases(columns, names[i]!, names)
      .map((base) => `${titles[names.indexOf(base)]!}.`)
      .filter((start) => title.startsWith(start))
    return title.slice(Math.max(0, ...starts.map(({ length }) => length)))
  })
}

/** The title of a node: the fields of one row through a comma, "Product, Unit". */
export const nodeTitle = (...of: Parameters<typeof nodeTitles>): string =>
  nodeTitles(...of).join(", ")
