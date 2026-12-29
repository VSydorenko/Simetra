import {
  LIMIT_REASONS,
  canonicalReportSettings,
  columnsOf,
  compileFilter,
  filterCollator,
  filterFields,
  finestPeriodStep,
  formulaMeasures,
  measureClosure,
  reportActingMeasures,
  reportCellAttribute,
  reportComputedPlaces,
  reportDocumentFilter,
  reportFields,
  reportFieldsWithout,
  reportFilterSides,
  reportIsComputed,
  reportMeasureFacts,
  reportNamedRefs,
  reportNeedsBalance,
  reportNodeFields,
  reportNodes,
  reportPathNames,
  reportPlace,
  reportRecorderInCatalog,
  reportRef,
  reportStandardColumns,
  reportStandardFieldOf,
  reportVariantSettings,
  reportSettingsRefusals,
  reportRequestSettingsSchema,
  standardElementId,
  type CommandError,
  type Filter,
  type ReportColumns,
  type ReportFieldPaths,
  type ReportFields,
  type ReportNode,
  type ReportPeriodStep,
  type ReportRequestSettings,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeRegister,
  type RuntimeReport,
  type TurnoverPeriodicity,
} from "simetra/model"
import { z } from "zod"
import { decidingIssue, issueReason, tableOf } from "./read"
import type { LevelsRecorder, LevelsThrough } from "./read-balance"

/**
 * Звірка запиту звіту з каталогом, до бази (спека звітів §5.3): варіант за
 * `id` і повні налаштування стають однією розв'язаною формою, з якої
 * рахуються суд прав і числа. Форму й межі налаштувань судить
 * `reportRequestSettingsSchema` T0; тут — те, чого схема не бачить: чи `id`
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
  /**
   * The filters of the field by fields joined by `and`, over attribute names of
   * the source: its rows and those inside it count only what passes.
   */
  where?: Filter
}

/** The fields from the root of a tree to one of its leaves. */
export interface ReportChain {
  /** The place of the leaf; `[]` in a tree without fields. */
  node: readonly number[]
  /**
   * The groups of every node of the way. A row stands on a node, so a level is
   * all groups of it: the number of groups says nothing of the depth.
   */
  levels: readonly (readonly ReportGroup[])[]
}

/** Which counted rows are shown: the filters by measures joined by `and`. */
export interface ReportHaving {
  /** The measures it names. */
  measures: string[]
  /** Whether it holds over their cells; `null` is a cell without a number. */
  holds: (cells: Readonly<Record<string, string | null>>) => boolean
}

/** A field of a tree with what the settings write for it. */
export interface ReportSideNode {
  node: readonly number[]
  /** Its fields in the order of the key; its `where` is on the first of them. */
  groups: readonly ReportGroup[]
  /** The order of its rows: its own, or that of the part. */
  order: NonNullable<ReportRequestSettings["order"]>
  /** Its own filters by fields, as the settings name them. */
  filters: { where: Filter }[]
  /** Its own filters by measures: a row they drop goes with all under it. */
  having?: ReportHaving
}

/** The tree of rows or of columns of a part. */
export interface ReportSide {
  /** Every node, a parent before its children. */
  nodes: ReportSideNode[]
  /** At least one: a tree without fields has the total alone. */
  chains: ReportChain[]
}

/** Whether a node is `above` or stands inside it. */
export const isWithin = (
  node: readonly number[],
  above: readonly number[]
): boolean => above.every((index, level) => node[level] === index)

/** A part of a request resolved against the catalog, with all that acts in it. */
export interface ReportPart {
  rows: ReportSide
  /** Without nodes the part is a list. */
  cols: ReportSide
  /** Measures the part shows, in order: its own or the shared ones. */
  shown: string[]
  /**
   * Everything the answer is computed from: the shown measures, the acting ones
   * and their components, in the declared order.
   */
  measures: RuntimeReport["measures"]
  /** Whether `measures` need a balance: `opening` or `closing`. */
  balance: boolean
  /** The filters by fields: these alone say which movements are counted. */
  filters: { where: Filter }[]
  /**
   * Measures that order the part or one of its fields or filter it: counted,
   * shown or not.
   */
  acting: string[]
  /** A row they drop stays while a row under it is shown. */
  having?: ReportHaving
  /** The one document the filters hold the part to. */
  document?: {
    /** `Document.<name>`, as a filter names it. */
    type: string
    /** Kind label: the value of the type column of the pair. */
    label: string
    id: string
    /** `where` without the conditions on the document. */
    rest?: Filter
  }
  /** `filters` joined by `and`, over attribute names of the source. */
  where?: Filter
}

