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
function withOrder(
  { order: _, ...settings }: ReportSettings,
  order: Order
): ReportSettings {
  return order.length === 0 ? settings : { ...settings, order }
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
  const result = reportGroupSettings(draft.settings, group)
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
