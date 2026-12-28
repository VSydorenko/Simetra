import { createElement, Fragment, useId, type ReactElement } from "react"
import {
  REPORT_LAYOUTS,
  REPORT_PALETTES,
  REPORT_PERIOD_STEPS,
  REPORT_TOTALS,
  reportGroupKey,
  reportStandardFieldOf,
  type CatalogEntryReport,
  type ReportDrillGroup,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useCatalogIndex } from "../../catalog"
import { useTexts } from "../../messages"
import { Select, type SelectProps } from "../../primitives/select"
import { actionColumns, fieldTitle } from "../report-fields"
import type { ReportScreen } from "../use-report-screen"
import {
  addGroup,
  groupsOf,
  hasGroup,
  moved,
  orderOf,
  setGroups,
  setMeasures,
  setOrder,
  setView,
  type SettingsDraft,
} from "./settings-draft"
import { SettingRows } from "./setting-rows"

export interface SettingsTabProps {
  readonly screen: ReportScreen
  readonly draft: SettingsDraft
  onChange(this: void, draft: SettingsDraft): void
}

/** Назви полів і груп звіту мовою інтерфейсу. */
function useGroupTitles({ entry, titleOf }: ReportScreen) {
  const { message } = useTexts()
  return (group: ReportDrillGroup) =>
    fieldTitle(entry, group, { title: titleOf, message })
}

/** Усі групи, які звіт може дати: поля, кроки періоду, документ. */
function useAllGroups(entry: CatalogEntryReport): ReportDrillGroup[] {
  const catalog = useCatalogIndex()
  return [...actionColumns({ report: entry, catalog }).keys()].flatMap(
    (field): ReportDrillGroup[] =>
      reportStandardFieldOf(field) === "period"
        ? [...REPORT_PERIOD_STEPS].reverse().map((step) => ({ field, step }))
        : [{ field }]
  )
}

const note = (text: string) =>
  createElement("p", { className: "simetra-settings__note" }, text)

