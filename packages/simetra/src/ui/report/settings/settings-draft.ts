import {
  reportGroupKey,
  reportNodeFields,
  reportNodes,
  reportPlace,
  reportTimeNode,
  reportTreeFields,
  type ReportLook,
  type ReportNode,
  type ReportSettings,
} from "simetra/model"
import type { ReportChoice } from "simetra/data/react"
import {
  structureOf,
  withNode,
  type StructureChange,
  type StructureItem,
} from "./structure"

/*
 * Копія налаштувань, яку міняє вікно: чисті функції без React. Звіт дістає її
 * лише з «Сформувати».
 */

/** What the window edits: the settings and the whole look. */
export interface SettingsDraft {
  readonly settings: ReportSettings
  readonly off: NonNullable<ReportChoice["off"]>
  readonly look: Required<ReportLook>
}

export type Order = NonNullable<ReportSettings["order"]>

/** Без порожнього переліку: варіант його теж не має, і текст був би іншим. */
function withOrder(settings: ReportSettings, order: Order): ReportSettings {
  const next = { ...settings, order }
  if (order.length === 0) delete (next as Partial<typeof next>).order
  return next
}

export const orderOf = ({ settings }: SettingsDraft): Order =>
  settings.order ?? []

export const setOrder = (
  draft: SettingsDraft,
  order: Order
): SettingsDraft => ({
  ...draft,
  settings: withOrder(draft.settings, order),
})

type Part = ReportSettings["parts"][number]
/** The fields of one table, each once. */
export const fieldsOf = (part: Pick<Part, "rows" | "cols">) => [
  ...new Set(reportTreeFields([part]).map(({ field }) => field)),
]

/** The fields of every table, each once: what can be ordered by. */
export const groupedFields = ({ settings }: SettingsDraft): string[] => [
  ...new Set(settings.parts.flatMap(fieldsOf)),
]

/** Порядок за полем, за яким уже не групує жодна таблиця, нічого не впорядковує. */
export function setParts(
  draft: SettingsDraft,
  parts: readonly Part[]
): SettingsDraft {
  const next = {
    ...draft,
    settings: { ...draft.settings, parts: [...parts] },
  }
  const left = groupedFields(next)
  const gone = groupedFields(draft).filter((field) => !left.includes(field))
  return gone.length === 0
    ? next
    : setOrder(
        next,
        orderOf(next).filter(({ by }) => !gone.includes(by))
      )
}

// Порядок ключів схеми: налаштування рівняють текстом.
const PART_KEYS = [
  ...(["rows", "cols", "measures", "order", "filters"] as const),
  ...(["title", "off", "format"] as const),
] as const satisfies readonly (keyof Part)[]

/** Прибраного у зміненій частині немає разом із ключем. */
function changePart(
  draft: SettingsDraft,
  at: number,
  change: { readonly [K in keyof Part]?: Part[K] | undefined }
): SettingsDraft {
  return setParts(
    draft,
    draft.settings.parts.map((one, i) => {
      if (i !== at) return one
      const next = { ...one, ...change }
      for (const key of PART_KEYS) {
        const value = next[key]
        // Наново в кінець: ключ, якого не було, став би не на своє місце.
        delete next[key]
        if (value !== undefined) Object.assign(next, { [key]: value })
      }
      return next as Part
    })
  )
}

/** The settings with another structure; `selected` — the field put into it. */
export function setStructure(
  draft: SettingsDraft,
  { parts, selected }: StructureChange,
  /** Given when the selected field has just come: what is a measure. */
  isMeasure?: (id: string) => boolean
): SettingsDraft {
  const next = setParts(draft, parts)
  if (isMeasure === undefined) return next
  const item = structureOf(parts).get(selected)
  if (
    item?.kind !== "field" ||
    item.side !== "rows" ||
    item.field.order !== undefined
  )
    return next
  // Рядки періоду й документа стоять за часом: у ньому наростає залишок. Порядок
  // людини лишається, свій дістає лише нове поле.
  // Порядок поля, у якому стоїть нове, діє лише на рядки того поля.
  const { order } = reportPlace(next.settings, item.at)
  const timed = reportTimeNode(item.field, order, isMeasure)
  return timed === item.field
    ? next
    : setParts(next, withNode(parts, item, timed))
}

