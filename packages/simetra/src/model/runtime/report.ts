import { z } from "zod"
import { elementIdSchema, parseStandardElementId } from "../schemas/element-id"
import { MAX_PHYSICAL_NAME_BYTES } from "../schemas/identity"
import { localizedStringSchema } from "../schemas/localized-string"
import { metadataRefSchema } from "../schemas/metadata-ref"
import { conditionLeaves } from "../kinds/presentation"
import { LIMIT_REASONS } from "./errors"
import { periodSelectionSchema } from "./period-selection"
import {
  FILTER_DEPTH_MAX,
  FILTER_NODES_MAX,
  FILTER_OPERATORS,
  ORDER_BY_MAX,
  SUM_MAX,
  conditionTreeSchema,
  filterConditionSchema,
  filterWithinLimits,
  type ConditionTree,
  type Filter,
  type FilterCondition,
} from "./read"

/**
 * Pairs of a row and a column that the data gives to one report, all its parts
 * together and the totals of every level among them; in a list every row is a
 * pair. Past it the report is refused with `too-many-groups`, never cut.
 */
export const REPORT_ROWS_MAX = 10_000

/**
 * Columns of one part: keys of its columns, totals among them, by the measures
 * it shows. Past it the refusal is the same.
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

/** Leaves of the tree of rows, and as many of the tree of columns, of one part. */
export const REPORT_LEAVES_MAX = 4

/** Different fields computed by code that one report may name. */
export const REPORT_COMPUTED_FIELDS_MAX = 4

/** Fields from the root to a leaf, the rows and the columns of one part together. */
export const REPORT_DEPTH_MAX = 6

/**
 * Pairs of a leaf of rows and a leaf of columns in one report, all its parts
 * together: {@link reportCrossings}. Each is a statement of its own over the
 * register, so the time of a report grows with their number: over large data the
 * time of a read ends such a report before this limit does.
 */
export const REPORT_CROSSINGS_MAX = 16

/** Characters of the title a person gives a part. */
export const REPORT_TITLE_MAX = 200

/** Names of a path to a field: the dimension and the attributes after it. */
export const REPORT_PATH_MAX = 6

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
export const REPORT_FORM_VERSION = 8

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

const UUID_CHARS = 36

/** Characters of the longest reference to a field: a path of standard attributes. */
// Ім'я стандартного реквізиту — колонка бази, тож довше за її межу не буває.
export const REPORT_FIELD_CHARS =
  UUID_CHARS +
  (REPORT_PATH_MAX - 1) * ("/#".length + UUID_CHARS + MAX_PHYSICAL_NAME_BYTES)

/** The names of a path; a declared field and a dimension are paths of one name. */
export const reportPathNames = (ref: string): string[] => ref.split("/")

/** `id` of a declared field, `<report id>#period`, `#recorder` or a path. */
const fieldIdSchema = z
  .string()
  .max(REPORT_FIELD_CHARS)
  .superRefine((ref, ctx) => {
    if (reportStandardFieldOf(ref) !== undefined) return
    const [first, ...rest] = reportPathNames(ref)
    if (rest.length >= REPORT_PATH_MAX) {
      ctx.addIssue({
        code: "custom",
        message: `a path to a field has at most ${REPORT_PATH_MAX} names, the dimension among them: remove the extra ones, or take an attribute that is nearer`,
        params: { rule: "report.path-length" },
      })
      return
    }
    if (
      z.guid().safeParse(first).success &&
      rest.every((name) => elementIdSchema.safeParse(name).success)
    )
      return
    ctx.addIssue({
      code: "custom",
      message:
        "not a report field: write the UUID of a declared field, <report id>#period, <report id>#recorder, or a path <dimension id>/<attribute id>/… of ids, where each attribute but the last refers to one object",
    })
  })

export const REPORT_NAMING_BY_ID: ReportNaming = {
  field: fieldIdSchema,
  measure: z.guid(),
  member: fieldIdSchema,
  standardOf: reportStandardFieldOf,
}

/** A member of an order: a field or a measure. */
export interface ReportOrderMember {
  by: string
  direction: "asc" | "desc"
}

/** A filter of a report, of a part or of a field; the lists are joined by `and`. */
export interface ReportFilter {
  where: ConditionTree<FilterCondition>
}

/** A rule of look: a condition on a measure or a field, and the style it gives. */
export interface ReportRule {
  when: FilterCondition
  style: (typeof REPORT_STYLES)[number]
}

/**
 * A field in the tree of rows or of columns of a part. `rows` are the fields
 * inside it, siblings in the order they are shown; without `rows` it is a leaf.
 * What it has of its own acts as {@link reportPlace} says.
 */
export interface ReportNode {
  field: string
  /** Only of `period`, required there. */
  step?: ReportPeriodStep | undefined
  /**
   * More fields of the same row, after `field`: "Bolt M8, pcs". A row stands for
   * every set of their values; the order, the filters and the look are one for all.
   */
  with?: { field: string }[] | undefined
  rows?: ReportNode[] | undefined
  /** Of the rows of this field, instead of the order of the part. */
  order?: ReportOrderMember[] | undefined
  /** Narrow this field and all inside it, added to those above. */
  filters?: ReportFilter[] | undefined
  /** The filters switched off: a person keeps them, no request carries them. */
  off?: ReportFilter[] | undefined
  /** Of the rows of this field, after the rules above; no request carries them. */
  format?: ReportRule[] | undefined
}

