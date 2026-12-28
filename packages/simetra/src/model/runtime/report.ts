import { z } from "zod"
import { parseStandardElementId } from "../schemas/element-id"
import { metadataRefSchema } from "../schemas/metadata-ref"
import { LIMIT_REASONS } from "./errors"
import { periodSelectionSchema } from "./period-selection"
import {
  FILTER_DEPTH_MAX,
  FILTER_NODES_MAX,
  FILTER_OPERATORS,
  GROUP_BY_MAX,
  ORDER_BY_MAX,
  SUM_MAX,
  conditionTreeSchema,
  filterConditionSchema,
  filterWithinLimits,
  type Filter,
} from "./read"

/**
 * Pairs of a row and a column that the data gives to one report, all its parts
 * together and the totals of every level among them; in a list every row is a
 * pair. Past it the report is refused with `too-many-groups`, never cut.
 */
export const REPORT_ROWS_MAX = 10_000

/**
 * Columns of one part: chains of its blocks of columns, totals among them, by
 * the measures it shows. Past it the refusal is the same.
 */
export const REPORT_COLUMNS_MAX = 100

/**
 * Cells of one report, rows by columns of all its parts: a table with few pairs
 * may still have many empty cells. Past it the refusal is the same.
 */
export const REPORT_CELLS_MAX = 100_000

/** Decimal places a derived measure may declare in `scale`. */
export const REPORT_SCALE_MAX = 30

/** Parts of one report, a list or a table each. */
export const REPORT_PARTS_MAX = 4

/** Blocks of rows, and as many blocks of columns, of one part. */
export const REPORT_BLOCKS_MAX = 4

/** What a group by `period` may be cut into. */
// Від найдрібнішого: порядок читає `finestPeriodStep`.
export const REPORT_PERIOD_STEPS = ["day", "month", "quarter", "year"] as const

export type ReportPeriodStep = (typeof REPORT_PERIOD_STEPS)[number]

/**
 * Fields every report has without declaring them: the register gives them, not
 * the author. Their `id` is `standardElementId(<report id>, <name>)`.
 */
export const REPORT_STANDARD_FIELDS = ["period", "recorder"] as const

export type ReportStandardField = (typeof REPORT_STANDARD_FIELDS)[number]

/**
 * The version of the form of the settings and of the result; it goes into
 * `readHash`. Raise it when a change of `reportSettingsSchema` or
 * `reportResultSchema` makes an open tab of the previous deployment wrong.
 */
// Без неї звіт, чиє оголошення не змінилось, мав би той самий хеш, і стара
// вкладка дістала б `invalid` замість `stale-client`.
export const REPORT_FORM_VERSION = 3

type Path = (string | number)[]

/** Кожне значення — один раз: відмова на кожному повторі, за шляхом `at(i)`. */
function refineOnce(
  values: readonly string[],
  ctx: z.RefinementCtx,
  at: (index: number) => Path
): void {
  const seen = new Set<string>()
  values.forEach((name, i) => {
    if (seen.has(name)) {
      ctx.addIssue({
        code: "custom",
        path: at(i),
        message: `repeated member "${name}"`,
        params: { rule: "report.duplicate", name },
      })
    }
    seen.add(name)
  })
}

function refineLimit(
  length: number,
  max: number,
  what: string,
  ctx: z.RefinementCtx
): void {
  if (length > max) {
    ctx.addIssue({
      code: "custom",
      message: `a report takes at most ${max} ${what}`,
      params: { rule: "report.limits" },
    })
  }
}

interface FoundLeaf {
  path: Path
  leaf: Record<string, unknown>
}

/**
 * Листи сирого дерева умови, на які `bad` називає член, зі шляхом до нього;
 * `tree` уже в межах глибини й вузлів, а форму його ще не перевірено.
 */
