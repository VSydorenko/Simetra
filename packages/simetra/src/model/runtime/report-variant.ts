import { z } from "zod"
import {
  fittingReportLook,
  reportFieldRef,
  reportFilterHolds,
  reportLookSchema,
  reportMemberType,
  type CatalogEntryReport,
  type ReportColumns,
  type ReportLook,
} from "./catalog-report"
import type { Filter } from "./read"
import { choiceNamed } from "./report-canonical"
import {
  REPORT_FIELD_CHARS,
  filterFields,
  reportGroupKey,
  reportNodeFields,
  reportSettingsSchema,
  reportWritten,
  type ReportNode,
  type ReportRule,
  type ReportSettings,
} from "./report"

/*
 * Вибране в звіті, що пережило оголошення: збережений варіант людини, вибране на
 * пристрої чи в стані переходу. Правила в усіх одні: зникле відпадає й названо, а
 * відбір, який більше не діє, зупиняє звіт — без нього числа мовчки ширші.
 */

type ReportFilters = NonNullable<ReportSettings["filters"]>

/** The most characters a title takes in `names` of a saved variant. */
export const REPORT_NAME_CHARS = 400

/**
 * Body of a variant a person saved: a whole copy of the settings and the look by
 * the ids of fields and measures, so a change of the variant it was made from does
 * not touch it. A new optional field does not raise `format`; a raised one comes
 * together with the reading of every older one.
 */
export const reportVariantBodySchema = z.strictObject({
  kind: z.literal("reportVariant"),
  format: z.literal(1),
  settings: reportSettingsSchema,
  off: reportSettingsSchema.shape.filters,
  look: reportLookSchema.required(),
  /** The titles at the moment of saving: a gone field has no other name. */
  names: z
    .record(
      z.string().max(REPORT_FIELD_CHARS),
      z.string().max(REPORT_NAME_CHARS)
    )
    .optional(),
})
export type ReportVariantBody = z.infer<typeof reportVariantBodySchema>

/** The saved variant an open report stands on, with the base its saving takes. */
export const reportOwnVariantSchema = z.strictObject({
  id: z.string().min(1).max(200),
  name: z.string(),
  base: z.strictObject({
    version: z.int(),
    versionEpoch: z.string().optional(),
    bodySeen: z.literal(true),
  }),
})
export type ReportOwnVariant = z.infer<typeof reportOwnVariantSchema>

/** What a person has chosen, as it is kept. */
export interface KeptReportChoice {
  readonly settings: ReportSettings
  readonly off?: ReportFilters | undefined
  readonly look?: ReportLook | undefined
}

/** A kept choice as the report of today takes it. */
export interface FittingReportChoice extends KeptReportChoice {
  /**
   * The ids of what the report no longer has, the field of a `stuck` filter too;
   * the rest of the choice stays in force.
   */
  readonly gone: readonly string[]
  /** What stands now in the place of a replaced field or measure, by the old id. */
  readonly moved: ReadonlyMap<string, string>
  /**
   * The filters in force that the report cannot take any more, those of the
   * parts and of the fields too: the very members of `filters` in `settings`, in
   * the order of `reportWritten`. They stay there, and the report is not formed
   * until the person decides: without them the numbers would silently be wider.
   * Any filter of a gone field is among them, so such a field stays with it until
   * the filter is taken away; the choice is then fitted once more.
   */
  readonly stuck: ReportFilters
  /** Where each of `stuck` stands: its path from the root of `settings`. */
  readonly stuckAt: readonly (readonly (string | number)[])[]
  /** Nothing is left to show; `settings` are kept as they were. */
  readonly isEmpty: boolean
}

/** Старий `id` → чинний елемент, який назвав його в `replaces`. */
function successors({
  fields,
  measures,
}: Pick<CatalogEntryReport, "fields" | "measures">): Map<string, string> {
  const all: readonly {
    readonly id: string
    readonly replaces?: readonly string[]
  }[] = [...fields, ...measures]
  const alive = new Set(all.map(({ id }) => id))
  return new Map(
    all.flatMap(({ id, replaces = [] }) =>
      replaces.filter((old) => !alive.has(old)).map((old) => [old, id] as const)
    )
  )
}

/** Перше з однакових: наступник міг уже стояти поруч зі своїм попередником. */
const once = <T>(list: readonly T[], keyOf: (one: T) => string): T[] => {
  const seen = new Set<string>()
  return list.filter((one) => {
    const key = keyOf(one)
    return !seen.has(key) && seen.add(key)
  })
}

/**
 * The choice without what the report no longer has, its fields in the one form
 * (`canonicalReportSettings`). `columns` — of `reportFields`.
 */