/** The key of a group: "year, then month" are different groups of one field. */
export const reportGroupKey = ({
  field,
  step,
}: Pick<ReportNode, "field" | "step">): string => JSON.stringify([field, step])

/** One field of a node. */
export interface ReportNodeField {
  field: string
  step?: ReportPeriodStep
  /** Where the node writes it: `["field"]` or `["with", 0, "field"]`. */
  at: Path
}

/**
 * The fields of a node in the order of the values in a key: `field`, then those of
 * `with`. Whoever asks what a node groups by asks here, never `field` alone.
 */
export const reportNodeFields = ({
  field,
  step,
  with: beside = [],
}: Pick<ReportNode, "field" | "step" | "with">): ReportNodeField[] => [
  { field, ...(step === undefined ? {} : { step }), at: ["field"] },
  ...beside.map((one, i) => ({
    field: one.field,
    at: ["with", i, "field"],
  })),
]

interface Tree<N> {
  rows?: readonly N[] | undefined
}

/** A node with its place: `[0, 1]` is the second field inside the first one. */
export interface ReportNodePlace<N> {
  node: number[]
  /** From the root to the node itself. */
  chain: N[]
  isLeaf: boolean
}

/** Every node of a tree of rows or of columns, a parent before its children. */
export function reportNodes<N extends Tree<N>>(
  nodes: readonly N[] | undefined,
  above: Pick<ReportNodePlace<N>, "node" | "chain"> = { node: [], chain: [] }
): ReportNodePlace<N>[] {
  return (nodes ?? []).flatMap((one, i) => {
    const place = {
      node: [...above.node, i],
      chain: [...above.chain, one],
      isLeaf: one.rows === undefined,
    }
    return [place, ...reportNodes(one.rows, place)]
  })
}

/** Where the settings write a node: `[0, 1]` → `[0, "rows", 1]`. */
export const reportNodePath = (node: readonly number[]): Path =>
  node.flatMap((index, level) => (level === 0 ? [index] : ["rows", index]))

/** Найглибше місце сирого дерева: вузол і кожне поле на шляху до нього. */
interface DeepestPlace {
  node: number[]
  fields: Path[]
}

/** Скільки листків і полів углиб має сире дерево; понад межу далі не рахує. */
function measureTree(tree: unknown): { leaves: number; deepest: DeepestPlace } {
  let leaves = 0
  let deepest: DeepestPlace = { node: [], fields: [] }
  const walk = (nodes: readonly unknown[], above: DeepestPlace): void => {
    for (const [i, one] of nodes.entries()) {
      if (
        leaves > REPORT_LEAVES_MAX ||
        deepest.fields.length > REPORT_DEPTH_MAX
      )
        return
      const { rows, with: beside } =
        typeof one === "object" && one !== null
          ? (one as { rows?: unknown; with?: unknown })
          : {}
      const node = [...above.node, i]
      const at = reportNodePath(node)
      // Кожне поле рядка — ще одна група для бази, хоч рівень один.
      const more = Array.isArray(beside)
        ? Math.min(beside.length, REPORT_DEPTH_MAX)
        : 0
      const place = {
        node,
        fields: [
          ...above.fields,
          [...at, "field"],
          ...Array.from({ length: more }, (_, n) => [
            ...[...at, "with", n, "field"],
          ]),
        ],
      }
      if (place.fields.length > deepest.fields.length) deepest = place
      if (Array.isArray(rows) && rows.length > 0) walk(rows, place)
      else leaves++
    }
  }
  if (Array.isArray(tree)) walk(tree, deepest)
  return { leaves, deepest }
}

/**
 * How many times a report reads its register: the sum over the parts of leaves
 * of rows by leaves of columns, where a tree without fields counts as one. Exact
 * while no tree has more leaves than {@link REPORT_LEAVES_MAX}.
 */
export const reportCrossings = (
  parts: readonly { rows?: unknown; cols?: unknown }[]
): number =>
  parts.reduce<number>(
    (sum, { rows, cols }) =>
      sum +
      Math.max(1, measureTree(rows).leaves) *
        Math.max(1, measureTree(cols).leaves),
    0
  )

/**
 * Межі дерев частин — до рекурсивного розбору Zod: вороже дерево на тисячі
 * рівнів скінчилось би помилкою стека, а не відмовою зі словами.
 */
