import {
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

// Вікно показує й править лише перший блок рядків першої частини; решту
// налаштувань воно лишає, як є.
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
  const left = new Set(
    next.settings.parts
      .flatMap(({ rows, cols = [] }) => [...rows, ...cols])
      .flatMap((one) => one.groups.map(({ field }) => field))
  )
  const gone = groupsOf(draft).flatMap(({ field }) =>
    left.has(field) ? [] : [field]
  )
  // Порядок спільний для всього звіту: зайвий він лише за полем, якого вже немає
  // ні в рядках, ні в колонках жодної частини.
  return setOrder(
    next,
    orderOf(next).filter(({ by }) => !gone.includes(by))
  )
}

/** One more group under the shown ones, by the rule of the menu of a number. */
export function addGroup(
  draft: SettingsDraft,
  group: ReportDrillGroup
): SettingsDraft {
  const result = reportGroupSettings(draft.settings, group, 0, 0)
  return "settings" in result ? { ...draft, settings: result.settings } : draft
}

/** Whether the settings take the group: the schema judges, as in `addGroup`. */
export const canAddGroup = (draft: SettingsDraft, group: ReportDrillGroup) =>
  addGroup(draft, group) !== draft

/** The measures the report shows: those of the part, when it has its own. */
export const measuresOf = ({ settings }: SettingsDraft): readonly string[] =>
  settings.parts[0]!.measures ?? settings.measures

/** Puts the measures where they stood: into the part or beside it. */
export function setMeasures(
  draft: SettingsDraft,
  measures: readonly string[]
): SettingsDraft {
  const { settings } = draft
  const [part, ...parts] = settings.parts
  return {
    ...draft,
    settings:
      part!.measures === undefined
        ? { ...settings, measures: [...measures] }
        : {
            ...settings,
            parts: [{ ...part!, measures: [...measures] }, ...parts],
          },
  }
}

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