export function fittingReportChoice(
  report: Pick<
    CatalogEntryReport,
    "sources" | "fields" | "measures" | "variants"
  >,
  columns: ReportColumns,
  choice: KeptReportChoice
): FittingReportChoice {
  const next = successors(report)
  const moved = new Map<string, string>()
  const nameOf = (id: string) => {
    const now = next.get(id)
    if (now === undefined) return reportFieldRef(report, id)
    moved.set(id, now)
    return now
  }
  const kept = choiceNamed(choice, nameOf)
  const gone = new Set<string>()
  const isMeasure = (id: string) => report.measures.some((one) => one.id === id)
  const stays = (id: string, is: boolean) => {
    if (!is) gone.add(id)
    return is
  }
  const typeOf = reportMemberType(report, columns)
  const holds = ({ where }: ReportFilters[number]) =>
    reportFilterHolds(where as Filter, typeOf)

  const measuresOf = (list: readonly string[]) =>
    once(list, (id) => id).filter((id) => stays(id, isMeasure(id)))
  type Order = NonNullable<ReportSettings["order"]>
  const orderOf = (order: Order): Order =>
    once(order, ({ by }) => by).filter(({ by }) =>
      stays(by, columns.has(by) || isMeasure(by))
    )
  /** Свій порядок, від якого нічого не лишилось, порядку вище не вимикає. */
  const withOrder = <T extends { order?: Order | undefined }>(of: T): T => {
    if (of.order === undefined || of.order.length === 0) return of
    const order = orderOf(of.order)
    if (order.length > 0) return { ...of, order }
    const next = { ...of }
    delete next.order
    return next
  }
  /** Вимкнені відбори без тих, що вже не діють: чисел вони не міняли. */
  const asideOf = (list: ReportFilters): ReportFilters =>
    list.filter((one) => {
      if (holds(one)) return true
      for (const id of filterFields(one.where as Filter)) gone.add(id)
      return false
    })

  const rulesOf = (rules: readonly ReportRule[]): ReportRule[] =>
    rules.filter(({ when }) =>
      stays(when.attribute, reportFilterHolds(when, typeOf))
    )
  /** Своє частини чи поля без зниклого; відбори, що діють, лишаються як є. */
  const ownOf = <
    T extends {
      order?: Order | undefined
      off?: ReportFilters | undefined
      format?: ReportRule[] | undefined
    },
  >(
    of: T
  ): T => ({
    ...withOrder(of),
    ...(of.off === undefined ? {} : { off: asideOf(of.off) }),
    ...(of.format === undefined ? {} : { format: rulesOf(of.format) }),
  })
  /**
   * Дерево без зниклих вузлів: діти стають на місце вузла, а вузол, під яким
   * нікого не лишилось, — листок. Те саме з повтором предка: наступник міг уже
   * стояти над своїм попередником. Відбір такого вузла діяв і на дітей, тож
   * вузол із ним лишається — під своїм давнім `id`, поруч із предком не повтор.
   * З кількох полів рядка зникле відпадає саме, а на місце першого стає наступне.
   */
  const nodesOf = (
    nodes: readonly ReportNode[],
    was: readonly ReportNode[],
    above: readonly string[] = []
  ): ReportNode[] =>
    nodes.flatMap(({ rows = [], ...node }, i) => {
      const { field: old, rows: oldRows = [] } = was[i]!
      const taken = new Set(above)
      const here = reportNodeFields(node).filter((one) => {
        const key = reportGroupKey(one)
        const isHere = stays(one.field, columns.has(one.field))
        return isHere && !taken.has(key) && taken.add(key)
      })
      const [first, ...rest] = here.map(({ field }) => field)
      const isStuck =
        here[0]?.at.length !== 1 && (node.filters ?? []).length > 0
      const field = isStuck ? old : first
      if (field === undefined) return nodesOf(rows, oldRows, above)
      const beside = isStuck ? here.map((one) => one.field) : rest
      const { with: before, ...single } = { ...node, field }
      void before
      const own = ownOf({
        ...single,
        ...(beside.length === 0
          ? {}
          : { with: beside.map((one) => ({ field: one })) }),
      })
      const inside = nodesOf(rows, oldRows, [
        ...above,
        ...reportNodeFields(own).map(reportGroupKey),
      ])
      return [inside.length === 0 ? own : { ...own, rows: inside }]
    })

  const { variant, period, parts, measures, filters, order } = kept.settings
  const wasIn = choice.settings.parts
  const filled = {
    // Копія повна, тож варіант розробника, з якого її знято, їй не потрібен:
    // запит лише називає наявний.
    variant: report.variants.some(({ id }) => id === variant)
      ? variant
      : report.variants[0]!.id,
    period,
    parts: parts.map((part, p) => {
      const across = nodesOf(part.cols ?? [], wasIn[p]!.cols ?? [])
      const own = ownOf(part)
      delete own.cols
      return {
        ...own,
        rows: nodesOf(part.rows, wasIn[p]!.rows),
        // Без жодної колонки частина стає списком.
        ...(across.length === 0 ? {} : { cols: across }),
        ...(part.measures === undefined
          ? {}
          : { measures: measuresOf(part.measures) }),
      }
    }),
    measures: measuresOf(measures),
    ...(filters === undefined ? {} : { filters }),
    ...(order === undefined ? {} : { order: orderOf(order) }),
  }
  const judged = reportSettingsSchema.safeParse(filled)
  const settings = judged.success
    ? judged.data
    : { ...choice.settings, variant: filled.variant }

  const written = reportWritten(settings)
  for (const { filters: list = [] } of written)
    for (const { where } of list)
      for (const id of filterFields(where as Filter))
        stays(id, typeOf(id) !== undefined)
  const stuck = written.flatMap(({ at, filters: list = [], field }) => {
    // Поля немає — немає й рядків, які відбір звужував: діяти йому ні на що.
    const isGone = field !== undefined && !columns.has(field)
    return list.flatMap((one, i) =>
      isGone || !holds(one) ? [{ one, at: [...at, "filters", i] }] : []
    )
  })
  const off = asideOf(kept.off ?? [])

  const { screen } = kept.look ?? {}
  const whole: ReportLook = {
    ...kept.look,
    ...(screen === undefined ? {} : { screen: once(screen, (id) => id) }),
  }
  const look = fittingReportLook(report, columns, whole)
  for (const id of whole.screen ?? []) stays(id, look.screen!.includes(id))
  for (const rule of whole.format ?? [])
    stays(rule.when.attribute, look.format!.includes(rule))

  return {
    settings,
    ...(kept.off === undefined ? {} : { off }),
    ...(kept.look === undefined ? {} : { look }),
    gone: [...gone],
    moved,
    stuck: stuck.map(({ one }) => one),
    stuckAt: stuck.map(({ at }) => at),
    isEmpty: !judged.success,
  }
}
