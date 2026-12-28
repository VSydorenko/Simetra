import {
  REPORT_DEPTH_MAX,
  reportGroupKey,
  reportNodes,
  reportPlace,
  reportStandardFieldOf,
  type ReportDrillGroup,
  type ReportLook,
  type ReportNode,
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
export type PartSide = "rows" | "cols"

/**
 * A branch of the tree of a side, from the root to a leaf: the window shows it as
 * a block. The fields are the very nodes of the tree, so blocks beside each other
 * with one node on top are one branch again when the tree is written.
 */
export type Block = readonly ReportNode[]

/** One block of one table: where a group stands. */
export interface BlockPlace {
  readonly part: number
  readonly side: PartSide
  readonly block: number
}

/** The blocks of a side; a side without a field is one empty block. */
export function blocksOf(part: Part, side: PartSide): readonly Block[] {
  const nodes = part[side]
  if (nodes === undefined) return []
  if (nodes.length === 0) return [[]]
  return reportNodes(nodes).flatMap(({ chain, isLeaf }) =>
    isLeaf ? [chain] : []
  )
}

/** Дерево з гілок; порожня гілка місця в ньому не має. */
function treeOf(blocks: readonly Block[]): ReportNode[] {
  const roots: { node: ReportNode; inside: Block[] }[] = []
  for (const [node, ...inside] of blocks) {
    if (node === undefined) continue
    // Той самий вузол, а не те саме поле: двох сусідів з одним полем не зливати.
    if (roots.at(-1)?.node === node) roots.at(-1)!.inside.push(inside)
    else roots.push({ node, inside: [inside] })
  }
  return roots.map(({ node, inside }) => {
    const own = { ...node }
    delete own.rows
    const rows = treeOf(inside)
    return rows.length === 0 ? own : { ...own, rows }
  })
}

/** The fields of every table, each once: what can be ordered by. */
export const groupedFields = ({ settings }: SettingsDraft): string[] => [
  ...new Set(
    settings.parts.flatMap(({ rows, cols }) =>
      [...reportNodes(rows), ...reportNodes(cols)].map(
        ({ chain }) => chain.at(-1)!.field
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
  change: Partial<Pick<Part, "rows" | "cols" | "measures">>
): SettingsDraft {
  const { parts } = draft.settings
  const { rows, cols, measures, ...rest } = { ...parts[at]!, ...change }
  // Прибраного немає разом із ключем, а ключі стоять, як у варіанта: налаштування
  // рівняють текстом. Решту частини вікно не міняє, тож вона лишається.
  const part: Part = {
    rows,
    ...(cols === undefined ? {} : { cols }),
    ...(measures === undefined ? {} : { measures }),
    ...rest,
  }
  return setParts(
    draft,
    parts.map((one, i) => (i === at ? part : one))
  )
}

/** No blocks of columns — a list; an empty one — a table that waits for them. */
export const setBlocks = (
  draft: SettingsDraft,
  { part, side }: Omit<BlockPlace, "block">,
  blocks: readonly Block[]
): SettingsDraft =>
  changePart(draft, part, {
    [side]: side === "cols" && blocks.length === 0 ? undefined : treeOf(blocks),
  })

/** `blocks` — of the side as they stand in the window, the empty ones too. */
export const withGroups = (
  blocks: readonly Block[],
  at: number,
  groups: Block
): readonly Block[] => blocks.map((block, i) => (i === at ? groups : block))

export const setGroups = (
  draft: SettingsDraft,
  place: BlockPlace,
  groups: Block,
  blocks = blocksOf(draft.settings.parts[place.part]!, place.side)
): SettingsDraft =>
  setBlocks(draft, place, withGroups(blocks, place.block, groups))

/** One more group inside the last one of the block. */
export function addGroup(
  draft: SettingsDraft,
  place: BlockPlace,
  group: ReportDrillGroup,
  blocks = blocksOf(draft.settings.parts[place.part]!, place.side)
): SettingsDraft {
  const next = setGroups(draft, place, [...blocks[place.block]!, group], blocks)
  // Рядки періоду й документа стоять за часом: у ньому наростає залишок. Колонок
  // показник не впорядковує, а порядок спільний для всіх таблиць; власного
  // порядку частини він не міняв би, а той вікно не чіпає.
  return place.side === "rows" &&
    reportStandardFieldOf(group.field) !== undefined &&
    draft.settings.parts[place.part]!.order === undefined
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
  all: readonly ReportDrillGroup[],
  blocks = blocksOf(part, side)
): { readonly free: readonly ReportDrillGroup[]; readonly isFull: boolean } {
  const own = blocks[block] ?? []
  // Разом групують блок рядків і блок колонок, а сусідні блоки одного боку — ні.
  const across = blocksOf(part, side === "rows" ? "cols" : "rows")
  const longest = Math.max(0, ...across.map(({ length }) => length))
  if (own.length + longest >= REPORT_DEPTH_MAX)
    return { free: [], isFull: true }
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
