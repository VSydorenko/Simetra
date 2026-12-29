import {
  createElement,
  Fragment,
  useId,
  useMemo,
  type ReactElement,
  type ReactNode,
} from "react"
import { useCanEach } from "simetra/data/react"
import type { ReportDrillGroup } from "simetra/model"
import { useTextOptions, useTexts } from "../../messages"
import { useCatalogIndex, useTimeZone } from "../../catalog"
import { Select, type SelectProps } from "../../primitives/select"
import { fieldTitle } from "../report-fields"
import { partNames, partsOf } from "../sheet-part"
import type { ReportScreen } from "../use-report-screen"
import type { SettingsDraft } from "./settings-draft"
import type { SettingsTabProps } from "./settings-tabs"

/**
 * The report for the words of the window: a field behind an object closed to the
 * person is called unavailable. Known limitation: an object with a scope counts as
 * readable, for a report covers every scope and the screen does not know them.
 */
export function useReportOf({ entry }: Pick<ReportScreen, "entry">) {
  const catalog = useCatalogIndex()
  const objects = useMemo(() => [...catalog.byId.values()], [catalog])
  const answers = useCanEach(
    "read",
    objects.map(({ kind, name }) => ({ object: `${kind}.${name}` }))
  )
  return useMemo(() => {
    // «Ще невідомо» — не «заборонено»: закритий лише об'єкт без жодного права.
    const closed = new Set(
      objects.flatMap(({ id }, i) => (answers[i] === "denied" ? id : []))
    )
    return {
      ...{ report: entry, catalog },
      isReadable: ({ id }: { readonly id: string }) => !closed.has(id),
    }
  }, [entry, catalog, objects, answers])
}

/** Назви полів і груп звіту мовою інтерфейсу. */
export function useGroupTitles(screen: Pick<ReportScreen, "entry">) {
  const of = useReportOf(screen)
  const options = useTextOptions()
  return (group: ReportDrillGroup) => fieldTitle(of, group, options)
}

// Назва двох недоступних полів одне в одному: справжня частина такої не має.
const NOWHERE = { field: "", rows: [{ field: "" }] }

/** How the window calls a table. */
export interface TableName {
  /** As over the sheet; the only one of a report may have none. */
  readonly name: string | undefined
  /** With what it is, also of the only one: a list or a table and its fields. */
  readonly title: string
}

/**
 * The names of the tables, the same as over the sheet; columns without a group yet
 * are not in them, and a table without any group is called new.
 */
export function useTableNames(
  { entry, titleOf }: Pick<ReportScreen, "entry" | "titleOf">,
  { settings }: SettingsDraft
): readonly TableName[] {
  const { message } = useTexts()
  const of = useReportOf({ entry })
  const options = { ...useTextOptions(), timezone: useTimeZone() }
  const parts = partsOf(settings)
  const words = { ...of, title: titleOf, options }
  const names = partNames(parts, words)
  // Єдину частину над аркушем називає сам звіт, а в дереві назва потрібна й їй:
  // її дає сусідство з частиною, схожої на яку не буває.
  const alone = (part: (typeof parts)[number]) =>
    partNames([part, { rows: [NOWHERE], measures: [] }], words)[0]!
  let fresh = 0
  return settings.parts.map(({ rows, cols, title }, i) => {
    const isNew = !title && cols?.length === 0 && rows.length === 0
    if (isNew) {
      fresh += 1
      const name = `${message("report.newTable")}${fresh === 1 ? "" : ` (${fresh})`}`
      return { name, title: name }
    }
    const kind = message(cols === undefined ? "report.list" : "report.table")
    const name = names[i]
    return { name, title: `${kind}: ${name ?? alone(parts[i]!)}` }
  })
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

/** Why the report would not take the selected place itself. */
export const PlaceRefusal = (props: {
  text: string | undefined
}): ReactElement | null =>
  props.text === undefined
    ? null
    : createElement(
        "ul",
        { className: "simetra-settings__refusals" },
        createElement("li", null, props.text)
      )
