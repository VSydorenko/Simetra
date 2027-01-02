import { ChevronDown, Lock } from "lucide-react"
import {
  createElement,
  Fragment,
  useId,
  useMemo,
  type ReactElement,
} from "react"
import { conditionKinds, type CatalogEntryReport } from "simetra/model"
import { useCatalogIndex, useTimeZone } from "../catalog"
import { useEditableKinds } from "../list/condition-draft"
import { ConditionForm } from "../list/condition-form"
import { ConditionText } from "../list/condition-text"
import type { ListCondition } from "../list/list-address"
import { useTextOptions, useTexts } from "../messages"
import { Popover } from "../primitives/popover"
import { filterAttribute } from "./record-names"
import { fieldTitle } from "./report-fields"
import {
  conditionOf,
  enteredFilter,
  shownRows,
  withRow,
  withScreen,
  type ScreenField,
  type ScreenRow,
} from "./screen-filters"
import type { ReportScreen } from "./use-report-screen"

/** Поле звіту колонкою форми умови; без `kindsOf` — з видами, які форма вводить. */
export function useScreenField(
  report: CatalogEntryReport
): (
  id: string,
  kindsOf?: (column: ScreenField["column"]) => ScreenField["kinds"]
) => ScreenField[] {
  const catalog = useCatalogIndex()
  const editableKinds = useEditableKinds()
  return (id, kindsOf = editableKinds) => {
    const attribute = filterAttribute({ report, catalog }, id)
    if (attribute === undefined) return []
    // Поле називає відбір своїм `id`, тож так само зветься й колонка форми.
    const column = { name: id, attribute: { ...attribute, name: id } }
    const kinds = kindsOf(column)
    return kinds.length === 0 ? [] : [{ column, kinds }]
  }
}

/** Відбори місця, у якому стоїть звіт: їх видно, а зняти не можна. */
export function useHeldFilters({ entry, fixed }: ReportScreen) {
  const timezone = useTimeZone()
  const fieldOf = useScreenField(entry)
  return entry.fields.flatMap(({ id }) =>
    // Закріплене лише показують: вибрати його в формі не мусить бути можна.
    fieldOf(id, ({ attribute }) => conditionKinds(attribute)).flatMap((field) =>
      fixed.flatMap((filter) => {
        const condition = conditionOf(field, filter, timezone)
        return condition === undefined
          ? []
          : [{ column: field.column, condition }]
      })
    )
  )
}

/**
 * The filters on the screen: those the developer brought to it and those an action
 * on a cell added. A mark switches one off without losing its value, the value
 * opens the form of a condition. Nothing here forms the report.
 */
export function QuickFilters(props: { screen: ReportScreen }): ReactElement {
  const { entry, variant, choice, report } = props.screen
  const timezone = useTimeZone()
  const catalog = useCatalogIndex()
  const options = useTextOptions()
  const fieldOf = useScreenField(entry)
  const held = useHeldFilters(props.screen)
  // Закріплене місцем поле другого рядка не має: два «Клієнти» читались би як
  // вибір.
  const rows = shownRows(
    entry,
    (id) => (held.some(({ column }) => column.name === id) ? [] : fieldOf(id)),
    variant,
    choice,
    timezone
  )
  const change = ({ column }: ScreenRow, next: Parameters<typeof withRow>[5]) =>
    report.choose(withRow(rows, variant, choice, timezone, column.name, next))
  const titleBy = (id: string) =>
    fieldTitle({ report: entry, catalog }, { field: id }, options)
  if (rows.length === 0 && held.length === 0) return createElement(Fragment)
  return createElement(
    "div",
    { className: "simetra-report__filters" },
    held.map(({ column, condition }) =>
      createElement(FixedRow, {
        key: `fixed ${column.name}`,
        ...{ column, condition, title: titleBy(column.name) },
        note: props.screen.fixedNote,
      })
    ),
    rows.map((row) =>
      createElement(FilterRow, {
        key: row.column.name,
        row,
        title: titleBy(row.column.name),
        onSwitch: (isOn) => change(row, { filter: row.chosen!.filter, isOn }),
        onCondition: (condition) => {
          const filter = enteredFilter(
            ...([
              row,
              withScreen(variant, choice),
              condition,
              timezone,
            ] as const)
          )
          if (filter !== undefined) change(row, { filter, isOn: true })
        },
      })
    )
  )
}

/** Відбір місця, у якому стоїть звіт: видно, а зняти не можна. */
export function FixedRow(props: {
  column: ScreenField["column"]
  condition: ListCondition
  title: string
  note: string | undefined
}): ReactElement {
  const { column, condition, title, note } = props
  return createElement(
    "div",
    { className: "simetra-report__filter", "data-fixed": column.name },
    createElement(
      "span",
      { className: "simetra-report__mark" },
      createElement(Lock, { size: "1em", "aria-hidden": true })
    ),
    createElement("span", { className: "simetra-report__field" }, title),
    createElement(
      "span",
      { className: "simetra-report__held" },
      createElement(
        "span",
        { className: "simetra-report__value" },
        createElement(ConditionText, { column, condition, rowScope: null })
      ),
      note === undefined ? null : createElement("small", null, note)
    )
  )
}

export function FilterRow(props: {
  row: ScreenRow
  title: string
  onSwitch(isOn: boolean): void
  onCondition(condition: NonNullable<ScreenRow["chosen"]>["condition"]): void
}): ReactElement {
  const { row, title, onSwitch, onCondition } = props
  const { column, isOn, chosen } = row
  const { message } = useTexts()
  const id = useId()
  const filter = useMemo(
    () => new Map(chosen && [[column.name, chosen.condition]]),
    [column.name, chosen]
  )
  return createElement(
    "div",
    {
      className: "simetra-report__filter",
      "data-field-id": column.name,
      "data-on": isOn,
    },
    // Підпис довкола позначки — лише зона натиску: сама вона замала для пальця.
    createElement(
      "label",
      { className: "simetra-report__mark" },
      createElement("input", {
        ...{ id, type: "checkbox", checked: isOn },
        // Вмикати ще нічого: значення вибирають кнопкою, і воно вмикає рядок.
        disabled: chosen === undefined,
        onChange: () => onSwitch(!isOn),
      })
    ),
    createElement(
      "label",
      { htmlFor: id, className: "simetra-report__field" },
      title
    ),
    createElement(Popover, {
      trigger: [
        createElement(
          "span",
          { key: "value", className: "simetra-report__value" },
          createElement(
            "span",
            { className: "simetra-hidden-text" },
            `${title}: `
          ),
          chosen === undefined
            ? message("value.notSelected")
            : createElement(ConditionText, {
                ...{ column, condition: chosen.condition, rowScope: null },
              })
        ),
        createElement(ChevronDown, {
          ...{ key: "glyph", size: "1em", "aria-hidden": true },
        }),
      ],
      label: title,
      children: (close) =>
        createElement(ConditionForm, {
          columns: [column],
          titleOf: () => title,
          ...{ filter, rowScope: null },
          onApply: (_, condition) => {
            close()
            onCondition(condition)
          },
        }),
    })
  )
}