function badLeaves(
  tree: unknown,
  at: Path,
  bad: (leaf: Record<string, unknown>) => string | undefined
): FoundLeaf[] {
  if (typeof tree !== "object" || tree === null) return []
  const node = tree as Record<string, unknown>
  const nested = (["and", "or"] as const).flatMap((key) => {
    const children = node[key]
    return Array.isArray(children)
      ? children.flatMap((child, i) => badLeaves(child, [...at, key, i], bad))
      : []
  })
  if ("not" in node) nested.push(...badLeaves(node.not, [...at, "not"], bad))
  const member = bad(node)
  if (member !== undefined) nested.push({ path: [...at, member], leaf: node })
  return nested
}

// Вузол без `op` — не лист із хибним оператором: його судить форма дерева.
const unknownOperator = (leaf: Record<string, unknown>) =>
  "op" in leaf && !(FILTER_OPERATORS as readonly unknown[]).includes(leaf.op)
    ? "op"
    : undefined

/** Показники, з яких рахуються `ids`, разом із ними самими. */
export function measureClosure(
  ids: readonly string[],
  componentsOf: (id: string) => readonly string[]
): Set<string> {
  const seen = new Set<string>()
  const queue = [...ids]
  while (queue.length > 0) {
    const id = queue.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    queue.push(...componentsOf(id))
  }
  return seen
}

/**
 * Межа різних агрегатів разом зі складниками формул (спека звітів §5.3): одне
 * правило для компілятора й запиту. `aggregateOf` — трійка «джерело, ресурс,
 * значення»; похідний і невідомий показник її не мають.
 */
export function withinAggregateLimit(
  ids: readonly string[],
  componentsOf: (id: string) => readonly string[],
  aggregateOf: (id: string) => readonly string[] | undefined
): boolean {
  const aggregates = new Set<string>()
  for (const id of measureClosure(ids, componentsOf)) {
    const aggregate = aggregateOf(id)
    if (aggregate !== undefined) aggregates.add(JSON.stringify(aggregate))
  }
  return aggregates.size <= SUM_MAX
}

/** How the settings name what they use: by name in a file, by `id` elsewhere. */
export interface ReportNaming {
  field: z.ZodType<string>
  measure: z.ZodType<string>
  /** A field or a measure: a member of `order` and a rule of `format`. */
  member: z.ZodType<string>
  /** The standard field a reference names. */
  standardOf: (ref: string) => ReportStandardField | undefined
}

/** The standard field a name of a metadata file means. */
export const reportStandardFieldNamed = (
  name: string
): ReportStandardField | undefined =>
  REPORT_STANDARD_FIELDS.find((field) => field === name)

/** The settings of a metadata file name fields and measures by name. */
export const reportNamingByName = (name: z.ZodType<string>): ReportNaming => ({
  field: name,
  measure: name,
  member: name,
  standardOf: reportStandardFieldNamed,
})

/** The standard field an `id` names, of whatever report. */
export const reportStandardFieldOf = (
  id: string
): ReportStandardField | undefined =>
  reportStandardFieldNamed(parseStandardElementId(id)?.name ?? "")

/** `id` of a field: a declared one or `<report id>#period`, `#recorder`. */
const fieldIdSchema = z.union([
  z.guid(),
  z.string().refine((id) => reportStandardFieldOf(id) !== undefined, {
    message:
      "not the id of a report field: the UUID of a declared field, or <report id>#period or <report id>#recorder",
  }),
])

export const REPORT_NAMING_BY_ID: ReportNaming = {
  field: fieldIdSchema,
  measure: z.guid(),
  member: fieldIdSchema,
  standardOf: reportStandardFieldOf,
}

interface Group {
  field: string
  step?: string
}

/** The key of a group: "year, then month" are different groups of one field. */
export const reportGroupKey = ({ field, step }: Group): string =>
  JSON.stringify([field, step])

/**
 * Групи частини. Блоки — сусіди: у групування разом ідуть лише блок рядків і
 * блок колонок, тож межа й повтор судяться на кожному їх перетині. Викликач
 * уже обмежив кількість блоків.
 */