function treesWithinLimits(value: unknown, ctx: z.RefinementCtx): unknown {
  if (!Array.isArray(value)) return value
  let isBounded = true
  const refuse = (path: Path, message: string, params: object = {}) => {
    isBounded = false
    ctx.addIssue({
      code: "custom",
      path,
      message,
      params: { rule: "report.limits", ...params },
    })
  }
  if (value.length > REPORT_PARTS_MAX) {
    refuse([], `a report takes at most ${REPORT_PARTS_MAX} parts`)
    return value
  }
  const parts = value.map((part: unknown) =>
    typeof part === "object" && part !== null
      ? (part as { rows?: unknown; cols?: unknown })
      : {}
  )
  parts.forEach(({ rows, cols }, p) => {
    const sides = { rows: measureTree(rows), cols: measureTree(cols) }
    let isWithin = true
    for (const side of ["rows", "cols"] as const) {
      const { leaves, deepest } = sides[side]
      if (deepest.fields.length > REPORT_DEPTH_MAX) {
        refuse(
          [p, side, ...deepest.fields[REPORT_DEPTH_MAX]!],
          `at most ${REPORT_DEPTH_MAX} fields stand one inside another, those of one row together`
        )
        isWithin = false
      } else if (leaves > REPORT_LEAVES_MAX) {
        refuse(
          [p, side],
          `${side} of a part take at most ${REPORT_LEAVES_MAX} fields without others inside`
        )
        isWithin = false
      }
    }
    const [row, col] = [sides.rows.deepest, sides.cols.deepest]
    const beyond = col.fields[REPORT_DEPTH_MAX - row.fields.length]
    if (!isWithin || beyond === undefined) return
    refuse(
      [p, "cols", ...beyond],
      `at most ${REPORT_DEPTH_MAX} fields stand one inside another, those of one row, rows and columns together`,
      { with: ["rows", ...reportNodePath(row.node)].join(".") }
    )
  })
  // Дерево понад свої межі вже відмовлено, і листків його лічено не всі.
  const beyond = isBounded
    ? parts.findIndex(
        (_, p) => reportCrossings(parts.slice(0, p + 1)) > REPORT_CROSSINGS_MAX
      )
    : -1
  if (beyond !== -1)
    refuse(
      [beyond],
      `too many branches: a report takes at most ${REPORT_CROSSINGS_MAX} pairs of a branch of rows and a branch of columns, all its parts together, and each pair reads the register once more. Remove a field that stands beside others, a branch of cols, or a part [${LIMIT_REASONS.reportCrossings}]`,
      {
        rule: "report.crossings",
        reason: LIMIT_REASONS.reportCrossings,
      }
    )
  return value
}

/**
 * Час стоїть у рядку першим і сам: залишок наростає за періодом, а документ
 * впорядковує рядки, тож за іншим полем рушій їх місця не знав би.
 */
const refusePairField = (
  standard: ReportStandardField,
  path: Path,
  ctx: z.RefinementCtx
) =>
  ctx.addIssue({
    code: "custom",
    path,
    message: `${
      standard === "period"
        ? "a group by period has no other field in its row: make it a field of its own, above or inside this one"
        : "recorder stands only first in a row of several fields: write it as `field` and the others in `with`"
    } [${LIMIT_REASONS.reportPairField}]`,
    params: {
      rule: "report.pair-field",
      reason: LIMIT_REASONS.reportPairField,
      name: standard,
    },
  })

/** Період із кроком схема поля відхилила б як зайвий ключ, тож суддя — до неї. */
const refineBeside =
  (standardOf: ReportNaming["standardOf"]) =>
  (value: unknown, ctx: z.RefinementCtx): unknown => {
    if (Array.isArray(value))
      value.forEach((one: unknown, i) => {
        const ref = (one as { field?: unknown } | null)?.field
        const standard = typeof ref === "string" ? standardOf(ref) : undefined
        if (standard !== undefined) refusePairField(standard, [i, "field"], ctx)
      })
    return value
  }

/**
 * Крок лише періоду, і повтори: двічі та сама група на шляху від кореня до
 * листка чи в рядках разом із колонками дала б порожні рівні. Сусідам — можна.
 */
function refineTrees(
  part: Record<"rows", ReportNode[]> & { cols?: ReportNode[] | undefined },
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
  const inRows = reportNodes(part.rows).flatMap(({ node, chain }) =>
    reportNodeFields(chain.at(-1)!).map((one) => ({
      node,
      key: reportGroupKey(one),
    }))
  )
  for (const side of ["rows", "cols"] as const)
    for (const { node, chain } of reportNodes(part[side])) {
      const path = [side, ...reportNodePath(node)]
      const own = chain.at(-1)!
      const isPeriod = standardOf(own.field) === "period"
      if (isPeriod !== (own.step !== undefined))
        refuse(
          [...path, "step"],
          "report.period-step",
          isPeriod
            ? `a group by period names its step: ${REPORT_PERIOD_STEPS.join(", ")}`
            : "only a group by period has a step"
        )
      if (isPeriod && own.with !== undefined)
        refusePairField("period", [...at, ...path, "field"], ctx)
      const taken = new Set(
        chain.slice(0, -1).flatMap(reportNodeFields).map(reportGroupKey)
      )
      for (const one of reportNodeFields(own)) {
        const { field: name } = one
        const key = reportGroupKey(one)
        if (taken.has(key))
          refuse(
            [...path, ...one.at],
            "report.duplicate",
            `repeated member "${name}"`,
            { name }
          )
        taken.add(key)
        if (side === "rows") continue
        const row = inRows.find((other) => other.key === key)
        if (row === undefined) continue
        const other = ["rows", ...reportNodePath(row.node)].join(".")
        refuse(
          [...path, ...one.at],
          "report.duplicate",
          `member "${name}" stands in ${other} too`,
          { name, with: other }
        )
      }
    }
}

function refineSome(length: number, what: string, ctx: z.RefinementCtx): void {
  if (length > 0) return
  ctx.addIssue({
    code: "custom",
    message: `${what} is empty`,
    params: { rule: "report.part-empty" },
  })
}

