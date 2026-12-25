import { z } from "zod"
import { metadataRefSchema } from "../schemas/metadata-ref"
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
} from "./read"

/** Periods a report may name; they are resolved from the transaction time. */
export const REPORT_NAMED_PERIODS = [
  "today",
  "yesterday",
  "thisMonth",
  "previousMonth",
  "thisQuarter",
  "previousQuarter",
  "thisYear",
  "previousYear",
] as const

const reportPeriodSchema = z.union(
  [
    z.strictObject({ named: z.enum(REPORT_NAMED_PERIODS) }),
    z.strictObject({
      from: z.iso.date().nullable(),
      to: z.iso.date().nullable(),
    }),
  ],
  {
    error: `A period is { "named": <one of ${REPORT_NAMED_PERIODS.join(", ")}> } or { "from", "to" }: dates YYYY-MM-DD, both included, null is an open bound.`,
  }
)

/** The period of a report: a named one or a range of dates. */
export type ReportPeriod = z.infer<typeof reportPeriodSchema>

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

/** Місця невідомих операторів дерева; `tree` уже в межах глибини й вузлів. */
function unknownOperators(tree: unknown, at: Path): Path[] {
  if (typeof tree !== "object" || tree === null) return []
  const node = tree as Record<string, unknown>
  const nested = (["and", "or"] as const).flatMap((key) => {
    const children = node[key]
    return Array.isArray(children)
      ? children.flatMap((child, i) => unknownOperators(child, [...at, key, i]))
      : []
  })
  if ("not" in node) {
    nested.push(...unknownOperators(node.not, [...at, "not"]))
  }
  const known: readonly unknown[] = FILTER_OPERATORS
  // Вузол без `op` — не лист із хибним оператором: його судить форма дерева.
  if ("op" in node && !known.includes(node.op)) nested.push([...at, "op"])
  return nested
}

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

/**
 * The body that a declared variant and the settings of a request share; they
 * differ only in what names a field or a measure (`ref`): a name or an `id`.
 */
// Одна форма (спека звітів §5.3), тож межі живуть один раз.
export function reportBodyShape(ref: z.ZodType<string>) {
  const rows = z
    .array(
      z.strictObject({
        groups: z.array(z.strictObject({ field: ref })),
      })
    )
    .superRefine((blocks, ctx) => {
      if (blocks.length !== 1) {
        ctx.addIssue({
          code: "custom",
          message: "a report has exactly one block of rows",
          params: { rule: "report.rows-count" },
        })
      }
      const groups = blocks.flatMap((block, b) =>
        block.groups.map((group, g) => ({
          field: group.field,
          path: [b, "groups", g, "field"],
        }))
      )
      refineLimit(groups.length, GROUP_BY_MAX, "groups", ctx)
      refineOnce(
        groups.map((group) => group.field),
        ctx,
        (i) => groups[i]!.path
      )
    })

  const measures = z.array(ref).superRefine((list, ctx) => {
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
          for (const path of unknownOperators(tree, [i, "where"])) {
            ctx.addIssue({
              code: "custom",
              path,
              message: "unknown operator of a condition",
              params: { rule: "condition.operator-unknown" },
            })
          }
        })
      }
      return value
    },
    z.array(
      z.strictObject({
        where: conditionTreeSchema(filterConditionSchema(ref)),
      })
    )
  )

  const order = z
    .array(z.strictObject({ by: ref, direction: z.enum(["asc", "desc"]) }))
    .superRefine((list, ctx) => {
      refineLimit(list.length, ORDER_BY_MAX, "order members", ctx)
      refineOnce(
        list.map((item) => item.by),
        ctx,
        (i) => [i, "by"]
      )
    })

  return {
    period: reportPeriodSchema,
    rows,
    measures,
    filters: filters.optional(),
    order: order.optional(),
  }
}

/**
 * Settings of one report request: the shape of a declared variant where every
 * reference is the `id` of a field or a measure. `variant` is the `id` of the
 * declared variant the settings started from.
 */
export const reportSettingsSchema = z.strictObject({
  variant: z.guid(),
  ...reportBodyShape(z.guid()),
})

export type ReportSettings = z.infer<typeof reportSettingsSchema>

/**
 * The request of `runtime.report`: the report by `id` and either the `id` of a
 * declared variant or full settings, never both.
 */
export type ReportRequest = { report: string } & (
  | { variant: string; settings?: never }
  | { settings: ReportSettings; variant?: never }
)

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
  }),
  z.strictObject({ type: z.literal("hiddenRef"), ...refValue }),
  z.strictObject({ type: z.literal("empty") }),
])

const reportKeyPartSchema = z.strictObject({
  field: z.guid(),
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

/** The result of `runtime.report`. */
export const reportResultSchema = z.strictObject({
  applied: reportAppliedSchema,
  columns: z.array(
    z.strictObject({
      id: z.string(),
      measure: z.guid(),
      path: z.array(reportKeyPartSchema),
    })
  ),
  rows: z.array(
    z.strictObject({
      level: z.int().nonnegative(),
      key: z.array(reportKeyPartSchema),
      cells: z.array(reportCellSchema),
    })
  ),
})

export type ReportKeyValue = z.infer<typeof reportKeyValueSchema>
export type ReportKeyPart = z.infer<typeof reportKeyPartSchema>
export type ReportCell = z.infer<typeof reportCellSchema>
export type ReportApplied = z.infer<typeof reportAppliedSchema>
export type ReportResult = z.infer<typeof reportResultSchema>