function refineGroups(
  part: { rows: { groups: Group[] }[]; cols?: { groups: Group[] }[] },
  at: Path,
  standardOf: ReportNaming["standardOf"],
  ctx: z.RefinementCtx
): void {
  const refuse = (
    path: Path,
    rule: string,
    message: string,
    params: object = {}
  ) =>
    ctx.addIssue({
      code: "custom",
      path: [...at, ...path],
      message,
      params: { rule, ...params },
    })
  const sides = (["rows", "cols"] as const).map((side) =>
    (part[side] ?? []).map(({ groups }, b) => {
      if (groups.length > GROUP_BY_MAX) {
        refuse(
          [side, b, "groups"],
          "report.limits",
          `a block takes at most ${GROUP_BY_MAX} groups`
        )
        return undefined
      }
      groups.forEach(({ field, step }, g) => {
        const period = standardOf(field) === "period"
        if (period === (step !== undefined)) return
        refuse(
          [side, b, "groups", g, "step"],
          "report.period-step",
          period
            ? `a group by period names its step: ${REPORT_PERIOD_STEPS.join(", ")}`
            : "only a group by period has a step"
        )
      })
      const keys = groups.map(reportGroupKey)
      keys.forEach((key, g) => {
        if (keys.indexOf(key) === g) return
        const name = groups[g]!.field
        refuse(
          [side, b, "groups", g, "field"],
          "report.duplicate",
          `repeated member "${name}"`,
          { name }
        )
      })
      return { groups, keys }
    })
  )
  const [rows, cols] = sides as [(typeof sides)[number], (typeof sides)[number]]
  rows.forEach((row, r) => {
    cols.forEach((col, c) => {
      if (row === undefined || col === undefined) return
      const blocks = `rows[${r}] × cols[${c}]`
      col.keys.forEach((key, g) => {
        if (!row.keys.includes(key)) return
        const name = col.groups[g]!.field
        refuse(
          ["cols", c, "groups", g, "field"],
          "report.duplicate",
          `member "${name}" is repeated in ${blocks}`,
          { name, blocks }
        )
      })
      if (row.keys.length + col.keys.length > GROUP_BY_MAX) {
        refuse(
          ["cols", c, "groups"],
          "report.limits",
          `${blocks} take at most ${GROUP_BY_MAX} groups together`,
          { blocks }
        )
      }
    })
  })
}

function refineSome(length: number, what: string, ctx: z.RefinementCtx): void {
  if (length > 0) return
  ctx.addIssue({
    code: "custom",
    message: `${what} is empty`,
    params: { rule: "report.part-empty" },
  })
}

/**
 * The body that a declared variant and the settings of a request share; they
 * differ only in how they name a field or a measure (`naming`).
 */