/** Вибір, чию назву видно лише диктору: на екрані її каже місце. */
function NamedSelect(
  props: Omit<SelectProps, "aria-labelledby"> & { label: string }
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
function Add(props: {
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

/** The groups of the rows, one under another. */
export function StructureTab(props: SettingsTabProps): ReactElement {
  const { screen, draft, onChange } = props
  const { message } = useTexts()
  const titleOf = useGroupTitles(screen)
  const groups = groupsOf(draft)
  const free = useAllGroups(screen.entry).filter((one) => !hasGroup(draft, one))
  const step = (at: number, by: -1 | 1) =>
    at + by < 0 || at + by >= groups.length
      ? undefined
      : () => onChange(setGroups(draft, moved(groups, at, by)))
  return createElement(
    Fragment,
    null,
    note(message("report.structureNote")),
    createElement(SettingRows, {
      label: message("report.structure"),
      empty: message("report.noGroups"),
      rows: groups.map((group, at) => ({
        ...{ key: reportGroupKey(group), title: titleOf(group), level: at },
        ...{ onUp: step(at, -1), onDown: step(at, 1) },
        onRemove: () =>
          onChange(
            setGroups(
              draft,
              groups.filter((_, i) => i !== at)
            )
          ),
      })),
    }),
    createElement(Add, {
      label: message("report.addGroup"),
      options: free.map((one) => ({
        ...{ value: reportGroupKey(one), label: titleOf(one) },
      })),
      onAdd: (key) => {
        const group = free.find((one) => reportGroupKey(one) === key)
        if (group !== undefined) onChange(addGroup(draft, group))
      },
    })
  )
}

/** The measures: the shown ones first, in their order. */
export function MeasuresTab(props: SettingsTabProps): ReactElement {
  const { screen, draft, onChange } = props
  const { entry, titleOf } = screen
  const { message } = useTexts()
  const id = useId()
  const { measures: shown } = draft.settings
  const all = [
    ...shown,
    ...entry.measures.flatMap((one) => (shown.includes(one.id) ? [] : one.id)),
  ]
  const step = (at: number, by: -1 | 1) =>
    at >= shown.length || at + by < 0 || at + by >= shown.length
      ? undefined
      : () => onChange(setMeasures(draft, moved(shown, at, by)))
  return createElement(SettingRows, {
    label: message("report.measures"),
    rows: all.map((measure, at) => {
      const title = titleOf(entry.measures.find((one) => one.id === measure)!)
      const isOn = at < shown.length
      return {
        ...{ key: measure, title },
        face: createElement(
          "label",
          { className: "simetra-settings__check" },
          createElement("input", {
            ...{ type: "checkbox", id: `${id}-${measure}`, checked: isOn },
            onChange: () =>
              onChange(
                setMeasures(
                  draft,
                  isOn
                    ? shown.filter((one) => one !== measure)
                    : [...shown, measure]
                )
              ),
          }),
          title
        ),
        ...{ onUp: step(at, -1), onDown: step(at, 1) },
      }
    }),
  })
}

/** What the rows are ordered by, the first member first. */
export function OrderTab(props: SettingsTabProps): ReactElement {
  const { screen, draft, onChange } = props
  const { entry } = screen
  const { message } = useTexts()
  const groupTitle = useGroupTitles(screen)
  const order = orderOf(draft)
  const nameOf = (by: string) => {
    const measure = entry.measures.find(({ id }) => id === by)
    return measure === undefined
      ? groupTitle({ field: by })
      : screen.titleOf(measure)
  }
  // Поле, за яким не групують, рядків не впорядкує.
  const fields = groupsOf(draft).map(({ field }) => field)
  const free = [
    ...new Set([...entry.measures.map(({ id }) => id), ...fields]),
  ].filter((by) => order.every((one) => one.by !== by))
  const step = (at: number, by: -1 | 1) =>
    at + by < 0 || at + by >= order.length
      ? undefined
      : () => onChange(setOrder(draft, moved(order, at, by)))
  return createElement(
    Fragment,
    null,
    note(message("report.orderNote")),
    createElement(SettingRows, {
      label: message("report.order"),
      rows: order.map(({ by, direction }, at) => ({
        ...{ key: by, title: nameOf(by) },
        children: createElement(NamedSelect, {
          label: `${message("report.direction")}: ${nameOf(by)}`,
          options: [
            { value: "asc", label: message("report.ascending") },
            { value: "desc", label: message("report.descending") },
          ],
          value: direction,
          onChange: (next) =>
            onChange(
              setOrder(
                draft,
                order.map((one, i) =>
                  i === at
                    ? { by, direction: next === "desc" ? "desc" : "asc" }
                    : one
                )
              )
            ),
        }),
        ...{ onUp: step(at, -1), onDown: step(at, 1) },
        onRemove: () =>
          onChange(
            setOrder(
              draft,
              order.filter((_, i) => i !== at)
            )
          ),
      })),
    }),
    createElement(Add, {
      label: message("report.addOrder"),
      options: free.map((by) => ({ value: by, label: nameOf(by) })),
      onAdd: (by) =>
        onChange(setOrder(draft, [...order, { by, direction: "asc" }])),
    })
  )
}

const PALETTES = {
  blue: "report.paletteBlue",
  green: "report.paletteGreen",
  warm: "report.paletteWarm",
  mixed: "report.paletteMixed",
  none: "report.paletteNone",
} as const satisfies Record<(typeof REPORT_PALETTES)[number], MessageKey>
const LAYOUTS = {
  steps: "report.layoutSteps",
  columns: "report.layoutColumns",
} as const satisfies Record<(typeof REPORT_LAYOUTS)[number], MessageKey>
const TOTALS = {
  bottom: "report.totalBottom",
  top: "report.totalTop",
} as const satisfies Record<(typeof REPORT_TOTALS)[number], MessageKey>

/** The look of the sheet: the palette, the place of the groups and of the total. */
export function LookTab(props: SettingsTabProps): ReactElement {
  const { draft, onChange } = props
  const { message } = useTexts()
  const id = useId()
  const { view } = draft.look
  const choice = <T extends string>(
    label: MessageKey,
    words: Readonly<Record<T, MessageKey>>,
    list: readonly T[],
    value: T,
    choose: (value: T) => void
  ) => {
    const labelId = `${id}-${label}`
    return createElement(
      Fragment,
      null,
      createElement("span", { id: labelId }, message(label)),
      createElement(Select, {
        "aria-labelledby": labelId,
        options: list.map((one) => ({
          value: one,
          label: message(words[one]),
        })),
        value,
        onChange: (next) => {
          const found = list.find((one) => one === next)
          if (found !== undefined) choose(found)
        },
      })
    )
  }
  return createElement(
    "div",
    { className: "simetra-settings__grid" },
    createElement("span", { id: `${id}-palette` }, message("report.palette")),
    createElement(
      "div",
      { role: "radiogroup", "aria-labelledby": `${id}-palette` },
      REPORT_PALETTES.map((palette) =>
        createElement(
          "label",
          { key: palette, className: "simetra-settings__check" },
          createElement("input", {
            ...{ type: "radio", name: `${id}-palette`, value: palette },
            checked: view.palette === palette,
            onChange: () => onChange(setView(draft, { palette })),
          }),
          createElement("span", null, message(PALETTES[palette])),
          createElement(
            "span",
            {
              ...{ "aria-hidden": true, "data-palette": palette },
              className: "simetra-swatch",
            },
            [0, 1, 2, 3].map((i) => createElement("i", { key: i }))
          )
        )
      )
    ),
    choice(
      ...(["report.layout", LAYOUTS, REPORT_LAYOUTS, view.layout] as const),
      (layout) => onChange(setView(draft, { layout }))
    ),
    choice(
      ...(["report.total", TOTALS, REPORT_TOTALS, view.total] as const),
      (total) => onChange(setView(draft, { total }))
    )
  )
}