type Filters = readonly SettingsDraft["off"][number][]

const some = <T>(list: readonly T[]): T[] | undefined =>
  list.length === 0 ? undefined : [...list]

/** The filters of the whole report, in force and switched off. */
export function setFilters(
  draft: SettingsDraft,
  filters: Filters,
  off: Filters
): SettingsDraft {
  const { filters: before, order, ...settings } = draft.settings
  void before
  return {
    ...draft,
    // Порядок ключів — як у `reportStartSettings`: налаштування рівняють текстом.
    settings: {
      ...settings,
      ...(filters.length === 0 ? {} : { filters: [...filters] }),
      ...(order === undefined ? {} : { order }),
    },
    off: [...off],
  }
}

/** The filters of one table, added to those of the whole report. */
export const setPartFilters = (
  draft: SettingsDraft,
  part: number,
  filters: Filters,
  off: Filters
): SettingsDraft =>
  changePart(draft, part, { filters: some(filters), off: some(off) })

/** The order of one table; `undefined` — the shared one again. */
export const setPartOrder = (
  draft: SettingsDraft,
  part: number,
  order: Order | undefined
): SettingsDraft => changePart(draft, part, { order: order && [...order] })

/** The rules of one table, over those of the whole report. */
export const setPartRules = (
  draft: SettingsDraft,
  part: number,
  format: readonly LookRule[]
): SettingsDraft => changePart(draft, part, { format: some(format) })

/** What a field has of its own; `undefined` takes it away. */
export type FieldOwn = {
  readonly [K in "order" | "filters" | "off" | "format"]?:
    NonNullable<ReportNode[K]> | undefined
}

export const setFieldOwn = (
  draft: SettingsDraft,
  item: Extract<StructureItem, { kind: "field" }>,
  own: FieldOwn
): SettingsDraft => {
  const next: ReportNode = { ...item.field, ...own }
  for (const key of ["order", "filters", "off", "format"] as const)
    if (next[key]?.length === 0) delete next[key]
  return setParts(draft, withNode(draft.settings.parts, item, next))
}

/** The title of one table; an empty one gives the name of its fields back. */
export const setTitle = (
  draft: SettingsDraft,
  part: number,
  title: Part["title"]
): SettingsDraft =>
  changePart(draft, part, { title: title === "" ? undefined : title })

/** The measures a table shows: its own or the shared ones. */
export const measuresOf = (
  { settings }: SettingsDraft,
  part: number
): readonly string[] => reportPlace(settings, part).measures

export const setMeasures = (
  draft: SettingsDraft,
  measures: readonly string[]
): SettingsDraft => ({
  ...draft,
  settings: { ...draft.settings, measures: [...measures] },
})

/** The measures of one table; `undefined` — the shared ones again. */
export const setOwnMeasures = (
  draft: SettingsDraft,
  part: number,
  measures: readonly string[] | undefined
): SettingsDraft =>
  changePart(draft, part, {
    measures: measures && [...measures],
  })

export const setView = (
  draft: SettingsDraft,
  view: Partial<SettingsDraft["look"]["view"]>
): SettingsDraft => ({
  ...draft,
  look: { ...draft.look, view: { ...draft.look.view, ...view } },
})

/**
 * Stripes are usual, so «on» is no value: looks are compared as texts, and a
 * look with the stripes off and on again is the same look.
 */