// Одна форма (спека звітів §5.3), тож межі живуть один раз.
export function reportBodyShape(naming: ReportNaming) {
  const group = z.strictObject({
    field: naming.field,
    step: z.enum(REPORT_PERIOD_STEPS).optional().meta({
      description: "Only of a group by `period`, required there.",
    }),
  })
  const measures = z.array(naming.measure).superRefine((list, ctx) => {
    if (list.length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "a report shows at least one measure",
        params: { rule: "report.variant-empty" },
      })
    }
    refineLimit(list.length, SUM_MAX, "measures", ctx)
    refineOnce(list, ctx, (i) => [i])
  })
  const rows = z
    .array(z.strictObject({ groups: z.array(group) }))
    .superRefine((blocks, ctx) => {
      refineSome(blocks.length, "the list of blocks of rows", ctx)
      refineLimit(blocks.length, REPORT_BLOCKS_MAX, "blocks of rows", ctx)
    })
  const cols = z
    .array(
      z.strictObject({
        groups: z
          .array(group)
          .superRefine((groups, ctx) =>
            refineSome(groups.length, "a block of columns", ctx)
          ),
      })
    )
    .superRefine((blocks, ctx) => {
      refineSome(blocks.length, "the list of blocks of columns", ctx)
      refineLimit(blocks.length, REPORT_BLOCKS_MAX, "blocks of columns", ctx)
    })
  const parts = z
    .array(
      z.strictObject({
        rows,
        cols: cols.optional().meta({
          description: "Blocks of columns; without them the part is a list.",
        }),
        measures: measures.optional().meta({
          description: "Measures of this part instead of the shared ones.",
        }),
      })
    )
    .superRefine((list, ctx) => {
      refineSome(list.length, "the list of parts", ctx)
      refineLimit(list.length, REPORT_PARTS_MAX, "parts", ctx)
      // Понад межу перетинів не рахуємо: їх N², і великий запит вичерпав би
      // пам'ять сервера ще до суду прав. Відмову за межею вже дано.
      if (list.length > REPORT_PARTS_MAX) return
      list.forEach((part, p) => {
        const { rows, cols = [] } = part
        if (Math.max(rows.length, cols.length) > REPORT_BLOCKS_MAX) return
        refineGroups(part, [p], naming.standardOf, ctx)
      })
    })

  // Відбори з'єднує «і», тож межі дерева рахуються з їхнього з'єднання, а не з
  // кожного окремо; перевірка йде до рекурсивного розбору Zod.
  const filters = z.preprocess(
    (value, ctx) => {
      if (!Array.isArray(value)) return value
      const trees: unknown[] = value.map((filter: unknown) =>
        typeof filter === "object" && filter !== null && "where" in filter
          ? filter.where
          : undefined
      )
      if (
        trees.length > 0 &&
        !filterWithinLimits(trees.length === 1 ? trees[0] : { and: trees })
      ) {
        ctx.addIssue({
          code: "custom",
          message: `filters exceed ${FILTER_DEPTH_MAX} levels or ${FILTER_NODES_MAX} nodes together`,
          params: { rule: "condition.limits" },
        })
      } else {
        // Суворий union листа на невідомому операторі дає «Invalid input» на
        // корені `where`; відмова тут називає сам лист.
        trees.forEach((tree, i) => {
          for (const { path } of badLeaves(
            tree,
            [i, "where"],
            unknownOperator
          )) {
            ctx.addIssue({
              code: "custom",
              path,
              message: "unknown operator of a condition",
              params: { rule: "condition.operator-unknown" },
            })
          }
          // Період звіту один: відбір за ним для залишку був би відсівом рухів.
          for (const { path } of badLeaves(tree, [i, "where"], (leaf) =>
            typeof leaf.attribute === "string" &&
            naming.standardOf(leaf.attribute) === "period"
              ? "attribute"
              : undefined
          )) {
            ctx.addIssue({
              code: "custom",
              path,
              message: "a filter does not name period: narrow `period` itself",
              params: { rule: "report.filter-period" },
            })
          }
        })
      }
      return value
    },
    z.array(
      z.strictObject({
        where: conditionTreeSchema(filterConditionSchema(naming.field)),
      })
    )
  )

  const order = z
    .array(
      z.strictObject({ by: naming.member, direction: z.enum(["asc", "desc"]) })
    )
    .superRefine((list, ctx) => {
      refineLimit(list.length, ORDER_BY_MAX, "order members", ctx)
      refineOnce(
        list.map((item) => item.by),
        ctx,
        (i) => [i, "by"]
      )
    })

  return {
    period: periodSelectionSchema,
    parts,
    measures,
    filters: filters.optional(),
    order: order.optional(),
  }
}

/** Colours of the levels of groups on the sheet. */
export const REPORT_PALETTES = [
  "blue",
  "mixed",
  "green",
  "warm",
  "none",
] as const
/** Groups of rows as steps of one column, or each in a column of its own. */
export const REPORT_LAYOUTS = ["steps", "columns"] as const
/** Where the grand total stands. */
export const REPORT_TOTALS = ["bottom", "top"] as const
/** `red` and `green` colour the cell, `highlight` the whole row. */
export const REPORT_STYLES = ["red", "green", "highlight"] as const
/** Where the quick settings of the report stand; the first is the default. */
export const REPORT_QUICK_SETTINGS = ["panel", "strip"] as const

