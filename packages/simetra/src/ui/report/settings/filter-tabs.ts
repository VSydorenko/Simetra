import { createElement, Fragment, useState, type ReactElement } from "react"
import { periodDates } from "simetra/model"
import { useTimeZone } from "../../catalog"
import { useTexts } from "../../messages"
import { PeriodPicker } from "../../result/period-picker"
import { FixedRow, useHeldFilters } from "../quick-filters"
import type { FieldChoices } from "./field-choice"
import { FilterLines } from "./filter-lines"
import { setFilters, setPartFilters, setScreen } from "./settings-draft"
import { Note, Refusals, useGroupTitles } from "./tab-parts"
import type { SettingsTabProps } from "./settings-tabs"

/** The period, every filter of the report, and which of them stand on the screen. */
export function FiltersTab(
  props: SettingsTabProps & {
    choices: FieldChoices
    onReady(this: void, ready: boolean): void
  }
): ReactElement {
  const { screen, draft, choices, onChange } = props
  const { message } = useTexts()
  const timezone = useTimeZone()
  const { period, filters = [] } = draft.settings
  // Знята й поставлена знову позначка вертає поле на його місце.
  const [usual] = useState(draft.look.screen)
  const titleOf = useGroupTitles(screen)
  const held = useHeldFilters(screen)
  const isHeld = (field: string) =>
    held.some(({ column }) => column.name === field)
  return createElement(
    Fragment,
    null,
    createElement(Refusals, { ...props, of: "period" }),
    createElement(Refusals, { ...props, of: "filters" }),
    createElement(
      FilterLines,
      {
        ...{ screen, choices, filters, off: draft.off },
        settings: draft.settings,
        // Закріплене місцем поле другого рядка не має: два читались би як вибір.
        fields: usual.filter((field) => !isHeld(field)),
        // Прибраний відбір прибирає й свій рядок з екрана: порожнім він лишався б там.
        onChange: (next, off, gone) => {
          const changed = setFilters(draft, next, off)
          onChange(
            gone === undefined
              ? changed
              : setScreen(changed, gone, false, usual)
          )
        },
        shown: {
          has: (field) => draft.look.screen.includes(field),
          set: (field, isOn) => onChange(setScreen(draft, field, isOn, usual)),
        },
      },
      createElement(
        "div",
        { className: "simetra-lines__line", "data-line": "period" },
        // Період у звіту є завжди: позначка каже це, а зняти її не можна.
        createElement(
          "span",
          { className: "simetra-report__mark", "aria-hidden": true },
          createElement("input", {
            ...{ type: "checkbox", checked: true, disabled: true },
            ...{ readOnly: true, tabIndex: -1 },
          })
        ),
        createElement(
          "span",
          { className: "simetra-lines__title", "aria-hidden": true },
          message("report.period")
        ),
        createElement(PeriodPicker, {
          label: message("report.period"),
          value: period,
          resolved: periodDates(period, timezone, new Date().toISOString()),
          onChange: (next) =>
            onChange({
              ...draft,
              settings: { ...draft.settings, period: next },
            }),
          onReady: props.onReady,
        })
      ),
      held.map(({ column, condition }) =>
        createElement(FixedRow, {
          ...{ key: `fixed ${column.name}`, column, condition },
          title: titleOf({ field: column.name }),
          note: screen.fixedNote,
        })
      )
    )
  )
}

/** The filters of one list or table, added to those of the whole report. */
export function PartFilters(
  props: SettingsTabProps & { choices: FieldChoices; at: number }
): ReactElement {
  const { screen, draft, choices, at, onChange } = props
  const { message } = useTexts()
  const { filters = [], off = [], cols } = draft.settings.parts[at]!
  return createElement(
    Fragment,
    null,
    createElement(
      Note,
      null,
      message(cols === undefined ? "report.listFilters" : "report.tableFilters")
    ),
    createElement(FilterLines, {
      ...{ screen, choices, filters, off },
      settings: draft.settings,
      onChange: (next, aside) =>
        onChange(setPartFilters(draft, at, next, aside)),
    })
  )
}
