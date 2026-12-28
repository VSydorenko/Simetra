import { X } from "lucide-react"
import { createElement, Fragment, useState, type ReactElement } from "react"
import { periodDates, type Filter } from "simetra/model"
import { useTimeZone } from "../../catalog"
import { useTexts } from "../../messages"
import { Button } from "../../primitives/button"
import { PeriodPicker } from "../../result/period-picker"
import { FilterText } from "../filter-text"
import {
  FilterRow,
  FixedRow,
  useHeldFilters,
  useScreenField,
} from "../quick-filters"
import { filterAttribute } from "../record-names"
import { useCatalogIndex } from "../../catalog"
import {
  enteredFilter,
  screenRows,
  withRow,
  type ReportFilter,
  type ScreenRow,
} from "../screen-filters"
import type { ReportScreen } from "../use-report-screen"
import { removeFilter, setScreen, type SettingsDraft } from "./settings-draft"
import { Add, Note, Refusals, useGroupTitles } from "./tab-parts"
import type { SettingsTabProps } from "./settings-tabs"

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Відбори копії рядками форми: по одному на поле, і ті, яких форма не скаже. */
function useDraftFilters({ screen, draft, onChange }: SettingsTabProps) {
  const { entry, fixed } = screen
  const timezone = useTimeZone()
  const fieldOf = useScreenField(entry)
  const held = useHeldFilters(screen)
  const fields = entry.fields
    .filter(({ id }) => held.every(({ column }) => column.name !== id))
    .flatMap(({ id }) => fieldOf(id))
  // У вікні видно кожен відбір, а не лише ті, що стоять на екрані.
  const variant = {
    ...screen.variant,
    screen: fields.map(({ column }) => column.name),
  }
  const choice = { settings: draft.settings, off: draft.off }
  const rows = screenRows(fields, variant, choice, timezone)
  const chosen = rows.flatMap((row) => row.chosen?.filter ?? [])
  const others = [...(draft.settings.filters ?? []), ...draft.off].filter(
    (one) =>
      !chosen.some((own) => same(own, one)) &&
      !fixed.some((own) => same(own, one))
  )
  const change = (row: ScreenRow, filter: ReportFilter, isOn: boolean) => {
    const next = withRow(rows, variant, choice, timezone, row.column.name, {
      ...{ filter, isOn },
    })
    onChange({ ...draft, settings: next.settings, off: next.off ?? [] })
  }
  return {
    ...{ held, rows, others },
    /** Обробники одного рядка форми. */
    acts: (row: ScreenRow) => ({
      onSwitch: (isOn: boolean) => change(row, row.chosen!.filter, isOn),
      onCondition: (
        condition: NonNullable<ScreenRow["chosen"]>["condition"]
      ) => {
        const filter = enteredFilter(row, variant, condition, timezone)
        if (filter !== undefined) change(row, filter, true)
      },
    }),
  }
}

/** The period and the filters that stand on the screen. */
export function MainTab(
  props: SettingsTabProps & { onReady(this: void, ready: boolean): void }
): ReactElement {
  const { screen, draft, onChange } = props
  const { message } = useTexts()
  const timezone = useTimeZone()
  const titleOf = useGroupTitles(screen)
  const { held, rows, acts } = useDraftFilters(props)
  const { period } = draft.settings
  return createElement(
    Fragment,
    null,
    createElement(Note, null, message("report.mainNote")),
    createElement(Refusals, { ...props, of: "period" }),
    createElement(PeriodPicker, {
      label: message("report.period"),
      value: period,
      resolved: periodDates(period, timezone, new Date().toISOString()),
      onChange: (next) =>
        onChange({ ...draft, settings: { ...draft.settings, period: next } }),
      onReady: props.onReady,
    }),
    createElement(
      "div",
      { className: "simetra-report__filters" },
      held.map(({ column, condition }) =>
        createElement(FixedRow, {
          ...{ key: `fixed ${column.name}`, column, condition },
          title: titleOf({ field: column.name }),
          note: screen.fixedNote,
        })
      ),
      rows
        .filter(({ column }) => draft.look.screen.includes(column.name))
        .map((row) =>
          createElement(FilterRow, {
            ...{ key: row.column.name, row, ...acts(row) },
            title: titleOf({ field: row.column.name }),
          })
        )
    )
  )
}