/**
 * How a declared variant looks. Only the client reads it: it is not a part of
 * the settings of a request, of `readHash` and of what an agent is told.
 */
export function reportLookShape(naming: ReportNaming) {
  return {
    screen: z
      .array(naming.field)
      .superRefine((list, ctx) => {
        refineOnce(list, ctx, (i) => [i])
        list.forEach((field, i) => {
          if (naming.standardOf(field) !== "period") return
          ctx.addIssue({
            code: "custom",
            path: [i],
            message: "period always stands among the quick settings",
            params: { rule: "report.filter-period" },
          })
        })
      })
      .meta({
        description:
          "Fields whose filters stand among the quick settings, in this order. The start value is the filter with one condition on the field.",
      }),
    view: z.strictObject({
      palette: z.enum(REPORT_PALETTES),
      layout: z.enum(REPORT_LAYOUTS),
      total: z.enum(REPORT_TOTALS),
    }),
    format: z
      .array(
        z.strictObject({
          when: filterConditionSchema(naming.member),
          style: z.enum(REPORT_STYLES),
        })
      )
      .meta({
        description:
          "Rules of look: a condition on a measure or a field, and the style it gives. The last rule that holds wins.",
      }),
  }
}

/** What the rules shared by a variant and a request read of the settings. */
export interface ReportBody {
  parts: {
    rows: { groups: Group[] }[]
    cols?: { groups: Group[] }[] | undefined
    measures?: string[] | undefined
  }[]
  filters?: { where: unknown }[] | undefined
  order?: { by: string }[] | undefined
  screen?: string[] | undefined
  format?: { when: { attribute: string } }[] | undefined
}

/** A place of the settings that names a standard field. */
export interface ReportStandardPlace {
  path: Path
  /** How the settings name the field: by name in a file, by `id` elsewhere. */
  ref: string
  standard: ReportStandardField
}

/** Every place of valid settings that names `period` or `recorder`. */
export function reportStandardPlaces(
  body: ReportBody,
  standardOf: ReportNaming["standardOf"]
): ReportStandardPlace[] {
  const found: ReportStandardPlace[] = []
  const field = (ref: string, path: Path) => {
    const standard = standardOf(ref)
    if (standard !== undefined) found.push({ path, ref, standard })
  }
  body.parts.forEach((part, p) => {
    for (const side of ["rows", "cols"] as const) {
      part[side]?.forEach(({ groups }, b) =>
        groups.forEach((group, g) =>
          field(group.field, ["parts", p, side, b, "groups", g, "field"])
        )
      )
    }
  })
  body.filters?.forEach(({ where }, i) => {
    const named = badLeaves(where, ["filters", i, "where"], (leaf) =>
      typeof leaf.attribute === "string" ? "attribute" : undefined
    )
    for (const { path, leaf } of named) field(leaf.attribute as string, path)
  })
  body.order?.forEach(({ by }, i) => field(by, ["order", i, "by"]))
  body.screen?.forEach((ref, i) => field(ref, ["screen", i]))
  body.format?.forEach(({ when }, i) =>
    field(when.attribute, ["format", i, "when", "attribute"])
  )
  return found
}

/** The fields and measures of the conditions of a filter, each as many times as it stands there. */
export const filterFields = (node: Filter): string[] =>
  "and" in node
    ? node.and.flatMap(filterFields)
    : "or" in node
      ? node.or.flatMap(filterFields)
      : "not" in node
        ? filterFields(node.not)
        : [node.attribute]

/** The filters of a report by what they name; a mixed one stands in neither. */
export interface ReportFilterSides {
  /** Hold before the numbers are counted: they say which movements count. */
  fields: { where: Filter }[]
  /** Hold after: they say which rows of the counted numbers are shown. */
  measures: { where: Filter }[]
  /** Places in the list of the filters that name both. */
  mixed: number[]
}