/** The filters of a report or of a part, joined by `and`. */
export function reportFiltersSchema(naming: ReportNaming) {
  // Відбори з'єднує «і», тож межі дерева рахуються з їхнього з'єднання, а не з
  // кожного окремо; перевірка йде до рекурсивного розбору Zod.
  return z.preprocess(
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
}

/** Rules of look of a report, of a part or of a field. */
export const reportRulesSchema = (naming: ReportNaming) =>
  z
    .array(
      z.strictObject({
        when: filterConditionSchema(naming.member),
        style: z.enum(REPORT_STYLES),
      })
    )
    .meta({
      description:
        "Rules of look: a condition on a measure or a field, and the style it gives. The last rule that holds wins.",
    })

/**
 * The body that a declared variant, a kept choice and a request share. They
 * differ in how they name a field or a measure (`naming`), in the form of
 * `filters` and in what a part and a field have only for the client (`own`).
 */
// Одна форма (спека звітів §5.3), тож межі живуть один раз.
export function reportBodyShape<F extends z.ZodType, P extends z.ZodRawShape>(
  naming: ReportNaming,
  { filters, own }: { filters: F; own: { part: P; node: z.ZodRawShape } }
) {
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
  // Форма відборів і правил у каталогу вужча за тип вузла, тож тип іде поруч.
  const node = z.lazy(() =>
    z.strictObject({
      field: naming.field,
      step: z.enum(REPORT_PERIOD_STEPS).optional().meta({
        description: "Only of a group by `period`, required there.",
      }),
      with: z
        .preprocess(
          refineBeside(naming.standardOf),
          z
            .array(z.strictObject({ field: naming.field }))
            .superRefine((list, ctx) =>
              refineSome(list.length, "the list of more fields of a row", ctx)
            )
        )
        .optional()
        .meta({
          description:
            "More fields of the same row, after `field`; no `period` with others, and `recorder` only as `field`.",
        }),
      rows: z
        .array(node)
        .superRefine((list, ctx) =>
          refineSome(list.length, "the list of fields inside a field", ctx)
        )
        .optional()
        .meta({
          description:
            "Fields inside this one, next to each other; in the columns too.",
        }),
      order: order.optional().meta({
        description:
          "Order of the rows of this field instead of that of the part; in the columns by fields only.",
      }),
      filters: filters.optional().meta({
        description:
          "Filters of this field and of all inside it, added to those above; the rows above keep their numbers. In the columns by fields only.",
      }),
      ...own.node,
    })
  ) as unknown as z.ZodType<ReportNode>
  const parts = z.preprocess(
    treesWithinLimits,
    z
      .array(
        z.strictObject({
          rows: z.array(node).meta({
            description:
              "Tree of the fields of rows; an empty list gives the total only.",
          }),
          cols: z
            .array(node)
            .superRefine((list, ctx) =>
              refineSome(list.length, "the list of fields of columns", ctx)
            )
            .optional()
            .meta({
              description:
                "Tree of the fields of columns; without it the part is a list.",
            }),
          measures: measures.optional().meta({
            description: "Measures of this part instead of the shared ones.",
          }),
          order: order.optional().meta({
            description: "Order of this part instead of the shared one.",
          }),
          filters: filters.optional().meta({
            description: "Filters of this part, added to the shared ones.",
          }),
          ...own.part,
        })
      )
      .superRefine((list, ctx) => {
        refineSome(list.length, "the list of parts", ctx)
        list.forEach((part, p) =>
          refineTrees(
            part as unknown as Parameters<typeof refineTrees>[0],
            [p],
            naming.standardOf,
            ctx
          )
        )
      })
  )
  return {
    period: periodSelectionSchema,
    parts,
    measures,
    filters: filters.optional(),
    order: order.optional(),
  }
}

const joined = (filters: readonly { where: unknown }[]): unknown =>
  filters.length === 1
    ? filters[0]!.where
    : { and: filters.map(({ where }) => where) }

/**
 * The lists of filters with which all that act in some place exceed the limits of
 * a tree of filters: the nearest one to the place, by its path.
 */
export function reportFiltersOverLimits(
  body: PlacedBody<{ where: unknown }, unknown, unknown>
): Path[] {
  const over = body.parts.flatMap(({ rows, cols }, p) => {
    const nodesOf = (
      side: PlacedBody<unknown, unknown, unknown>["parts"][number]["rows"]
    ) => [[], ...reportNodes(side).map(({ node }) => node)]
    return nodesOf(rows).flatMap((row) =>
      nodesOf(cols).flatMap((col) => {
        const { filters, at } = reportPlace(body, p, row, col)
        return filters.length === 0 || filterWithinLimits(joined(filters))
          ? []
          : [{ path: at.filters.at(-1)!.slice(0, -1) }]
      })
    )
  })
  return oncePerPath(over).map(({ path }) => path)
}

/** The limits of a tree of filters hold for all that act in one place. */
export function refineJoinedFilters(
  body: PlacedBody<{ where: unknown }, unknown, unknown>,
  ctx: z.RefinementCtx
): void {
  const alone = new Map(
    reportWritten(body).map(({ at, filters = [] }) => [
      [...at, "filters"].join("."),
      filters,
    ])
  )
  for (const path of reportFiltersOverLimits(body)) {
    // Перелік, завеликий сам, уже відмовила його власна схема.
    if (!filterWithinLimits(joined(alone.get(path.join("."))!))) continue
    ctx.addIssue({
      code: "custom",
      path,
      message: `these filters and those that act here with them exceed ${FILTER_DEPTH_MAX} levels or ${FILTER_NODES_MAX} nodes together`,
      params: { rule: "condition.limits" },
    })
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
    format: reportRulesSchema(naming),
  }
}

/** What the settings write in one place: whole, of a part or of a field. */
interface Written<F, O, R> {
  measures?: string[] | undefined
  filters?: F[] | undefined
  /** Of a person only. */
  off?: F[] | undefined
  order?: O[] | undefined
  format?: R[] | undefined
}

interface PlacedNode<F, O, R> extends Omit<Written<F, O, R>, "measures"> {
  field?: string | undefined
  rows?: readonly PlacedNode<F, O, R>[] | undefined
}

interface PlacedPart<F, O, R> extends Written<F, O, R> {
  rows?: readonly PlacedNode<F, O, R>[] | undefined
  cols?: readonly PlacedNode<F, O, R>[] | undefined
}

interface PlacedBody<F, O, R> extends Written<F, O, R> {
  measures: string[]
  parts: readonly PlacedPart<F, O, R>[]
}

/** What acts in one place of a report. */
export interface ReportPlace<F, O, R> {
  /**
   * Joined by `and`: the shared ones, those of the part, then those of every field
   * from the root to the row and to the column.
   */
  filters: F[]
  measures: string[]
  order: O[]
  /**
   * The rules of look, the last that holds wins: the shared ones where `body` has
   * them, those of the part, of the field of the row and of the column.
   */
  format: R[]
  /** Where the settings write it: a path of each member, of the rest — of the list. */
  at: { filters: Path[]; measures: Path; order: Path; format: Path[] }
}

/**
 * What acts in a part of a report or in a place of it, named by the `node` of the
 * row and of the column. Whoever asks what holds for a number, a row or a column
 * asks here:
 * - measures of the part stand instead of the shared ones;
 * - an order of the field of the row stands instead of that of the part, and that
 *   of the part instead of the shared one; the order of a field above does not act.
 *   The order of columns is that of the place without a row;
 * - filters add up, those of every field on the way too;
 * - rules of look of a field are of its own rows or columns, not of those inside.
 */
export function reportPlace<F, O, R>(
  body: PlacedBody<F, O, R>,
  part: number,
  rowNode: readonly number[] = [],
  colNode: readonly number[] = []
): ReportPlace<F, O, R> {
  type Source = { of: Written<F, O, R>; at: Path }
  const own = body.parts[part]!
  const wayTo = (side: "rows" | "cols", node: readonly number[]): Source[] => {
    let inside = own[side]
    return node.map((index, level) => {
      const of = inside![index]!
      inside = of.rows
      const path = reportNodePath(node.slice(0, level + 1))
      return { of, at: ["parts", part, side, ...path] }
    })
  }
  const shared: Source = { of: body, at: [] }
  const inPart: Source = { of: own, at: ["parts", part] }
  const [row, col] = [wayTo("rows", rowNode), wayTo("cols", colNode)]
  const [atRow, atCol] = [row.at(-1), col.at(-1)]
  const all = <K extends "filters" | "format">(
    key: K,
    sources: readonly (Source | undefined)[]
  ) =>
    sources.flatMap((source) =>
      (source?.of[key] ?? []).map((one, i) => ({
        one: one as NonNullable<Written<F, O, R>[K]>[number],
        at: [...source!.at, key, i],
      }))
    )
  const nearest = (
    key: "measures" | "order",
    sources: readonly (Source | undefined)[]
  ) => sources.find((source) => source?.of[key] !== undefined) ?? shared
  const filters = all("filters", [shared, inPart, ...row, ...col])
  const format = all("format", [shared, inPart, atRow, atCol])
  const measures = nearest("measures", [inPart])
  const order = nearest("order", [atRow ?? atCol, inPart])
  return {
    filters: filters.map(({ one }) => one as F),
    measures: measures.of.measures!,
    order: order.of.order ?? [],
    format: format.map(({ one }) => one as R),
    at: {
      filters: filters.map(({ at }) => at),
      measures: [...measures.at, "measures"],
      order: [...order.at, "order"],
      format: format.map(({ at }) => at),
    },
  }
}

/**
 * Every list of measures, filters, order and rules of look the settings write, also
 * one that acts nowhere: the shared ones with an empty path, then those of each
 * part followed by those of its fields, of the rows first. `field` — the field
 * whose own they are.
 */
export function reportWritten<F, O, R>(
  body: PlacedBody<F, O, R>
): (Written<F, O, R> & { at: Path; field?: string | undefined })[] {
  const lists = (
    {
      measures,
      filters,
      off,
      order,
      format,
      field,
    }: Written<F, O, R> & { field?: string | undefined },
    at: Path
  ) => ({ at, field, measures, filters, off, order, format })
  return [
    lists(body, []),
    ...body.parts.flatMap((part, p) => [
      lists(part, ["parts", p]),
      ...(["rows", "cols"] as const).flatMap((side) =>
        reportNodes(part[side]).map(({ node, chain }) =>
          lists(chain.at(-1)!, ["parts", p, side, ...reportNodePath(node)])
        )
      ),
    ]),
  ]
}

/**
 * A field of rows for a group by `period` or by `recorder`: under an order by a
 * measure it takes an order of its own, by itself, for a balance grows along the
 * time. `order` acts where the field stands; it gives the direction when it names
 * the field. Any other field, and one under an order by fields, stays as it is.
 */
export function reportTimeNode(
  node: ReportNode,
  order: readonly ReportOrderMember[],
  isMeasure: (ref: string) => boolean
): ReportNode {
  if (
    reportStandardFieldOf(node.field) === undefined ||
    !order.some(({ by }) => isMeasure(by))
  )
    return node
  const { direction = "asc" } = order.find(({ by }) => by === node.field) ?? {}
  return { ...node, order: [{ by: node.field, direction }] }
}

/** What the rules shared by a variant and a request read of the settings. */
export interface ReportBody extends Written<
  { where: unknown },
  { by: string },
  { when: { attribute: string } }
> {
  measures: string[]
  parts: (Omit<ReportBody, "measures" | "parts" | "screen"> & {
    measures?: string[] | undefined
    rows: ReportNode[]
    cols?: ReportNode[] | undefined
  })[]
  screen?: string[] | undefined
}

/** A field in the tree of a part, with its place from the root of the settings. */
export interface ReportTreeField extends Pick<
  ReportNodeField,
  "field" | "step"
> {
  path: Path
}

/** Every field the trees of the parts group by, the rows of a part first. */
export const reportTreeFields = (
  parts: readonly {
    rows?: readonly ReportNode[] | undefined
    cols?: readonly ReportNode[] | undefined
  }[]
): ReportTreeField[] =>
  parts.flatMap((part, p) =>
    (["rows", "cols"] as const).flatMap((side) =>
      reportNodes(part[side]).flatMap(({ node, chain }) =>
        reportNodeFields(chain.at(-1)!).map(({ at, ...one }) => ({
          ...one,
          path: ["parts", p, side, ...reportNodePath(node), ...at],
        }))
      )
    )
  )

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
  for (const one of reportTreeFields(body.parts)) field(one.field, one.path)
  const written = reportWritten(body)
  for (const { at, filters, order } of written) {
    filters?.forEach(({ where }, i) => {
      const named = badLeaves(where, [...at, "filters", i, "where"], (leaf) =>
        typeof leaf.attribute === "string" ? "attribute" : undefined
      )
      for (const { path, leaf } of named) field(leaf.attribute as string, path)
    })
    order?.forEach(({ by }, i) => field(by, [...at, "order", i, "by"]))
  }
  body.screen?.forEach((ref, i) => field(ref, ["screen", i]))
  for (const { at, format } of written)
    format?.forEach(({ when }, i) =>
      field(when.attribute, [...at, "format", i, "when", "attribute"])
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

/** The filters of a place by what they name; a mixed one stands in neither. */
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
 * The measures that order a place of a report or filter it: they are counted
 * there, shown or not.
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

/**
 * {@link actingMeasures} of a whole part, those of its fields too: beside the
 * measures it shows, the part counts these.
 */
export const reportActingMeasures = (
  body: ReportBody,
  part: number,
  isMeasure: (ref: string) => boolean
): string[] => {
  const { rows, cols } = body.parts[part]!
  const nodes = [...reportNodes(rows), ...reportNodes(cols)]
  return [
    ...new Set(
      [
        reportPlace(body, part),
        ...nodes.map(({ chain }) => chain.at(-1)!),
      ].flatMap((place) => actingMeasures(place, isMeasure))
    ),
  ]
}

/** What the measures of a report are computed from, in the same naming. */
export interface ReportMeasureFacts {
  /** Whether the reference is a measure of the report. */
  isMeasure: (ref: string) => boolean
  /** Measures the formula names; none for an aggregate and for a field. */
  componentsOf: (ref: string) => readonly string[]
  /** `value` of an aggregate; `undefined` for anything else. */
  valueOf: (ref: string) => string | undefined
  /** Whether the reference is a field computed by the code of the application. */
  isComputed: (ref: string) => boolean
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
  /**
   * Paths of the conditions on `recorder` that do not hold one document, from
   * the place of the filter in the list.
   */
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
  const rest = trees.flatMap((tree, i) => without(tree, [i, "where"]) ?? [])
  return document === undefined || loose.length > 0
    ? { rest: trees, loose }
    : { document, rest, loose }
}

/** A place of the settings that names a field computed by code. */
export interface ReportComputedPlace {
  readonly path: Path
  /** How the settings name the field: by name in a file, by `id` elsewhere. */
  readonly ref: string
}

/**
 * Every place of the numbers that names a field computed by code: the groups,
 * then the filters and the order of the whole and of the parts. The look of a
 * variant is not among them: it computes nothing.
 */
export function reportComputedPlaces(
  body: ReportBody,
  isComputed: (ref: string) => boolean
): ReportComputedPlace[] {
  const found: ReportComputedPlace[] = []
  const add = (ref: string, path: Path) => {
    if (isComputed(ref)) found.push({ path, ref })
  }
  for (const { field, path } of reportTreeFields(body.parts)) add(field, path)
  for (const { at, filters = [], order = [] } of reportWritten(body)) {
    filters.forEach(({ where }, i) => {
      for (const { leaf, pointer } of conditionLeaves<FilterCondition>(
        where as Filter,
        [...at, "filters", i, "where"].join("/")
      ))
        add(leaf.attribute, [...pointer.split("/"), "attribute"])
    })
    order.forEach(({ by }, i) => add(by, [...at, "order", i, "by"]))
  }
  return found
}

/**
 * The places beyond the first {@link REPORT_COMPUTED_FIELDS_MAX} different
 * fields computed by code: one rule for a file, a request and the window.
 */
export function reportComputedBeyond(
  body: ReportBody,
  isComputed: (ref: string) => boolean
): ReportComputedPlace[] {
  const places = reportComputedPlaces(body, isComputed)
  const taken = [...new Set(places.map(({ ref }) => ref))].slice(
    0,
    REPORT_COMPUTED_FIELDS_MAX
  )
  return places.filter(({ ref }) => !taken.includes(ref))
}

/** Why a report cannot answer settings of a valid form. */
export type ReportRefusalReason =
  | typeof LIMIT_REASONS.reportRecorderUnavailable
  | typeof LIMIT_REASONS.reportRecorderBalance
  | typeof LIMIT_REASONS.reportBlocksBalance
  | typeof LIMIT_REASONS.reportFilterMixed
  | typeof LIMIT_REASONS.reportColumnsMeasure
  | typeof LIMIT_REASONS.reportComputedFields

/** Перша з відмов на кожному місці: спільний відбір діє в кількох частинах. */
const oncePerPath = <T extends { path: Path }>(list: readonly T[]): T[] => {
  const seen = new Set<string>()
  return list.filter(({ path }) => {
    const key = path.join(".")
    return !seen.has(key) && seen.add(key)
  })
}

/** What the report cannot answer and where the settings ask it. */
export interface ReportRefusal {
  path: Path
  refusal: ReportRefusalReason
  /** The field computed by code that is over the limit, as the settings name it. */
  ref?: string
}

/**
 * Members of valid settings that ask what the report cannot answer: more fields
 * computed by code than it takes, a filter by fields and measures at once,
 * `recorder` where it is not available, a field of columns filtered or ordered by a
 * measure, a balance held to no one document, a balance with a document in the
 * filters of a field, and a balance by periods of rows across several branches of
 * columns; each with its path. The compiler, the request, the window and the menu of
 * a cell refuse by this one list.
 */
export const refusedReportSettings = (
  ...of: Parameters<typeof refusedNumbers>
): ReportRefusal[] => {
  const [body, , , { isComputed }] = of
  return [
    ...reportComputedBeyond(body, isComputed).map((place) => ({
      ...place,
      refusal: LIMIT_REASONS.reportComputedFields,
    })),
    ...refusedNumbers(...of),
  ]
}

/** Чого не дадуть самі числа: межа полів із коду від них не залежить. */
function refusedNumbers(
  body: ReportBody,
  standardOf: ReportNaming["standardOf"],
  recorderAvailable: boolean,
  measures: ReportMeasureFacts
): ReportRefusal[] {
  const { isMeasure } = measures
  const written = reportWritten(body)
  const mixed = written.flatMap(({ at, filters }) =>
    reportFilterSides(filters, isMeasure).mixed.map((i) => ({
      path: [...at, "filters", i, "where"],
      refusal: LIMIT_REASONS.reportFilterMixed,
    }))
  )
  if (mixed.length > 0) return mixed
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
  const ofNodes = written.filter(({ at }) => at.length > 2)
  // Порядок колонок один на всі рядки, а показник у кожному свій; так само нема
  // одного числа, за яким колонку показати чи ні.
  const byMeasure = ofNodes
    .filter(({ at }) => at[2] === "cols")
    .flatMap(({ at, filters = [], order = [] }) => [
      ...filters.flatMap(({ where }, i) =>
        filterFields(where as Filter).some(isMeasure)
          ? [[...at, "filters", i, "where"]]
          : []
      ),
      ...order.flatMap(({ by }, i) =>
        isMeasure(by) ? [[...at, "order", i, "by"]] : []
      ),
    ])
    .map((path) => ({ path, refusal: LIMIT_REASONS.reportColumnsMeasure }))
  const balanced = body.parts.flatMap((part, p) => {
    const place = reportPlace(body, p)
    return reportNeedsBalance(
      [...place.measures, ...reportActingMeasures(body, p, isMeasure)],
      measures
    )
      ? [{ ...place, p, part }]
      : []
  })
  return [
    ...byMeasure,
    ...oncePerPath(
      balanced.flatMap(({ filters, at }) =>
        reportDocumentFilter(filters, standardOf).loose.map(
          ([i, ...inside]) => ({
            path: [...at.filters[i as number]!, ...inside],
            refusal: LIMIT_REASONS.reportRecorderBalance,
          })
        )
      )
    ),
    // Момент залишку в частини один, а документ поля звузив би лише його рядки.
    ...balanced.flatMap(({ p }) =>
      ofNodes
        .filter(({ at }) => at[1] === p)
        .flatMap(({ at, filters = [] }) =>
          filters.flatMap(({ where }, i) =>
            badLeaves(where, [...at, "filters", i, "where"], (leaf) =>
              typeof leaf.attribute === "string" &&
              standardOf(leaf.attribute) === "recorder"
                ? "attribute"
                : undefined
            )
          )
        )
        .map(({ path }) => ({
          path,
          refusal: LIMIT_REASONS.reportRecorderBalance,
        }))
    ),
    // Рядок періоду показує рух у СВОЄМУ листку колонок. Рухи, що звелися до
    // нуля лише в одному з них, лишили б там порожнечу замість залишку.
    ...balanced.flatMap(({ p, part: { rows, cols } }) => {
      const second = reportNodes(cols).filter(({ isLeaf }) => isLeaf)[1]
      return second !== undefined &&
        reportNodes(rows).some(
          ({ chain }) => standardOf(chain.at(-1)!.field) === "period"
        )
        ? [
            {
              path: ["parts", p, "cols", ...reportNodePath(second.node)],
              refusal: LIMIT_REASONS.reportBlocksBalance,
            },
          ]
        : []
    }),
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
 * the number of that group, so `onlyBy` counts such a field as present
 * (`reportFieldFixed`).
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

const requestFilters = reportFiltersSchema(REPORT_NAMING_BY_ID)

/**
 * Settings of one report request: the shape of a declared variant where every
 * reference is the `id` of a field or a measure. `variant` is the `id` of the
 * declared variant the settings started from. A part has no `title`, and neither
 * a part nor a field has `off` and `format`: they change no number.
 */
export const reportRequestSettingsSchema = z
  .strictObject({
    variant: z.guid(),
    ...reportBodyShape(REPORT_NAMING_BY_ID, {
      filters: requestFilters,
      own: { part: {}, node: {} },
    }),
  })
  .superRefine(refineJoinedFilters)

export type ReportRequestSettings = z.infer<typeof reportRequestSettingsSchema>

/** What a person keeps in a part and in a field alike. */
const keptShape = {
  off: requestFilters.optional(),
  format: reportRulesSchema(REPORT_NAMING_BY_ID).optional(),
}

/**
 * Settings as a person keeps them: those of a request, of each part its title, and
 * of each part and field the filters the person switched off and the rules of look.
 * The title is the text of the person or, as declared, the texts of the developer.
 */
export const reportSettingsSchema = z
  .strictObject({
    variant: z.guid(),
    ...reportBodyShape(REPORT_NAMING_BY_ID, {
      filters: requestFilters,
      own: {
        // Назва розробника їде з частиною усіма мовами: мову обирає екран, а
        // пересунута чи вилучена частина свою назву тримає.
        part: {
          title: z
            .union([z.string().max(REPORT_TITLE_MAX), localizedStringSchema])
            .optional(),
          ...keptShape,
        },
        node: keptShape,
      },
    }),
  })
  .superRefine(refineJoinedFilters)

export type ReportSettings = z.infer<typeof reportSettingsSchema>

type RequestPart = ReportRequestSettings["parts"][number]

interface Kept {
  title?: unknown
  off?: unknown
  format?: unknown
  rows?: ReportNode[] | undefined
  cols?: ReportNode[] | undefined
}

function withoutKept<T extends Kept>(of: T): T {
  const own = { ...of }
  delete own.title
  delete own.off
  delete own.format
  if (own.rows !== undefined) own.rows = own.rows.map(withoutKept)
  if (own.cols !== undefined) own.cols = own.cols.map(withoutKept)
  return own
}

/**
 * The settings without what only the client reads: `title` of a part, `off` and
 * `format` of a part and of a field.
 */
export const reportRequestSettings = (
  settings: Omit<ReportRequestSettings, "parts"> & {
    parts: readonly (RequestPart & Kept)[]
  }
): ReportRequestSettings => ({
  ...settings,
  parts: settings.parts.map(withoutKept),
})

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

const reportCellSchema = z.union([
  z.strictObject({ value: z.string() }),
  z.strictObject({
    missing: z.enum(["undefined", "notApplicable", "unavailable", "none"]),
  }),
])

const reportAppliedSchema = z.strictObject({
  report: z.guid(),
  readHash: z.string(),
  settings: reportRequestSettingsSchema,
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
// `node` — місце вузла в дереві: поле й крок ключа каже він, а не кожен рядок
// ще раз (`reportKeyParts`). Підсумок стоїть у корені — `[]`.
const nodeSchema = z.array(z.int().nonnegative())
const reportResultPartSchema = z.strictObject({
  columns: z.array(
    z.strictObject({
      id: z.string(),
      node: nodeSchema,
      measure: z.guid(),
      path: z.array(reportKeyValueSchema),
    })
  ),
  rows: z.array(
    z.strictObject({
      node: nodeSchema,
      key: z.array(reportKeyValueSchema),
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
/** A value of a key with the field, and the step of `period`, it is of. */
export interface ReportKeyPart {
  field: string
  step?: ReportPeriodStep
  /** Every field of its node, itself too; only of a node with several. */
  beside?: readonly string[]
  value: ReportKeyValue
}
export type ReportCell = z.infer<typeof reportCellSchema>
export type ReportApplied = z.infer<typeof reportAppliedSchema>
export type ReportResultPart = z.infer<typeof reportResultPartSchema>
export type ReportResult = z.infer<typeof reportResultSchema>

/**
 * A key of a row or a column with the fields of its values: `nodes` — `rows` or
 * `cols` of the part of `applied.settings`, `node` and `values` — of the result.
 */
export function reportKeyParts(
  nodes: readonly ReportNode[] | undefined,
  node: readonly number[],
  values: readonly ReportKeyValue[]
): ReportKeyPart[] {
  let level = nodes
  let at = 0
  return node.flatMap((index) => {
    const one = level![index]!
    level = one.rows
    const fields = reportNodeFields(one)
    const beside = fields.map(({ field }) => field)
    return fields.map(({ field, step }) => ({
      ...(step === undefined ? { field } : { field, step }),
      ...(fields.length === 1 ? {} : { beside }),
      value: values[at++]!,
    }))
  })
}

/**
 * A key cut by its nodes: the values of one row or column of the way stand
 * together. The depth of a key is the length of this, never that of the key.
 */
export function reportKeyLevels(
  key: readonly ReportKeyPart[]
): ReportKeyPart[][] {
  const levels: ReportKeyPart[][] = []
  for (let at = 0; at < key.length;) {
    const size = key[at]!.beside?.length ?? 1
    levels.push(key.slice(at, at + size))
    at += size
  }
  return levels
}