export const setStripes = (
  draft: SettingsDraft,
  isOn: boolean
): SettingsDraft => {
  const view = { ...draft.look.view }
  delete view.stripes
  return {
    ...draft,
    look: {
      ...draft.look,
      view: isOn ? view : { ...view, stripes: false },
    },
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** `usual` — the order of the screen without a change: a field comes back to it. */
export const setScreen = (
  draft: SettingsDraft,
  field: string,
  isOn: boolean,
  usual: readonly string[]
): SettingsDraft => {
  const others = draft.look.screen.filter((one) => one !== field)
  const before = usual.slice(0, Math.max(0, usual.indexOf(field)))
  // Місце — одразу за останнім із тих, що звично стоять перед ним.
  const at = usual.includes(field)
    ? Math.max(0, ...others.map((one, i) => (before.includes(one) ? i + 1 : 0)))
    : others.length
  return {
    ...draft,
    look: {
      ...draft.look,
      screen: isOn
        ? [...others.slice(0, at), field, ...others.slice(at)]
        : others,
    },
  }
}

export type LookRule = Required<ReportLook>["format"][number]

export const setRules = (
  draft: SettingsDraft,
  format: readonly LookRule[]
): SettingsDraft => ({ ...draft, look: { ...draft.look, format: [...format] } })

export const sameRule = (a: LookRule, b: LookRule) =>
  same(a.when, b.when) && a.style === b.style

/** The rules with this one in force, or without a rule of its condition. */
export function setRule(
  format: readonly LookRule[],
  rule: LookRule,
  isOn: boolean
): LookRule[] {
  const at = format.findIndex((one) => same(one.when, rule.when))
  if (!isOn) return format.filter((_, i) => i !== at)
  return at < 0
    ? [...format, rule]
    : format.map((one, i) => (i === at ? rule : one))
}

/**
 * The rules after one more: the same one again is taken away, another style of the
 * same condition takes the place of the first.
 */
export function withRule(
  format: readonly LookRule[],
  rule: LookRule
): LookRule[] {
  return setRule(format, rule, !format.some((one) => sameRule(one, rule)))
}

/**
 * Where rules are kept: the path of a table or of a field in the settings, such as
 * `["parts", 0, "rows", 1]`; `[]` — the look of the whole report.
 */
export type RulesPlace = readonly PropertyKey[]

/** The settings with other rules in one table or in one field. */
export function withRulesIn(
  settings: ReportSettings,
  at: RulesPlace,
  change: (rules: readonly LookRule[]) => readonly LookRule[]
): ReportSettings {
  const walk = (one: unknown, [key, ...rest]: RulesPlace): unknown => {
    if (key === undefined) {
      const { format, ...own } = one as Pick<ReportNode, "format">
      const next = change(rulesOf({ format }))
      return next.length === 0 ? own : { ...own, format: [...next] }
    }
    return Array.isArray(one)
      ? one.map((each, i) => (i === key ? walk(each, rest) : each))
      : {
          ...(one as object),
          [key]: walk((one as Record<PropertyKey, unknown>)[key], rest),
        }
  }
  return walk(settings, at) as ReportSettings
}

/**
 * Whether the place is the same in both: the same fields in the whole table, for a
 * list and a table have no name to be told by.
 */
export function hasSamePlace(
  a: ReportSettings,
  b: ReportSettings,
  at: RulesPlace
): boolean {
  const shape = ({ parts }: ReportSettings) => {
    const part = parts[Number(at[1])]
    return (
      part &&
      JSON.stringify(
        [part.rows, part.cols].map(
          (nodes) =>
            nodes &&
            reportNodes(nodes).map(({ node, chain }) => [
              node,
              reportNodeFields(chain.at(-1)!).map(reportGroupKey),
            ])
        )
      )
    )
  }
  return at.length === 0 || (!!shape(a) && shape(a) === shape(b))
}

/** Правила місця: схема їх уже судила, а тип значення в ній ширший. */
export const rulesOf = ({
  format = [],
}: Pick<ReportNode, "format">): readonly LookRule[] =>
  format as readonly LookRule[]

/** The copy with the rule in force for the item: the report, a table or a field. */
export function withRuleAt(
  draft: SettingsDraft,
  item: StructureItem | undefined,
  rule: LookRule
): SettingsDraft {
  if (item?.kind === "part")
    return setPartRules(draft, item.at, setRule(rulesOf(item.part), rule, true))
  if (item?.kind === "field")
    return setFieldOwn(draft, item, {
      format: setRule(rulesOf(item.field), rule, true),
    })
  return setRules(draft, setRule(draft.look.format, rule, true))
}