/**
 * Splits the filters of a report into those by fields and those by measures.
 * Whatever is not a measure is a field.
 */
export function reportFilterSides(
  filters: readonly { where: unknown }[] | undefined,
  isMeasure: (ref: string) => boolean
): ReportFilterSides {
  const sides: ReportFilterSides = { fields: [], measures: [], mixed: [] }
  filters?.forEach((filter, i) => {
    const where = filter.where as Filter
    const named = filterFields(where).map(isMeasure)
    if (!named.includes(true)) sides.fields.push({ where })
    else if (!named.includes(false)) sides.measures.push({ where })
    else sides.mixed.push(i)
  })
  return sides
}

/**
 * The measures that order a report or filter it: every part counts them,
 * whether it shows them or not.
 */
export const actingMeasures = (
  { order = [], filters = [] }: Pick<ReportBody, "order" | "filters">,
  isMeasure: (ref: string) => boolean
): string[] => [
  ...new Set(
    [
      ...order.map(({ by }) => by),
      ...filters.flatMap(({ where }) => filterFields(where as Filter)),
    ].filter(isMeasure)
  ),
]

/** What the measures of a report are computed from, in the same naming. */
export interface ReportMeasureFacts {
  /** Whether the reference is a measure of the report. */
  isMeasure: (ref: string) => boolean
  /** Measures the formula names; none for an aggregate and for a field. */
  componentsOf: (ref: string) => readonly string[]
  /** `value` of an aggregate; `undefined` for anything else. */
  valueOf: (ref: string) => string | undefined
}

/**
 * Whether any of the measures, or a component of one, is a balance: `opening`
 * or `closing`.
 */
export function reportNeedsBalance(
  refs: readonly string[],
  { componentsOf, valueOf }: ReportMeasureFacts
): boolean {
  return [...measureClosure(refs, componentsOf)].some((ref) => {
    const value = valueOf(ref)
    return value === "opening" || value === "closing"
  })
}

/** A document as a filter names it: `type` is `<kind>.<name>`. */
export interface ReportDocument {
  type: string
  id: string
}

/** What the filters of a report say about its document. */
export interface ReportDocumentFilter {
  /** The one document that every condition on `recorder` holds; its `id` in lower case. */
  document?: ReportDocument
  /** The filters without the conditions on `document`; without it — all of them. */
  rest: Filter[]
  /** Paths of the conditions on `recorder` that do not hold one document. */
  loose: Path[]
}

// Хибне значення не документ і не відмова: його судить тип поля.
function documentOf(value: unknown): ReportDocument | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const { type, id } = value as Record<string, unknown>
  return typeof type === "string" && typeof id === "string"
    ? { type, id: id.toLowerCase() }
    : undefined
}

/**
 * Splits the filters into the one document they hold and the rest. Only `eq`
 * joined by "and" holds a document, several of the same one among them.
 */
export function reportDocumentFilter(
  filters: readonly { where: unknown }[] | undefined,
  standardOf: ReportNaming["standardOf"]
): ReportDocumentFilter {
  const loose: Path[] = []
  let document: ReportDocument | undefined
  const isRecorder = (leaf: Record<string, unknown>) =>
    typeof leaf.attribute === "string" &&
    standardOf(leaf.attribute) === "recorder"
      ? "attribute"
      : undefined
  /** Вузол без умов на документ; порожнього `and` форма дерева не має. */
  const without = (node: Filter, at: Path): Filter | undefined => {
    if ("and" in node) {
      const and = node.and.flatMap(
        (child, i) => without(child, [...at, "and", i]) ?? []
      )
      return and.length === 0 ? undefined : { and }
    }
    if ("or" in node || "not" in node) {
      loose.push(...badLeaves(node, at, isRecorder).map(({ path }) => path))
      return node
    }
    if (standardOf(node.attribute) !== "recorder") return node
    const own = node.op === "eq" ? documentOf(node.value) : undefined
    if (node.op === "eq" && own === undefined) return node
    if (
      own === undefined ||
      (document !== undefined &&
        (document.type !== own.type || document.id !== own.id))
    ) {
      loose.push([...at, "attribute"])
      return node
    }
    document = own
    return undefined
  }
  const trees = (filters ?? []).map(({ where }) => where as Filter)
  const rest = trees.flatMap(
    (tree, i) => without(tree, ["filters", i, "where"]) ?? []
  )
  return document === undefined || loose.length > 0
    ? { rest: trees, loose }
    : { document, rest, loose }
}

