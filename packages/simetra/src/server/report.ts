import {
  CommandFailure,
  LIMIT_REASONS,
  compileFilter,
  conditionLeaves,
  fieldInfoOfColumns,
  filterCollator,
  formulaMeasures,
  isDate,
  measureClosure,
  reportRef,
  reportStandardFieldOf,
  reportVariantSettings,
  reportSettingsSchema,
  unsupportedReportSettings,
  withinAggregateLimit,
  type CommandError,
  type FieldInfo,
  type Filter,
  type FilterCondition,
  type ReportSettings,
  type RuntimeCatalog,
  type RuntimeRegister,
  type RuntimeReport,
} from "simetra/model"
import { z } from "zod"
import { decidingIssue } from "./read"

/**
 * Звірка запиту звіту з каталогом, до бази (спека звітів §5.3): варіант за
 * `id` і повні налаштування стають однією розв'язаною формою, з якої
 * рахуються суд прав і числа. Форму й межі налаштувань судить
 * `reportSettingsSchema` T0; тут — те, чого схема не бачить: чи `id`
 * оголошені, чи поле має джерело, лист відбору за типом поля й межа різних
 * агрегатів.
 */

type ReportSource = RuntimeReport["sources"][number]
type ReportMeasure = RuntimeReport["measures"][number]

/** Показники, які показник називає у формулі; агрегат не називає жодного. */
export const componentsOf = (measure: ReportMeasure): string[] =>
  "formula" in measure ? formulaMeasures(measure.formula) : []

/** A request resolved against the catalog. */
export interface ResolvedReport {
  report: RuntimeReport
  source: ReportSource
  register: RuntimeRegister
  table: RuntimeRegister["virtualTables"][number]
  /** The full settings, by `id`, whatever form the request had. */
  settings: ReportSettings
  /** Measures the part shows, in order: its own or the shared ones. */
  shown: string[]
  /** Grouped fields in order, each with the attribute of the source. */
  groups: { field: string; attribute: string }[]
  /**
   * Everything the answer is computed from: the shown measures, the measures
   * of `order` and their components, in the declared order.
   */
  measures: RuntimeReport["measures"]
  /** The filters joined by `and`, over attribute names of the source. */
  where?: Filter
}

class Refusal {
  constructor(readonly error: CommandError) {}
}

const invalid = (path?: string, reason?: string): never => {
  const base: CommandError = {
    code: "command.invalid",
    ...(reason === undefined ? {} : { reason }),
  }
  // Шляхи запиту — голови входу, а не колонки: структурні.
  throw new Refusal(
    path === undefined ? base : { ...base, path, pathKind: "structural" }
  )
}

const requestSchema = z.strictObject({
  report: z.guid(),
  variant: z.guid().optional(),
  settings: z.unknown().optional(),
})

/** Відмова схеми: шлях від кореня запиту, без значень. */
function parsed<T>(schema: z.ZodType<T>, value: unknown, at: string[]): T {
  let result: ReturnType<typeof schema.safeParse>
  try {
    result = schema.safeParse(value)
  } catch {
    // Геттер, що кидає, чи відкликаний `Proxy` у запиті.
    return invalid(at.length === 0 ? undefined : at.join("."))
  }
  if (result.success) return result.data
  const path = [...at, ...(decidingIssue(result.error)?.path ?? [])]
  return invalid(path.length === 0 ? undefined : path.map(String).join("."))
}

function variantSettings(report: RuntimeReport, id: string): unknown {
  const variant = report.variants.find((v) => v.id === id)
  return variant === undefined
    ? invalid("variant")
    : reportVariantSettings(variant)
}

/** Лист судить той самий суддя T0, що й умови оголошення; тоді `id` — в ім'я. */
function filterOf(
  settings: ReportSettings,
  fields: FieldInfo,
  attributeOf: (field: string) => string,
  sortLanguage: string
): Filter | undefined {
  const collator = filterCollator(sortLanguage)
  const rename = (node: Filter): Filter => {
    if ("and" in node) return { and: node.and.map(rename) }
    if ("or" in node) return { or: node.or.map(rename) }
    if ("not" in node) return { not: rename(node.not) }
    return { ...node, attribute: attributeOf(node.attribute) }
  }
  const trees = (settings.filters ?? []).map(({ where }, i) => {
    for (const { leaf, pointer } of conditionLeaves<FilterCondition>(
      where as Filter,
      `settings/filters/${i}/where`
    )) {
      try {
        compileFilter(leaf, fields, collator)
      } catch (error) {
        if (!(error instanceof CommandFailure)) throw error
        // `where.value.0` → `settings.filters.<i>.where.….value.0`.
        const rest = error.error.path!.split(".").slice(1)
        invalid([...pointer.split("/"), ...rest].join("."), error.error.reason)
      }
    }
    return rename(where as Filter)
  })
  return trees.length <= 1 ? trees[0] : { and: trees }
}

