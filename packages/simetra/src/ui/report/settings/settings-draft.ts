import {
  reportGroupKey,
  reportGroupSettings,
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

/** The list with the item one place earlier or later. */
export function moved<T>(list: readonly T[], at: number, by: -1 | 1): T[] {
  const next = [...list]
  const [item] = next.splice(at, 1)
  next.splice(at + by, 0, item!)
  return next
}

// Рушій бере одну частину з одним блоком рядків.
export const groupsOf = ({
  settings,
}: SettingsDraft): readonly ReportDrillGroup[] =>
  settings.parts[0]!.rows[0]!.groups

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

export function setGroups(
  draft: SettingsDraft,
  groups: readonly ReportDrillGroup[]
): SettingsDraft {
  const { settings } = draft
  const [part, ...parts] = settings.parts
  const [block, ...blocks] = part!.rows
  const gone = groupsOf(draft)
    .map(({ field }) => field)
    .filter((field) => groups.every((one) => one.field !== field))
  const next = {
    ...draft,
    settings: {
      ...settings,
      parts: [
        { ...part!, rows: [{ ...block!, groups: [...groups] }, ...blocks] },
        ...parts,
      ],
    },
  }
  // Порядок за групою, якої вже немає, нічого не впорядковує.
  return setOrder(
    next,
    orderOf(next).filter(({ by }) => !gone.includes(by))
  )
}

export const hasGroup = (draft: SettingsDraft, group: ReportDrillGroup) =>
  groupsOf(draft).some((one) => reportGroupKey(one) === reportGroupKey(group))

/** One more group under the rest, by the rule of the menu of a number. */
export function addGroup(
  draft: SettingsDraft,
  group: ReportDrillGroup
): SettingsDraft {
  const result = reportGroupSettings(draft.settings, group, 0)
  return "settings" in result ? { ...draft, settings: result.settings } : draft
}

export const setMeasures = (
  draft: SettingsDraft,
  measures: readonly string[]
): SettingsDraft => ({
  ...draft,
  settings: { ...draft.settings, measures: [...measures] },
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

export const setScreen = (
  draft: SettingsDraft,
  field: string,
  isOn: boolean
): SettingsDraft => {
  const others = draft.look.screen.filter((one) => one !== field)
  return {
    ...draft,
    look: { ...draft.look, screen: isOn ? [...others, field] : others },
  }
}

export type LookRule = Required<ReportLook>["format"][number]

export const setRules = (
  draft: SettingsDraft,
  format: readonly LookRule[]
): SettingsDraft => ({ ...draft, look: { ...draft.look, format: [...format] } })

/**
 * The rules after one more: the same one again is taken away, another style of the
 * same condition takes the place of the first.
 */
export function withRule(
  format: readonly LookRule[],
  rule: LookRule
): LookRule[] {
  const at = format.findIndex((one) => same(one.when, rule.when))
  if (at < 0) return [...format, rule]
  if (format[at]!.style === rule.style) return format.filter((_, i) => i !== at)
  return format.map((one, i) => (i === at ? rule : one))
}