/** Why a report cannot answer settings of a valid form. */
export type ReportRefusalReason =
  | typeof LIMIT_REASONS.reportRecorderUnavailable
  | typeof LIMIT_REASONS.reportRecorderBalance
  | typeof LIMIT_REASONS.reportBlocksBalance
  | typeof LIMIT_REASONS.reportFilterMixed

/**
 * Members of valid settings that ask what the report cannot answer: a filter by
 * fields and measures at once, `recorder` where it is not available, a balance
 * held to no one document, and a balance by periods of rows across several
 * blocks of columns; each with its path. The compiler and the request refuse by
 * this one list.
 */
export function refusedReportSettings(
  body: ReportBody & { measures: string[] },
  standardOf: ReportNaming["standardOf"],
  recorderAvailable: boolean,
  measures: ReportMeasureFacts
): { path: Path; refusal: ReportRefusalReason }[] {
  const { mixed } = reportFilterSides(body.filters, measures.isMeasure)
  if (mixed.length > 0)
    return mixed.map((i) => ({
      path: ["filters", i, "where"],
      refusal: LIMIT_REASONS.reportFilterMixed,
    }))
  if (!recorderAvailable) {
    const named = reportStandardPlaces(body, standardOf).filter(
      ({ standard }) => standard === "recorder"
    )
    if (named.length > 0)
      return named.map(({ path }) => ({
        path,
        refusal: LIMIT_REASONS.reportRecorderUnavailable,
      }))
  }
  const acting = actingMeasures(body, measures.isMeasure)
  const balanced = body.parts.map((part) =>
    reportNeedsBalance(
      [...(part.measures ?? body.measures), ...acting],
      measures
    )
  )
  if (!balanced.includes(true)) return []
  return [
    ...reportDocumentFilter(body.filters, standardOf).loose.map((path) => ({
      path,
      refusal: LIMIT_REASONS.reportRecorderBalance,
    })),
    // Рядок періоду показує рух у СВОЄМУ блоці колонок. Рухи, що звелися до
    // нуля лише в одному з них, лишили б там порожнечу замість залишку.
    ...body.parts.flatMap(({ rows, cols = [] }, p) =>
      balanced[p] === true &&
      cols.length > 1 &&
      rows.some(({ groups }) =>
        groups.some(({ field }) => standardOf(field) === "period")
      )
        ? [
            {
              path: ["parts", p, "cols", 1],
              refusal: LIMIT_REASONS.reportBlocksBalance,
            },
          ]
        : []
    ),
  ]
}

/** The finest step of the groups by `period`; `undefined` — none of them. */
export const finestPeriodStep = (
  groups: readonly { step?: ReportPeriodStep | undefined }[]
): ReportPeriodStep | undefined =>
  REPORT_PERIOD_STEPS.find((step) => groups.some((g) => g.step === step))

/**
 * Fields that the filters hold to one value: `eq`, `isNull` and `in` with one
 * value, joined by "and" only. A number narrowed to one value of a field is
 * the number of that group, so `onlyBy` counts such a field as present.
 */