/** Every filter of the report, and which of them stand on the screen. */
export function FiltersTab(props: SettingsTabProps): ReactElement {
  const { screen, draft, onChange } = props
  const { message } = useTexts()
  const titleOf = useGroupTitles(screen)
  const { held, rows, others, acts } = useDraftFilters(props)
  // Доданий рядок ще без значення: відбором він стане, коли значення виберуть.
  const [added, setAdded] = useState<readonly string[]>([])
  const isShown = ({ chosen, column }: ScreenRow) =>
    chosen !== undefined ||
    added.includes(column.name) ||
    draft.look.screen.includes(column.name)
  const remove = (title: string, act: () => void) =>
    createElement(
      Button,
      {
        ...{ variant: "ghost", title: message("action.remove"), onClick: act },
        "aria-label": `${message("action.remove")}: ${title}`,
      },
      createElement(X, { size: "1em", "aria-hidden": true })
    )
  // Прибраний відбір прибирає й свій рядок з екрана: порожнім він лишався б тут.
  const drop = (field: string, next: SettingsDraft) => {
    setAdded((now) => now.filter((one) => one !== field))
    onChange(setScreen(next, field, false))
  }
  return createElement(
    Fragment,
    null,
    createElement(Note, null, message("report.filtersNote")),
    createElement(Refusals, { ...props, of: "filters" }),
    held.map(({ column, condition }) =>
      createElement(FixedRow, {
        ...{ key: `fixed ${column.name}`, column, condition },
        title: titleOf({ field: column.name }),
        note: screen.fixedNote,
      })
    ),
    rows.filter(isShown).map((row) => {
      const field = row.column.name
      const title = titleOf({ field })
      const isOn = draft.look.screen.includes(field)
      return createElement(
        "div",
        { key: field, className: "simetra-settings__filter" },
        createElement(FilterRow, { row, title, ...acts(row) }),
        createElement(
          "label",
          { className: "simetra-settings__check" },
          createElement("input", {
            ...{ type: "checkbox", checked: isOn },
            "aria-label": `${message("report.onScreen")}: ${title}`,
            onChange: () => onChange(setScreen(draft, field, !isOn)),
          }),
          message("report.onScreen")
        ),
        remove(title, () =>
          drop(
            field,
            row.chosen === undefined
              ? draft
              : removeFilter(draft, row.chosen.filter)
          )
        )
      )
    }),
    others.map((filter) =>
      createElement(OtherFilter, {
        ...{ key: JSON.stringify(filter), screen, filter },
        action: remove(message("report.filter"), () =>
          onChange(removeFilter(draft, filter))
        ),
      })
    ),
    createElement(Add, {
      label: message("report.addFilter"),
      options: rows
        .filter((row) => !isShown(row))
        .map(({ column }) => ({
          ...{ value: column.name, label: titleOf({ field: column.name }) },
        })),
      onAdd: (field) => setAdded((now) => [...now, field]),
    })
  )
}

/** Відбір, якого форма умови не скаже: видно словами, і його можна прибрати. */
function OtherFilter(props: {
  screen: ReportScreen
  filter: ReportFilter
  action: ReactElement
}): ReactElement {
  const { screen, filter, action } = props
  const catalog = useCatalogIndex()
  const titleOf = useGroupTitles(screen)
  return createElement(
    "div",
    { className: "simetra-settings__row" },
    createElement(
      "span",
      { className: "simetra-settings__title" },
      createElement(FilterText, {
        filter: filter.where as Filter,
        fieldOf: (field) => ({
          title: titleOf({ field }),
          attribute: filterAttribute({ report: screen.entry, catalog }, field),
        }),
      })
    ),
    action
  )
}
