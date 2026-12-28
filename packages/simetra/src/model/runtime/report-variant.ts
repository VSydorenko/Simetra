import { z } from "zod"
import type { CatalogEntryAttribute } from "./catalog"
import {
  fittingReportLook,
  reportFilterHolds,
  reportLookSchema,
  reportMemberType,
  type CatalogEntryReport,
  type ReportLook,
} from "./catalog-report"
import type { Filter } from "./read"
import {
  filterFields,
  reportGroupKey,
  reportSettingsSchema,
  reportWritten,
  type ReportNode,
  type ReportSettings,
} from "./report"

/*
 * Вибране в звіті, що пережило оголошення: збережений варіант людини, вибране на
 * пристрої чи в стані переходу. Правила в усіх одні: зникле відпадає й названо, а
 * відбір, який більше не діє, зупиняє звіт — без нього числа мовчки ширші.
 */

type ReportFilters = NonNullable<ReportSettings["filters"]>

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
  names: z.record(z.string().max(200), z.string().max(400)).optional(),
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
   * parts too: the very members of `settings.filters` and of `filters` of its
   * parts. They stay there, and the report is not formed until the person
   * decides: without them the numbers would silently be wider.
   */
  readonly stuck: ReportFilters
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

const renamed = (node: Filter, nameOf: (id: string) => string): Filter =>
  "and" in node
    ? { and: node.and.map((one) => renamed(one, nameOf)) }
    : "or" in node
      ? { or: node.or.map((one) => renamed(one, nameOf)) }
      : "not" in node
        ? { not: renamed(node.not, nameOf) }
        : { ...node, attribute: nameOf(node.attribute) }

/** Перше з однакових: наступник міг уже стояти поруч зі своїм попередником. */
const once = <T>(list: readonly T[], keyOf: (one: T) => string): T[] => {
  const seen = new Set<string>()
  return list.filter((one) => {
    const key = keyOf(one)
    return !seen.has(key) && seen.add(key)
  })
}

/**
 * The choice without what the report no longer has. `columns` — of
 * `reportFieldColumns`.
 */
export function fittingReportChoice(
  report: Pick<CatalogEntryReport, "fields" | "measures" | "variants">,
  columns: ReadonlyMap<string, CatalogEntryAttribute>,
  kept: KeptReportChoice
): FittingReportChoice {
  const next = successors(report)
  const moved = new Map<string, string>()
  const nameOf = (id: string) => {
    const now = next.get(id)
    if (now === undefined) return id
    moved.set(id, now)
    return now
  }
  const gone = new Set<string>()
  const isMeasure = (id: string) => report.measures.some((one) => one.id === id)
  const stays = (id: string, is: boolean) => {
    if (!is) gone.add(id)
    return is
  }
  const filtersOf = (list: ReportFilters): ReportFilters =>
    list.map((one) => ({
      ...one,
      where: renamed(one.where as Filter, nameOf),
    })) as ReportFilters
  const typeOf = reportMemberType(report, columns)
  const holds = ({ where }: ReportFilters[number]) =>
    reportFilterHolds(where as Filter, typeOf)

  const measuresOf = (list: readonly string[]) =>
    once(list.map(nameOf), (id) => id).filter((id) => stays(id, isMeasure(id)))
  type Order = NonNullable<ReportSettings["order"]>
  const orderOf = (order: Order): Order =>
    once(
      order.map((one) => ({ ...one, by: nameOf(one.by) })),
      ({ by }) => by
    ).filter(({ by }) => stays(by, columns.has(by) || isMeasure(by)))
  /**
   * Дерево без зниклих вузлів: діти стають на місце вузла, а вузол, під яким
   * нікого не лишилось, — листок. Те саме з повтором предка: наступник міг уже
   * стояти над своїм попередником.
   */
  const nodesOf = (
    nodes: readonly ReportNode[],
    above: readonly string[] = []
  ): ReportNode[] =>
    nodes.flatMap(({ rows = [], ...node }) => {
      const own = { ...node, field: nameOf(node.field) }
      const key = reportGroupKey(own)
      const isHere =
        stays(own.field, columns.has(own.field)) && !above.includes(key)
      const inside = nodesOf(rows, isHere ? [...above, key] : above)
      if (!isHere) return inside
      return [inside.length === 0 ? own : { ...own, rows: inside }]
    })
  /** Вимкнені відбори без тих, що вже не діють: чисел вони не міняли. */
  const asideOf = (list: ReportFilters): ReportFilters =>
    filtersOf(list).filter((one) => {
      if (holds(one)) return true
      for (const id of filterFields(one.where as Filter)) gone.add(id)
      return false
    })

  const { variant, period, parts, measures, filters, order } = kept.settings
  const filled = {
    // Копія повна, тож варіант розробника, з якого її знято, їй не потрібен:
    // запит лише називає наявний.
    variant: report.variants.some(({ id }) => id === variant)
      ? variant
      : report.variants[0]!.id,
    period,
    parts: parts.map((part) => {
      const across = nodesOf(part.cols ?? [])
      const own = { ...part }
      delete own.cols
      return {
        ...own,
        rows: nodesOf(part.rows),
        // Без жодної колонки частина стає списком.
        ...(across.length === 0 ? {} : { cols: across }),
        ...(part.measures === undefined
          ? {}
          : { measures: measuresOf(part.measures) }),
        ...(part.filters === undefined
          ? {}
          : { filters: filtersOf(part.filters) }),
        ...(part.order === undefined ? {} : { order: orderOf(part.order) }),
        ...(part.off === undefined ? {} : { off: asideOf(part.off) }),
      }
    }),
    measures: measuresOf(measures),
    ...(filters === undefined ? {} : { filters: filtersOf(filters) }),
    ...(order === undefined ? {} : { order: orderOf(order) }),
  }
  const judged = reportSettingsSchema.safeParse(filled)
  const settings = judged.success
    ? judged.data
    : { ...kept.settings, variant: filled.variant }

  const inForce = reportWritten(settings).flatMap(
    ({ filters: list = [] }) => list
  )
  for (const { where } of inForce)
    for (const id of filterFields(where as Filter))
      stays(id, typeOf(id) !== undefined)
  const off = asideOf(kept.off ?? [])

  const { screen, view, format } = kept.look ?? {}
  const whole: ReportLook = {
    ...(screen === undefined
      ? {}
      : { screen: once(screen.map(nameOf), (id) => id) }),
    ...(view === undefined ? {} : { view }),
    ...(format === undefined
      ? {}
      : {
          format: format.map((rule) => ({
            ...rule,
            when: { ...rule.when, attribute: nameOf(rule.when.attribute) },
          })),
        }),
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
    stuck: inForce.filter((one) => !holds(one)),
    isEmpty: !judged.success,
  }
}
