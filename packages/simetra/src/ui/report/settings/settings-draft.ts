import {
  GROUP_BY_MAX,
  reportGroupKey,
  reportStandardFieldOf,
  type ReportDrillGroup,
  type ReportLook,
  type ReportSettings,
} from "simetra/model"
import type { ReportChoice } from "simetra/data/react"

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

type Order = NonNullable<ReportSettings["order"]>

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
type Block = Part["rows"][number]
export type PartSide = "rows" | "cols"

/** One block of one table: where a group stands. */
export interface BlockPlace {
  readonly part: number
  readonly side: PartSide
  readonly block: number
}

export const blocksOf = (part: Part, side: PartSide): readonly Block[] =>
  part[side] ?? []

export const groupsOf = (
  { settings }: SettingsDraft,
  { part, side, block }: BlockPlace
): readonly ReportDrillGroup[] =>
  blocksOf(settings.parts[part]!, side)[block]!.groups

/** The fields of the groups of every table, each once: what can be ordered by. */
export const groupedFields = ({ settings }: SettingsDraft): string[] => [
  ...new Set(
    settings.parts.flatMap(({ rows, cols = [] }) =>
      [...rows, ...cols].flatMap(({ groups }) =>
        groups.map(({ field }) => field)
      )
    )
  ),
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

function changePart(
  draft: SettingsDraft,
  at: number,
  change: Partial<Record<PartSide, readonly Block[]>> & {
    measures?: readonly string[] | undefined
  }
): SettingsDraft {
  const { parts } = draft.settings
  const { rows, cols, measures } = { ...parts[at]!, ...change }
  // Прибраного немає разом із ключем, а ключі стоять, як у варіанта: налаштування
  // рівняють текстом.
  const part: Part = {
    rows: [...rows],
    ...(cols === undefined || cols.length === 0 ? {} : { cols: [...cols] }),
    ...(measures === undefined ? {} : { measures: [...measures] }),
  }
  return setParts(
    draft,
    parts.map((one, i) => (i === at ? part : one))
  )
}

export const setBlocks = (
  draft: SettingsDraft,
  { part, side }: Omit<BlockPlace, "block">,
  blocks: readonly Block[]
): SettingsDraft => changePart(draft, part, { [side]: blocks })

export const setGroups = (
  draft: SettingsDraft,
  place: BlockPlace,
  groups: readonly ReportDrillGroup[]
): SettingsDraft =>
  setBlocks(
    draft,
    place,
    blocksOf(draft.settings.parts[place.part]!, place.side).map((block, i) =>
      i === place.block ? { ...block, groups: [...groups] } : block
    )
  )

/** One more group inside the last one of the block. */
export function addGroup(
  draft: SettingsDraft,
  place: BlockPlace,
  group: ReportDrillGroup
): SettingsDraft {
  const next = setGroups(draft, place, [...groupsOf(draft, place), group])
  // Рядки періоду й документа стоять за часом: у ньому наростає залишок. Колонок
  // показник не впорядковує, а порядок спільний для всіх таблиць.
  return place.side === "rows" &&
    reportStandardFieldOf(group.field) !== undefined
    ? setOrder(next, [])
    : next
}

/**
 * The groups a block may still take. `isFull` — none, because a row and a column
 * have together as many as a report can.
 */
export function freeGroups(
  part: Part,
  { side, block }: Pick<BlockPlace, "side" | "block">,
  all: readonly ReportDrillGroup[]
): { readonly free: readonly ReportDrillGroup[]; readonly isFull: boolean } {
  const own = blocksOf(part, side)[block]?.groups ?? []
  // Разом групують блок рядків і блок колонок, а сусідні блоки одного боку — ні.
  const across = blocksOf(part, side === "rows" ? "cols" : "rows").map(
    ({ groups }) => groups
  )
  const longest = Math.max(0, ...across.map(({ length }) => length))
  if (own.length + longest >= GROUP_BY_MAX) return { free: [], isFull: true }
  const taken = new Set([own, ...across].flat().map(reportGroupKey))
  return {
    free: all.filter((one) => !taken.has(reportGroupKey(one))),
    isFull: false,
  }
}

/** The measures a table shows: its own or the shared ones. */
export const measuresOf = (
  { settings }: SettingsDraft,
  part: number
): readonly string[] => settings.parts[part]!.measures ?? settings.measures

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
): SettingsDraft => changePart(draft, part, { measures })

export const setView = (
  draft: SettingsDraft,
  view: Partial<SettingsDraft["look"]["view"]>
): SettingsDraft => ({
  ...draft,
  look: { ...draft.look, view: { ...draft.look.view, ...view } },
})

type Filters = SettingsDraft["off"]
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** The settings without one filter, in force or switched off. */
export function removeFilter(
  draft: SettingsDraft,
  filter: Filters[number]
): SettingsDraft {
  const { filters = [], order, ...settings } = draft.settings
  const without = (list: Filters) => {
    const at = list.findIndex((one) => same(one, filter))
    return at < 0 ? list : list.filter((_, i) => i !== at)
  }
  const kept = without(filters)
  return {
    ...draft,
    // Порядок ключів — як у `reportVariantSettings`: налаштування рівняють текстом.
    settings: {
      ...settings,
      ...(kept.length === 0 ? {} : { filters: kept }),
      ...(order === undefined ? {} : { order }),
    },
    off: kept === filters ? without(draft.off) : draft.off,
  }
}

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

/** The copy with the rule in force. */
export const addRule = (draft: SettingsDraft, rule: LookRule): SettingsDraft =>
  setRules(draft, setRule(draft.look.format, rule, true))
