import {
  actingMeasures,
  columnsOf,
  compileFilter,
  filterCollator,
  filterFields,
  finestPeriodStep,
  formulaMeasures,
  measureClosure,
  reportCellAttribute,
  reportDocumentFilter,
  reportFieldColumns,
  reportFilterSides,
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
import { decidingIssue, tableOf } from "./read"
import type { LevelsThrough } from "./read-balance"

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

/** A group of rows or of columns and the attribute of the source under it. */
export interface ReportGroup {
  field: string
  attribute: string
  step?: ReportPeriodStep
}

/** A part of a request resolved against the catalog. */
export interface ReportPart {
  /** Groups of every block. */
  rows: ReportGroup[][]
  /** The same of the columns; without blocks the part is a list. */
  cols: ReportGroup[][]
  /** Measures the part shows, in order: its own or the shared ones. */
  shown: string[]
  /**
   * Everything the answer is computed from: the shown measures, the acting ones
   * and their components, in the declared order.
   */
  measures: RuntimeReport["measures"]
  /** Whether `measures` need a balance: `opening` or `closing`. */
  balance: boolean
}

/** A request resolved against the catalog. */
export interface ResolvedReport {
  report: RuntimeReport
  source: ReportSource
  register: RuntimeRegister
  table: RuntimeRegister["virtualTables"][number]
  /** The full settings, by `id`, whatever form the request had. */
  settings: ReportSettings
  /** In the order of the settings. */
  parts: ReportPart[]
  /** Columns of the fields by `id`, `period` and an available `recorder` too. */
  columns: ReadonlyMap<string, RuntimeAttribute>
  /** Attributes of the targets of dimensions that the fields take. */
  through: readonly LevelsThrough[]
  /** The filters by fields: these alone say which movements are counted. */
  filters: { where: Filter }[]
  /**
   * Measures that order the report or filter it: every part counts them, shown
   * or not.
   */
  acting: string[]
  /** The filters by measures joined by `and`: which counted rows are shown. */
  having?: {
    /** The measures it names. */
    measures: string[]
    /** Whether it holds over their cells; `null` is a cell without a number. */
    holds: (cells: Readonly<Record<string, string | null>>) => boolean
  }
  /** The one document the filters hold the report to. */
  document?: {
    /** Kind label: the value of the type column of the pair. */
    label: string
    id: string
    /** `where` without the conditions on the document. */
    rest?: Filter
  }
  /** The filters joined by `and`, over attribute names of the source. */
  where?: Filter
}

/**
 * One block of rows across one block of columns: what one statement of numbers
 * reads.
 */
export interface ReportCrossing
  extends
    Omit<ResolvedReport, "parts">,
    Pick<ReportPart, "shown" | "measures" | "balance"> {
  /** Groups of the rows, then of the columns. */
  groups: ReportGroup[]
  /** How many of `groups` are of the rows. */
  rowGroups: number
  /**
   * How the numbers are cut in time; absent when neither a group names
   * `period` or `recorder` nor a filter names `recorder`.
   */
  time?: {
    /** `turnoversByPeriod` of the register. */
    table: RuntimeRegister["virtualTables"][number]
    periodicity: TurnoverPeriodicity
    /** The finest step of the groups by `period`. */
    step?: ReportPeriodStep
  }
}

/** The crossing of two blocks of a part; a list has no block of columns. */
export function reportCrossing(
  resolved: Omit<ResolvedReport, "parts">,
  part: ReportPart,
  rows: ReportGroup[],
  cols: ReportGroup[] = []
): ReportCrossing {
  const { register, settings, filters } = resolved
  const { shown, measures, balance } = part
  const groups = [...rows, ...cols]
  // За відкритого кінця місяці колонок ідуть до останнього руху, тож сусідні
  // блоки рядків мусять читати той самий перелік рухів: з місячних підсумків
  // рух, погашений за повним ключем, зникає.
  const isOpen = !("named" in settings.period) && settings.period.to === null
  const read =
    balance && isOpen && cols.length > 0
      ? [...part.rows.flat(), ...cols]
      : groups
  const byRecorder =
    read.some(({ field }) => reportStandardFieldOf(field) === "recorder") ||
    reportStandardPlaces({ parts: [], filters }, reportStandardFieldOf).length >
      0
  const step = finestPeriodStep(groups)
  const periodicity = byRecorder ? "recorder" : finestPeriodStep(read)
  return {
    ...resolved,
    ...{ shown, measures, balance, groups, rowGroups: rows.length },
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
  }
}

/**
 * The virtual table that gives the turnovers of the report. A register of
 * balances has no table without a period: its turnovers by month add up to the
 * same numbers, because the period is not a group.
 */
export function turnoversOf({ time, table, register }: ReportCrossing): {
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

/**
 * Відбори за показниками: суддя той самий, що й у правила оформлення, — над
 * десятковим текстом клітинки.
 */
function havingOf(
  trees: readonly Filter[],
  sortLanguage: string
): Pick<ResolvedReport, "having"> {
  if (trees.length === 0) return {}
  const where = trees.length === 1 ? trees[0]! : { and: [...trees] }
  const measures = [...new Set(filterFields(where))]
  return {
    having: {
      measures,
      holds: compileFilter(
        where,
        new Map(
          measures.map((id) => {
            const attribute = reportCellAttribute(id)
            return [id, { type: attribute.type, attribute, noNull: true }]
          })
        ),
        filterCollator(sortLanguage)
      ),
    },
  }
}

/** Поля через посилання: де лежить реквізит, який поле бере. */
function throughOf(
  { objects }: RuntimeCatalog,
  report: RuntimeReport,
  columns: ReadonlyMap<string, RuntimeAttribute>
): LevelsThrough[] {
  return report.fields.flatMap(({ id, from: [from] }) => {
    if (from?.through === undefined) return []
    // Ціль і реквізит гарантує схема каталогу.
    const object = objects.find((o) => o.id === from.through!.object)!
    const target = object.attributes.find(
      ({ name }) => name === from.through!.attribute
    )!
    return [
      {
        attribute: columns.get(id)!,
        dimension: from.column,
        table: tableOf(object),
        key: object.key,
        columns: columnsOf(target),
      },
    ]
  })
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

  const columns = reportFieldColumns(report, register, catalog.objects)
  const available = reportRecorderInCatalog(catalog, register)
  const [refused] = reportSettingsRefusals(report, settings, {
    ...{ columns, recorderAvailable: available },
    sortLanguage: catalog.sortLanguage,
  })
  if (refused !== undefined)
    invalid(["settings", ...refused.path].join("."), refused.reason)

  const placed = (
    list: {
      groups: ReportSettings["parts"][number]["rows"][number]["groups"]
    }[]
  ) =>
    list.map(({ groups }) =>
      groups.map(({ field, step }) => ({
        field,
        attribute: columns.get(field)!.name,
        ...(step === undefined ? {} : { step }),
      }))
    )
  const facts = reportMeasureFacts(report)
  const acting = actingMeasures(settings, facts.isMeasure)
  // Раз для всіх читачів: далі відбір за показником судить лише готові рядки.
  const { fields: filters, measures: having } = reportFilterSides(
    settings.filters,
    facts.isMeasure
  )
  const parts = settings.parts.map((part): ReportPart => {
    const shown = part.measures ?? settings.measures
    const named = [...shown, ...acting]
    const needed = measureClosure(named, facts.componentsOf)
    return {
      rows: placed(part.rows),
      cols: placed(part.cols ?? []),
      shown,
      measures: report.measures.filter((m) => needed.has(m.id)),
      balance: reportNeedsBalance(named, facts),
    }
  })

  const recorderId = standardElementId(report.id, { logicalName: "recorder" })
  const { recorder } = reportStandardColumns(register)
  if (!available) columns.delete(recorderId)

  const nameOf = (field: string) => columns.get(field)!.name
  const where = whereOf(
    filters.map(({ where }) => where),
    nameOf
  )
  const { document, rest } = reportDocumentFilter(
    filters,
    reportStandardFieldOf
  )
  const restWhere = whereOf(rest, nameOf)
  return {
    report,
    source,
    register,
    table,
    settings,
    parts,
    columns,
    through: throughOf(catalog, report, columns),
    ...{ filters, acting },
    ...havingOf(
      having.map(({ where }) => where),
      catalog.sortLanguage
    ),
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