/** A field computed by the code of the application that the settings name. */
export interface ReportComputedField {
  /** The `id` of the field; its `name` is that of the function. */
  id: string
  name: string
  /** The path to its object: fields with one path ask about the same rows. */
  of: string
  /** The first place of the request that names it. */
  path: string
  /** Numbers of the parts it acts in, at least one. */
  parts: readonly number[]
}

/** A request resolved against the catalog. */
export interface ResolvedReport {
  report: RuntimeReport
  source: ReportSource
  register: RuntimeRegister
  table: RuntimeRegister["virtualTables"][number]
  /** The full settings, by `id`, whatever form the request had. */
  settings: ReportRequestSettings
  /** In the order of the settings. */
  parts: ReportPart[]
  /** Columns of the fields by `id`, `period` and an available `recorder` too. */
  columns: ReportColumns<RuntimeAttribute> & ReportFieldPaths<RuntimeAttribute>
  /** The fields through references: the declared ones and the named paths. */
  through: readonly LevelsThrough[]
  /** The fields computed by code; their `through` has no values yet. */
  computed: readonly ReportComputedField[]
}

/**
 * One chain of rows across one chain of columns: what one statement of numbers
 * reads.
 */
export interface ReportCrossing
  extends Omit<ResolvedReport, "parts">, Omit<ReportPart, "rows" | "cols"> {
  /** Groups of the rows, then of the columns. */
  groups: ReportGroup[]
  /** How many of `groups` are of the rows. */
  rowGroups: number
  /** The chain of the rows and that of the columns. */
  chains: { row: ReportChain; col: ReportChain }
  /**
   * The end of the period is open, and other chains of the part show the same
   * periods with a balance: all of them must end at the same movement.
   */
  sharesPeriods: boolean
  /**
   * How the numbers are cut in time; absent when neither a group names
   * `period` or `recorder` nor a filter, one of a field too, names `recorder`.
   */
  time?: {
    /** `turnoversByPeriod` of the register. */
    table: RuntimeRegister["virtualTables"][number]
    periodicity: TurnoverPeriodicity
    /** The finest step of the groups by `period`. */
    step?: ReportPeriodStep
  }
}

