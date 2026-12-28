import {
  createElement,
  Fragment,
  useId,
  type ReactElement,
  type ReactNode,
} from "react"
import type { ReportDrillGroup } from "simetra/model"
import { useTextOptions, useTexts } from "../../messages"
import { useTimeZone } from "../../catalog"
import { Select, type SelectProps } from "../../primitives/select"
import { fieldTitle } from "../report-fields"
import { partNames, partsOf } from "../sheet-part"
import type { ReportScreen } from "../use-report-screen"
import type { SettingsDraft } from "./settings-draft"
import type { SettingsTabProps } from "./settings-tabs"

/** Назви полів і груп звіту мовою інтерфейсу. */
export function useGroupTitles({ entry, titleOf }: ReportScreen) {
  const { message } = useTexts()
  return (group: ReportDrillGroup) =>
    fieldTitle(entry, group, { title: titleOf, message })
}

/**
 * The names of the tables, the same as over the sheet; the only one may have none,
 * and columns without a group yet are not in it.
 */
export function useTableNames(
  { entry, titleOf }: ReportScreen,
  { settings }: SettingsDraft
): readonly (string | undefined)[] {
  const options = { ...useTextOptions(), timezone: useTimeZone() }
  const parts = partsOf(settings).map(({ cols = [], ...part }) => ({
    ...part,
    cols: cols.filter(({ groups }) => groups.length > 0),
  }))
  return partNames(parts, { report: entry, title: titleOf, options })
}

export const Note = (props: { children?: string }): ReactElement =>
  createElement("p", { className: "simetra-settings__note" }, props.children)

/**
 * Why the report would not take a part of the copy, over that part. A reader hears
 * the first refusal once, from the bottom of the window, whatever tab is open.
 */
export function Refusals(props: {
  refusals: SettingsTabProps["refusals"]
  /** The part of the settings: the first step of the path. */
  of: string
}): ReactElement | null {
  const texts = props.refusals.flatMap(({ path, text }) =>
    path[0] === props.of ? text : []
  )
  if (texts.length === 0) return null
  return createElement(
    "ul",
    { className: "simetra-settings__refusals" },
    [...new Set(texts)].map((text) => createElement("li", { key: text }, text))
  )
}

/** Вибір, чию назву видно лише диктору: на екрані її каже місце. */
export function NamedSelect(
  props: Omit<SelectProps, "aria-labelledby"> & { label: ReactNode }
): ReactElement {
  const { label, ...select } = props
  const id = useId()
  return createElement(
    Fragment,
    null,
    createElement("span", { id, className: "simetra-hidden-text" }, label),
    createElement(Select, { ...select, "aria-labelledby": id })
  )
}

/** Вибір, що додає рядок: сам він нічого не тримає. */
export function Add(props: {
  label: string
  options: readonly { value: string; label: string }[]
  onAdd(value: string): void
}): ReactElement | null {
  const { label, options, onAdd } = props
  if (options.length === 0) return null
  return createElement(
    "div",
    { className: "simetra-settings__add" },
    createElement(NamedSelect, {
      ...{ label, options, value: null, emptyLabel: label },
      onChange: (value) => {
        if (value !== null) onAdd(value)
      },
    })
  )
}
