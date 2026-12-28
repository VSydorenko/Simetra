import { X } from "lucide-react"
import {
  createElement,
  Fragment,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import { periodDates, type Filter } from "simetra/model"
import { useTimeZone } from "../../catalog"
import { useTexts } from "../../messages"
import { useRowFocus } from "../../primitives/row-focus"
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
  isSilent,
  screenRows,
  withRow,
  type ReportFilter,
  type ScreenRow,
} from "../screen-filters"
import type { ReportScreen } from "../use-report-screen"
import { removeFilter, setScreen, type SettingsDraft } from "./settings-draft"
import { RowButton } from "./setting-rows"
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
  // Рядок «не вибрано» над чинним відбором, якого форма не скаже, був би неправдою.
  const rows = screenRows(fields, variant, choice, timezone).filter(
    (row) => !isSilent(row, screen.variant, choice)
  )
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
  // Знята й поставлена знову позначка вертає поле на його місце.
  const [usual] = useState(draft.look.screen)
  const titleOf = useGroupTitles(screen)
  const { held, rows, others, acts } = useDraftFilters(props)
  // Доданий рядок ще без значення: відбором він стане, коли значення виберуть.
  const [added, setAdded] = useState<readonly string[]>([])
  const isShown = ({ chosen, column }: ScreenRow) =>
    chosen !== undefined ||
    added.includes(column.name) ||
    draft.look.screen.includes(column.name)
  const list = useRef<HTMLDivElement>(null)
  const keepFocus = useRowFocus(list, "row", ".simetra-settings__add button")
  const remove = (key: string, of: ReactNode, act: () => void) =>
    createElement(RowButton, {
      ...{ part: "remove", words: message("action.remove"), of, glyph: X },
      onClick: () => {
        keepFocus(key, '[data-part="remove"]')
        act()
      },
    })
  // Прибраний відбір прибирає й свій рядок з екрана: порожнім він лишався б тут.
  const drop = (field: string, next: SettingsDraft) => {
    setAdded((now) => now.filter((one) => one !== field))
    onChange(setScreen(next, field, false, usual))
  }
  return createElement(
    "div",
    { ref: list },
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
        {
          ...{ key: field, "data-row": field },
          className: "simetra-settings__filter",
        },
        createElement(FilterRow, { row, title, ...acts(row) }),
        createElement(
          "label",
          { className: "simetra-settings__check" },
          createElement("input", {
            ...{ type: "checkbox", checked: isOn },
            "aria-label": `${message("report.onScreen")}: ${title}`,
            onChange: () => onChange(setScreen(draft, field, !isOn, usual)),
          }),
          message("report.onScreen")
        ),
        remove(field, title, () =>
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
        action: (words) =>
          remove(JSON.stringify(filter), words, () =>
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
  action(words: ReactNode): ReactElement
}): ReactElement {
  const { screen, filter, action } = props
  const catalog = useCatalogIndex()
  const titleOf = useGroupTitles(screen)
  const words = createElement(FilterText, {
    filter: filter.where as Filter,
    fieldOf: (field) => ({
      title: titleOf({ field }),
      attribute: filterAttribute({ report: screen.entry, catalog }, field),
    }),
  })
  return createElement(
    "div",
    { className: "simetra-settings__row", "data-row": JSON.stringify(filter) },
    createElement("span", { className: "simetra-settings__title" }, words),
    action(words)
  )
}