/** The crossing of two chains of a part. */
export function reportCrossing(
  resolved: Omit<ResolvedReport, "parts">,
  { rows, cols, ...part }: ReportPart,
  row: ReportChain,
  col: ReportChain
): ReportCrossing {
  const { register, settings } = resolved
  const [rowGroups, colGroups] = [row.levels.flat(), col.levels.flat()]
  const groups = [...rowGroups, ...colGroups]
  // За відкритого кінця місяці йдуть до останнього руху, тож ланцюги, що мають
  // спільний місяць, мусять читати той самий перелік рухів: з місячних підсумків
  // рух, погашений за повним ключем, зникає. У таблиці спільні її колонки, а в
  // рядках — місяць, усередині якого кілька сусідів.
  const isOpen = !("named" in settings.period) && settings.period.to === null
  const period = row.node.slice(
    0,
    row.levels.findIndex((level) =>
      level.some(({ step }) => step !== undefined)
    ) + 1
  )
  const beside =
    colGroups.length > 0
      ? [...rows.nodes, ...cols.nodes]
      : period.length > 0 &&
          rows.chains.some((one) => one !== row && isWithin(one.node, period))
        ? rows.nodes.filter(({ node }) => isWithin(node, period))
        : []
  const sharesPeriods = part.balance && isOpen && beside.length > 0
  const read = sharesPeriods
    ? [...groups, ...beside.flatMap((one) => one.groups)]
    : groups
  const isRecorder = (field: string) =>
    reportStandardFieldOf(field) === "recorder"
  const byRecorder =
    read.some(({ field }) => isRecorder(field)) ||
    part.filters.some(({ where }) => filterFields(where).some(isRecorder)) ||
    groups.some(
      ({ where }) =>
        where !== undefined &&
        filterFields(where).includes(recorderColumns(resolved).attribute)
    )
  const step = finestPeriodStep(groups)
  const periodicity = byRecorder ? "recorder" : finestPeriodStep(read)
  return {
    ...resolved,
    ...part,
    ...{ groups, rowGroups: rowGroups.length, chains: { row, col } },
    sharesPeriods,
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

/** The document and its moment in the rows of `turnoversByPeriod`. */
export function recorderColumns({
  register,
}: Pick<ResolvedReport, "register">): LevelsRecorder {
  const table = register.virtualTables.find(
    (t) => t.kind === "turnoversByPeriod"
  )!
  // За `id`: ім'я колонки міняє стиль імен проєкту.
  const column = (logicalName: string) => {
    const id = standardElementId(register.id, { logicalName })
    return table.columns.find((c) => c.id === id)!
  }
  return {
    attribute: column("recorder").name,
    moment: column("recorderMoment").column,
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

/** Відмова схеми: шлях від кореня запиту й причина межі, без значень. */
function parsed<T>(
  schema: z.ZodType<T>,
  value: unknown,
  at: string[],
  /** Причина, коли сама схема її не каже. */
  reason?: string
): T {
  let result: ReturnType<typeof schema.safeParse>
  try {
    result = schema.safeParse(value)
  } catch {
    // Геттер, що кидає, чи відкликаний `Proxy` у запиті.
    return invalid(at.length === 0 ? undefined : at.join("."))
  }
  if (result.success) return result.data
  const path = [...at, ...(decidingIssue(result.error)?.path ?? [])]
  return invalid(
    path.length === 0 ? undefined : path.map(String).join("."),
    issueReason(result.error) ?? reason
  )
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
  filters: readonly { where: Filter }[],
  sortLanguage: string
): { having?: ReportHaving } {
  if (filters.length === 0) return {}
  const trees = filters.map(({ where }) => where)
  const where = trees.length === 1 ? trees[0]! : { and: trees }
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

/**
 * Поля через посилання: об'єкти на шляху й реквізит, який поле бере. Поле з коду —
 * лише назване: чисел без нього воно не міняє.
 */
function throughOf(
  { objects }: RuntimeCatalog,
  { fields: declared }: RuntimeReport,
  fields: ReportFields<RuntimeAttribute>,
  settings: ReportRequestSettings
): LevelsThrough[] {
  const refs = new Set([
    ...declared.flatMap((field) => ("computed" in field ? [] : [field.id])),
    ...reportNamedRefs(settings),
  ])
  const stepOf = (id: string, columns?: string[]) => {
    const object = objects.find((o) => o.id === id)!
    const { key } = object
    return { table: tableOf(object), key, columns: columns ?? [key] }
  }
  return [...refs].flatMap((ref) => {
    // Показник шляху не має.
    const path = fields.path(ref)
    if ("refused" in path) return []
    const { root, steps } = "of" in path ? path.of : path
    const taken = steps.map(({ object, attribute }) =>
      stepOf(object, columnsOf(attribute))
    )
    const attribute = fields.get(ref)!
    if (!("of" in path))
      return taken.length === 0
        ? []
        : [{ attribute, dimension: root.column, steps: taken }]
    // Останній крок — рядок самого об'єкта: код питають лише про видимі.
    const { object } = (steps.at(-1)?.attribute ?? root).ref!
    return [
      {
        ...{ attribute, dimension: root.column },
        steps: [...taken, stepOf(object)],
        computed: {},
      },
    ]
  })
}

/**
 * Поля з коду, які діють у запиті, кожне раз. Місця дає один обхід, спільний із
 * межею й вікном; спільний порядок у частині зі своїм не діє.
 */
function computedOf(
  report: RuntimeReport,
  settings: ReportRequestSettings
): ReportComputedField[] {
  const places = reportComputedPlaces(settings, reportIsComputed(report))
  const partsOf = ([head, index]: readonly PropertyKey[]) =>
    head === "parts"
      ? [Number(index)]
      : settings.parts.flatMap((part, p) =>
          head === "order" && part.order !== undefined ? [] : [p]
        )
  return [...new Set(places.map(({ ref }) => ref))].flatMap((id) => {
    const own = places.filter(({ ref }) => ref === id)
    const parts = [...new Set(own.flatMap(({ path }) => partsOf(path)))]
    const first = own.find(({ path }) => partsOf(path).length > 0)
    const field = report.fields.find((one) => one.id === id)!
    if (first === undefined || !("computed" in field)) return []
    const { name, computed } = field
    const path = ["settings", ...first.path].join(".")
    return [{ ...{ id, name, path, parts }, of: computed.of }]
  })
}

/** Чому шлях, який називає місце `at`, не веде до поля; інше — не шлях. */
function pathReason(
  settings: ReportRequestSettings,
  at: readonly PropertyKey[],
  fields: ReportFields<RuntimeAttribute>
): string | undefined {
  if (!["field", "attribute", "by"].includes(String(at.at(-1)))) return
  const ref = at.reduce<unknown>(
    (value, key) => (value as Record<PropertyKey, unknown>)[key],
    settings
  ) as string
  return reportPathNames(ref).length > 1 && !fields.has(ref)
    ? LIMIT_REASONS.reportPath
    : undefined
}

function resolve(
  catalog: RuntimeCatalog,
  report: RuntimeReport,
  input: unknown
): ResolvedReport {
  // Канонічна форма зводить два імені одного поля в одне, і повтор стає видно.
  const settings = parsed(
    reportRequestSettingsSchema,
    canonicalReportSettings(
      report,
      parsed(reportRequestSettingsSchema, input, ["settings"])
    ),
    ["settings"],
    LIMIT_REASONS.reportSameField
  )
  // Джерело одне до Р4б; регістр і функцію гарантує схема каталогу.
  const source = report.sources[0]!
  const register = catalog.registers!.find((r) => r.id === source.register)!
  const table = register.virtualTables.find(
    (t) => t.kind === source.virtualTable
  )!

  const fields = reportFields(report, register, catalog.objects)
  const available = reportRecorderInCatalog(catalog, register)
  const [refused] = reportSettingsRefusals(report, settings, {
    ...{ columns: fields, recorderAvailable: available },
    sortLanguage: catalog.sortLanguage,
  })
  if (refused !== undefined)
    invalid(
      ["settings", ...refused.path].join("."),
      refused.reason ?? pathReason(settings, refused.path, fields)
    )
  const facts = reportMeasureFacts(report)
  const columns = available
    ? fields
    : reportFieldsWithout(
        fields,
        standardElementId(report.id, { logicalName: "recorder" })
      )

  const nameOf = (field: string) => columns.get(field)!.name
  const groupsOf = (own: ReportNode): ReportGroup[] => {
    const where = whereOf(
      reportFilterSides(own.filters, facts.isMeasure).fields.map(
        (filter) => filter.where
      ),
      nameOf
    )
    // Відбір — на першому полі: ознака ріже ключі від свого поля вглиб, тож на
    // другому рядок, що не пройшов, лишив би в межі ключ першого.
    return reportNodeFields(own).map(({ field, step }, i) => ({
      ...{ field, attribute: nameOf(field) },
      ...(step === undefined ? {} : { step }),
      ...(where === undefined || i > 0 ? {} : { where }),
    }))
  }
  const sideOf = (p: number, side: "rows" | "cols"): ReportSide => {
    const places = reportNodes(settings.parts[p]![side])
    return {
      nodes: places.map(({ node, chain }) => {
        const own = chain.at(-1)!
        const at = side === "rows" ? ([node] as const) : ([[], node] as const)
        const { fields: filters, measures: having } = reportFilterSides(
          own.filters,
          facts.isMeasure
        )
        return {
          node,
          groups: groupsOf(own),
          order: reportPlace(settings, p, ...at).order,
          filters,
          ...havingOf(having, catalog.sortLanguage),
        }
      }),
      chains:
        places.length === 0
          ? [{ node: [], levels: [] }]
          : places
              .filter(({ isLeaf }) => isLeaf)
              .map(({ node, chain }) => ({
                node,
                levels: chain.map(groupsOf),
              })),
    }
  }
  const { recorder } = reportStandardColumns(register)
  /** Відбори за полями: умова над реквізитами й документ, який вони тримають. */
  const conditionsOf = (
    filters: ReportPart["filters"]
  ): Pick<ReportPart, "where" | "document"> => {
    const where = whereOf(
      filters.map((filter) => filter.where),
      nameOf
    )
    const { document, rest } = reportDocumentFilter(
      filters,
      reportStandardFieldOf
    )
    const restWhere = whereOf(rest, nameOf)
    return {
      ...(document === undefined
        ? {}
        : {
            document: {
              type: document.type,
              label: recorder.pair!.targets.find(
                ({ object }) =>
                  `${object.kind}.${object.name}` === document.type
              )!.label,
              id: document.id,
              ...(restWhere === undefined ? {} : { rest: restWhere }),
            },
          }),
      ...(where === undefined ? {} : { where }),
    }
  }
  const parts = settings.parts.map((_, p): ReportPart => {
    const place = reportPlace(settings, p)
    const acting = reportActingMeasures(settings, p, facts.isMeasure)
    const named = [...place.measures, ...acting]
    const needed = measureClosure(named, facts.componentsOf)
    // Раз для всіх читачів: далі відбір за показником судить лише готові рядки.
    const { fields: filters, measures: having } = reportFilterSides(
      place.filters,
      facts.isMeasure
    )
    return {
      rows: sideOf(p, "rows"),
      cols: sideOf(p, "cols"),
      shown: place.measures,
      measures: report.measures.filter((m) => needed.has(m.id)),
      balance: reportNeedsBalance(named, facts),
      ...{ filters, acting },
      ...havingOf(having, catalog.sortLanguage),
      ...conditionsOf(filters),
    }
  })

  return {
    report,
    source,
    register,
    table,
    settings,
    parts,
    columns,
    through: throughOf(catalog, report, columns, settings),
    computed: computedOf(report, settings),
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