function resolve(
  catalog: RuntimeCatalog,
  report: RuntimeReport,
  input: unknown
): ResolvedReport {
  const settings = parsed(reportSettingsSchema, input, ["settings"])
  if (!report.variants.some((v) => v.id === settings.variant)) {
    invalid("settings.variant")
  }
  const [unsupported] = unsupportedReportSettings(
    settings,
    reportStandardFieldOf
  )
  if (unsupported !== undefined) {
    invalid(
      ["settings", ...unsupported.path].join("."),
      LIMIT_REASONS.reportUnsupported
    )
  }
  // Рік 0000 — дата для ISO, а для Postgres помилка: без звірки він відмовив
  // би внутрішньою помилкою вже в транзакції.
  const { period } = settings
  if (!("named" in period)) {
    for (const bound of ["from", "to"] as const) {
      const date = period[bound]
      if (date !== null && !isDate(date)) invalid(`settings.period.${bound}`)
    }
  }
  // Джерело одне до Р4б; регістр і функцію гарантує схема каталогу.
  const source = report.sources[0]!
  const register = catalog.registers!.find((r) => r.id === source.register)!
  const table = register.virtualTables.find(
    (t) => t.kind === source.virtualTable
  )!

  // Поле без колонки в цьому джерелі для нього не існує.
  const attributes = new Map(
    report.fields.flatMap((field) =>
      field.from
        .filter((from) => from.source === source.id)
        .map((from) => [field.id, from.attribute] as const)
    )
  )
  const attributeOf = (field: string, path?: string): string =>
    attributes.get(field) ?? invalid(path)

  // Частина одна, блок рядків один: решту відхилено вище.
  const part = settings.parts[0]!
  const groups = part.rows[0]!.groups.map(({ field }, g) => ({
    field,
    attribute: attributeOf(field, `settings.parts.0.rows.0.groups.${g}.field`),
  }))

  const measures = new Map(report.measures.map((m) => [m.id, m]))
  const known = (list: readonly string[], at: string) =>
    list.forEach((id, i) => {
      if (!measures.has(id)) invalid(`${at}.${i}`)
    })
  known(settings.measures, "settings.measures")
  known(part.measures ?? [], "settings.parts.0.measures")
  const shown = part.measures ?? settings.measures
  const ordered = (settings.order ?? []).flatMap(({ by }, i) => {
    if (measures.has(by)) return [by]
    attributeOf(by, `settings.order.${i}.by`)
    return []
  })

  const named = [...shown, ...ordered]
  const components = (id: string) => componentsOf(measures.get(id)!)
  const within = withinAggregateLimit(named, components, (id) => {
    const measure = measures.get(id)!
    return "formula" in measure
      ? undefined
      : [measure.source, measure.resource, measure.value]
  })
  if (!within) {
    invalid(
      part.measures === undefined
        ? "settings.measures"
        : "settings.parts.0.measures"
    )
  }
  const needed = measureClosure(named, components)

  const columns = fieldInfoOfColumns(table.columns)
  const fields: FieldInfo = new Map(
    [...attributes].map(([id, name]) => [id, columns.get(name)!])
  )
  const where = filterOf(
    settings,
    fields,
    (field) => attributes.get(field)!,
    catalog.sortLanguage
  )
  return {
    report,
    source,
    register,
    table,
    settings,
    shown,
    groups,
    measures: report.measures.filter((m) => needed.has(m.id)),
    ...(where === undefined ? {} : { where }),
  }
}

/**
 * Resolves a report request against the catalog; every refusal comes before
 * the database. `command.forbidden` for an anonymous session and a catalog
 * without rights functions, `command.invalid` with the `path` otherwise; a
 * refusal about a known report names it in `object`.
 */
export function prepareReport(
  catalog: RuntimeCatalog,
  session: "user" | "anonymous",
  request: unknown
): ResolvedReport | { error: CommandError } {
  // До пошуку звіту: каталог без функцій прав регістрів не має, тож і звіту,
  // і відмова назвала б його невідомим. Публічне читання регістра гостю звіту
  // не відкриває.
  if (session === "anonymous" || catalog.rightsSnapshot !== true) {
    return { error: { code: "command.forbidden" } }
  }
  let report: RuntimeReport | undefined
  try {
    const head = parsed(requestSchema, request, [])
    report = catalog.reports?.find((r) => r.id === head.report)
    if (report === undefined) return invalid("report")
    if ((head.variant === undefined) === (head.settings === undefined)) {
      return invalid(head.variant === undefined ? "variant" : "settings")
    }
    const input =
      head.variant === undefined
        ? head.settings
        : variantSettings(report, head.variant)
    return resolve(catalog, report, input)
  } catch (error) {
    if (!(error instanceof Refusal)) throw error
    return {
      error:
        report === undefined || error.error.path === undefined
          ? error.error
          : { ...error.error, object: reportRef(report) },
    }
  }
}