// Не `conditionLeaves`: той заходить і в `or`, і в `not`, де лист не закріплює.
export function reportHeldFields(
  filters: readonly { where: unknown }[] | undefined
): Set<string> {
  const held = new Set<string>()
  const visit = (node: Filter): void => {
    if ("and" in node) return node.and.forEach(visit)
    if ("or" in node || "not" in node) return
    const { attribute, op, value } = node
    if (
      op === "eq" ||
      op === "isNull" ||
      (op === "in" && Array.isArray(value) && value.length === 1)
    ) {
      held.add(attribute)
    }
  }
  filters?.forEach(({ where }) => visit(where as Filter))
  return held
}

/**
 * Settings of one report request: the shape of a declared variant where every
 * reference is the `id` of a field or a measure. `variant` is the `id` of the
 * declared variant the settings started from.
 */
export const reportSettingsSchema = z.strictObject({
  variant: z.guid(),
  ...reportBodyShape(REPORT_NAMING_BY_ID),
})

export type ReportSettings = z.infer<typeof reportSettingsSchema>

const refValue = {
  ref: metadataRefSchema.nullable(),
  id: z.guid(),
}

const reportKeyValueSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("value"),
    value: z.union([z.string(), z.boolean()]),
  }),
  z.strictObject({
    type: z.literal("ref"),
    ...refValue,
    presentation: z.string().nullable(),
    /**
     * The date of a record whose presentation is its number: a number alone
     * does not tell one document from another. Read with the presentation.
     */
    date: z.string().optional(),
  }),
  z.strictObject({ type: z.literal("hiddenRef"), ...refValue }),
  z.strictObject({ type: z.literal("empty") }),
  /**
   * The field takes an attribute of a row the reader may not see: neither the
   * value nor the row is named, and all such rows are one group.
   */
  z.strictObject({ type: z.literal("noAccess") }),
])

const reportKeyPartSchema = z.strictObject({
  field: fieldIdSchema,
  /** Only of `period`: without it the key would not make a filter. */
  step: z.enum(REPORT_PERIOD_STEPS).optional(),
  value: reportKeyValueSchema,
})

const reportCellSchema = z.union([
  z.strictObject({ value: z.string() }),
  z.strictObject({
    missing: z.enum(["undefined", "notApplicable", "unavailable", "none"]),
  }),
])

const reportAppliedSchema = z.strictObject({
  report: z.guid(),
  readHash: z.string(),
  settings: reportSettingsSchema,
  /** Resolved moments of the period; `to` is included, `null` is open. */
  period: z.strictObject({
    from: z.string().nullable(),
    to: z.string().nullable(),
  }),
  /** Only narrowed sources: a source that is not narrowed is absent. */
  scopes: z.array(
    z.strictObject({ source: z.guid(), ids: z.array(z.guid()).min(1) })
  ),
  formedAt: z.string(),
})

/** The numbers of one part of the settings. */
// `block` — номер блоку в частині: у кожного блоку рядків свій підсумок із
// порожнім ключем, тож за самим ключем їх не розрізнити.
const reportResultPartSchema = z.strictObject({
  columns: z.array(
    z.strictObject({
      id: z.string(),
      block: z.int().nonnegative(),
      measure: z.guid(),
      path: z.array(reportKeyPartSchema),
    })
  ),
  rows: z.array(
    z.strictObject({
      block: z.int().nonnegative(),
      level: z.int().nonnegative(),
      key: z.array(reportKeyPartSchema),
      cells: z.array(reportCellSchema),
    })
  ),
})

/** The result of `runtime.report`; `parts` go as in the settings. */
export const reportResultSchema = z.strictObject({
  applied: reportAppliedSchema,
  parts: z.array(reportResultPartSchema),
})

export type ReportKeyValue = z.infer<typeof reportKeyValueSchema>
export type ReportKeyPart = z.infer<typeof reportKeyPartSchema>
export type ReportCell = z.infer<typeof reportCellSchema>
export type ReportApplied = z.infer<typeof reportAppliedSchema>
export type ReportResultPart = z.infer<typeof reportResultPartSchema>
export type ReportResult = z.infer<typeof reportResultSchema>
