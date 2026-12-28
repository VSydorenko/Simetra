import {
  finestPeriodStep,
  formulaMeasures,
  measureClosure,
  reportDocumentFilter,
  reportFieldColumns,
  reportMeasureFacts,
  reportNeedsBalance,
  reportRecorderInCatalog,
  reportRef,
  reportStandardColumns,
  reportStandardFieldOf,
  reportStandardPlaces,
  reportVariantSettings,
  reportSettingsRefusals,
  reportSettingsSchema,
  standardElementId,
  type CommandError,
  type Filter,
  type ReportPeriodStep,
  type ReportSettings,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeRegister,
  type RuntimeReport,
  type TurnoverPeriodicity,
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
  /**
   * Groups in order, each with the attribute of the source. The key of a group
   * is the field with its step (`reportGroupKey`): one field may stand twice.
   */
  groups: { field: string; attribute: string; step?: ReportPeriodStep }[]
  /** Columns of the fields by `id`, `period` and an available `recorder` too. */
  columns: ReadonlyMap<string, RuntimeAttribute>
  /**
   * How the report is cut in time; absent when neither a group names `period`
   * or `recorder` nor a filter names `recorder`.
   */
  time?: {
    /** `turnoversByPeriod` of the register. */
    table: RuntimeRegister["virtualTables"][number]
    periodicity: TurnoverPeriodicity
    /** The finest step of the groups by `period`. */
    step?: ReportPeriodStep
  }
  /** Whether `measures` need a balance: `opening` or `closing`. */
  balance: boolean
  /** The one document the filters hold the report to. */
  document?: {
    /** Kind label: the value of the type column of the pair. */
    label: string
    id: string
    /** `where` without the conditions on the document. */
    rest?: Filter
  }
  /**
   * Everything the answer is computed from: the shown measures, the measures
   * of `order` and their components, in the declared order.
   */
  measures: RuntimeReport["measures"]
  /** The filters joined by `and`, over attribute names of the source. */
  where?: Filter
}

/**
 * The virtual table that gives the turnovers of the report. A register of
 * balances has no table without a period: its turnovers by month add up to the
 * same numbers, because the period is not a group.
 */
export function turnoversOf({ time, table, register }: ResolvedReport): {
  table: RuntimeRegister["virtualTables"][number]
  periodicity?: TurnoverPeriodicity
} {
  if (time !== undefined || table.kind === "turnovers") return time ?? { table }
  return {
    table: register.virtualTables.find((t) => t.kind === "turnoversByPeriod")!,
    periodicity: "month",
  }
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

/** Відбори, з'єднані «і», над іменами реквізитів замість `id` полів. */
function whereOf(
  trees: readonly Filter[],
  attributeOf: (field: string) => string
): Filter | undefined {
  const rename = (node: Filter): Filter => {
    if ("and" in node) return { and: node.and.map(rename) }
    if ("or" in node) return { or: node.or.map(rename) }
    if ("not" in node) return { not: rename(node.not) }
    return { ...node, attribute: attributeOf(node.attribute) }
  }
  const renamed = trees.map(rename)
  return renamed.length <= 1 ? renamed[0] : { and: renamed }
}

function resolve(
  catalog: RuntimeCatalog,
  report: RuntimeReport,
  input: unknown
): ResolvedReport {
  const settings = parsed(reportSettingsSchema, input, ["settings"])
  // Джерело одне до Р4б; регістр і функцію гарантує схема каталогу.
  const source = report.sources[0]!
  const register = catalog.registers!.find((r) => r.id === source.register)!
  const table = register.virtualTables.find(
    (t) => t.kind === source.virtualTable
  )!

  const columns = reportFieldColumns(report, register)
  const available = reportRecorderInCatalog(catalog, register)
  const [refused] = reportSettingsRefusals(report, settings, {
    ...{ columns, recorderAvailable: available },
    sortLanguage: catalog.sortLanguage,
  })
  if (refused !== undefined)
    invalid(["settings", ...refused.path].join("."), refused.reason)

  // Частина одна, блок рядків один: решту відхилено вище.
  const part = settings.parts[0]!
  const groups = part.rows[0]!.groups.map(({ field, step }) => ({
    field,
    attribute: columns.get(field)!.name,
    ...(step === undefined ? {} : { step }),
  }))

  const measures = new Map(report.measures.map((m) => [m.id, m]))
  const shown = part.measures ?? settings.measures
  const ordered = (settings.order ?? []).flatMap(({ by }) =>
    measures.has(by) ? [by] : []
  )

  const named = [...shown, ...ordered]
  const facts = reportMeasureFacts(report)
  const needed = measureClosure(named, facts.componentsOf)

  const recorderId = standardElementId(report.id, { logicalName: "recorder" })
  const { recorder } = reportStandardColumns(register)
  if (!available) columns.delete(recorderId)

  const nameOf = (field: string) => columns.get(field)!.name
  const where = whereOf(
    (settings.filters ?? []).map((filter) => filter.where as Filter),
    nameOf
  )
  const { document, rest } = reportDocumentFilter(
    settings.filters,
    reportStandardFieldOf
  )
  const restWhere = whereOf(rest, nameOf)
  const byRecorder =
    groups.some(({ field }) => field === recorderId) ||
    reportStandardPlaces(
      { parts: [], filters: settings.filters },
      reportStandardFieldOf
    ).length > 0
  const step = finestPeriodStep(groups)
  const periodicity = byRecorder ? "recorder" : step
  return {
    report,
    source,
    register,
    table,
    settings,
    shown,
    groups,
    columns,
    ...(periodicity === undefined
      ? {}
      : {
          time: {
            table: register.virtualTables.find(
              (t) => t.kind === "turnoversByPeriod"
            )!,
            periodicity,
            ...(step === undefined ? {} : { step }),
          },
        }),
    balance: reportNeedsBalance(named, facts),
    ...(document === undefined
      ? {}
      : {
          document: {
            label: recorder.pair!.targets.find(
              ({ object }) => `${object.kind}.${object.name}` === document.type
            )!.label,
            id: document.id,
            ...(restWhere === undefined ? {} : { rest: restWhere }),
          },
        }),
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
