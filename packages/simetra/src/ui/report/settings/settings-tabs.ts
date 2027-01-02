import {
  createElement,
  Fragment,
  useId,
  type ChangeEvent,
  type ReactElement,
} from "react"
import { REPORT_LAYOUTS, REPORT_PALETTES, REPORT_TOTALS } from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../../messages"
import { Select } from "../../primitives/select"
import type { ReportScreen } from "../use-report-screen"
import { MeasureRows } from "./measure-rows"
import {
  groupedFields,
  orderOf,
  setMeasures,
  setOrder,
  setStripes,
  setView,
  type Order,
  type SettingsDraft,
} from "./settings-draft"
import { moved } from "../../primitives/row-focus"
import { SettingRows } from "./setting-rows"
import {
  Add,
  NamedSelect,
  Note,
  Refusals,
  useGroupTitles,
  useTableNames,
} from "./tab-parts"

export interface SettingsRefusal {
  readonly path: readonly PropertyKey[]
  readonly text: string
  /** The words stand where the setting is missing: over the table they would repeat. */
  readonly isInPlace?: boolean
}

export interface SettingsTabProps {
  readonly screen: ReportScreen
  readonly draft: SettingsDraft
  /** Why the report would not take the copy, in the words of a person. */
  readonly refusals: readonly SettingsRefusal[]
  onChange(this: void, draft: SettingsDraft): void
}

/** The measures of the tables that have none of their own. */
export function MeasuresTab(props: SettingsTabProps): ReactElement {
  const { screen, draft, onChange } = props
  const { settings } = draft
  const { message } = useTexts()
  const names = useTableNames(screen, draft)
  const own = settings.parts.flatMap(({ measures }, i) =>
    measures === undefined ? [] : [i]
  )
  return createElement(
    Fragment,
    null,
    createElement(Note, null, message("report.measuresNote")),
    own.length === 0
      ? null
      : createElement(
          Note,
          null,
          own.length === settings.parts.length
            ? message("report.measuresAllOwn")
            : `${message("report.measuresOwn")} ${own
                .map((i) => `«${names[i]!.name ?? names[i]!.title}»`)
                .join(", ")}.`
        ),
    createElement(Refusals, { ...props, of: "measures" }),
    createElement(MeasureRows, {
      ...{ screen, shown: settings.measures },
      label: message("report.measures"),
      onChange: (measures) => onChange(setMeasures(draft, measures)),
    })
  )
}

/** What the rows of the whole report are ordered by, the first member first. */
export function OrderTab(props: SettingsTabProps): ReactElement {
  const { draft, onChange } = props
  const { message } = useTexts()
  return createElement(
    Fragment,
    null,
    createElement(Note, null, message("report.orderNote")),
    createElement(Refusals, { ...props, of: "order" }),
    createElement(OrderRows, {
      ...{ ...props, order: orderOf(draft), fields: groupedFields(draft) },
      onOrder: (order) => onChange(setOrder(draft, order)),
    })
  )
}

/** The members of one order: of the whole report or of a table. */
export function OrderRows(
  props: Pick<SettingsTabProps, "screen"> & {
    order: Order
    /** The fields that have rows here: another one would order nothing. */
    fields: readonly string[]
    onOrder(this: void, order: Order): void
  }
): ReactElement {
  const { screen, order, fields, onOrder } = props
  const { entry } = screen
  const { message } = useTexts()
  const nameOf = useMemberTitles(screen)
  const free = [
    ...new Set([...entry.measures.map(({ id }) => id), ...fields]),
  ].filter((by) => order.every((one) => one.by !== by))
  const step = (at: number, by: -1 | 1) =>
    at + by < 0 || at + by >= order.length
      ? undefined
      : () => onOrder(moved(order, at, by))
  return createElement(SettingRows, {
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
          onOrder(
            order.map((one, i) =>
              i === at
                ? { by, direction: next === "desc" ? "desc" : "asc" }
                : one
            )
          ),
      }),
      ...{ onUp: step(at, -1), onDown: step(at, 1) },
      onRemove: () => onOrder(order.filter((_, i) => i !== at)),
    })),
    children: createElement(Add, {
      label: message("report.addOrder"),
      options: free.map((by) => ({ value: by, label: nameOf(by) })),
      onAdd: (by) => onOrder([...order, { by, direction: "asc" }]),
    }),
  })
}

/** The names of what an order takes: a measure or a field. */
export function useMemberTitles(screen: ReportScreen) {
  const groupTitle = useGroupTitles(screen)
  return (by: string) => {
    const measure = screen.entry.measures.find(({ id }) => id === by)
    return measure === undefined
      ? groupTitle({ field: by })
      : screen.titleOf(measure)
  }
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

/** Rows without a group inside a group: only such a table has stripes. */
const isFlat = ({ rows = [] }: SettingsDraft["settings"]["parts"][number]) =>
  rows.length > 0 && rows.every((node) => (node.rows ?? []).length === 0)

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
    ),
    // Кольорові рядки й групи смуг не мають, а вибір людини їх чекає.
    view.palette !== "none" || !draft.settings.parts.some(isFlat)
      ? null
      : createElement(
          "label",
          { className: "simetra-settings__check", "data-field": "stripes" },
          createElement("input", {
            type: "checkbox",
            checked: view.stripes !== false,
            onChange: (event: ChangeEvent<HTMLInputElement>) =>
              onChange(setStripes(draft, event.target.checked)),
          }),
          createElement("span", null, message("tableLook.stripes"))
        )
  )
}
