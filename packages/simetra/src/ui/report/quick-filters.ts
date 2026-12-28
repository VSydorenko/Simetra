import { ChevronDown } from "lucide-react"
import {
  createElement,
  Fragment,
  useId,
  useMemo,
  type ReactElement,
} from "react"
import type { ReportChoice } from "simetra/data/react"
import type { CatalogEntryReport } from "simetra/model"
import { useCatalogIndex, useTimeZone } from "../catalog"
import { ConditionForm, useEditableKinds } from "../list/condition-form"
import { ConditionText } from "../list/condition-text"
import { useTexts } from "../messages"
import { Popover } from "../primitives/popover"
import { filterAttribute } from "./record-names"
import {
  enteredFilter,
  screenRows,
  withRow,
  type ScreenField,
  type ScreenRow,
} from "./screen-filters"

/**
 * The filters the developer brought to the screen: a mark that switches one off
 * without losing its value, the field and the value, which opens the form of a
 * condition. Nothing here forms the report.
 */
export function QuickFilters(props: {
  entry: CatalogEntryReport
  variant: CatalogEntryReport["variants"][number]
  choice: ReportChoice
  titleOf(field: CatalogEntryReport["fields"][number]): string
  onChoice(choice: ReportChoice): void
}): ReactElement {
  const { entry, variant, choice, titleOf, onChoice } = props
  const catalog = useCatalogIndex()
  const timezone = useTimeZone()
  const kindsOf = useEditableKinds()
  const fields = variant.screen.flatMap((id): ScreenField[] => {
    const field = entry.fields.find((one) => one.id === id)
    const attribute =
      field && filterAttribute({ report: entry, catalog }, field)
    if (attribute === undefined) return []
    // Поле називає відбір своїм `id`, тож так само зветься й колонка форми.
    const column = { name: id, attribute: { ...attribute, name: id } }
    const kinds = kindsOf(column)
    return kinds.length === 0 ? [] : [{ column, kinds }]
  })
  const { settings, off } = choice
  const rows = screenRows(fields, variant, { settings, off }, timezone)
  const change = ({ column }: ScreenRow, next: Parameters<typeof withRow>[5]) =>
    onChoice(
      withRow(rows, variant, { settings, off }, timezone, column.name, next)
    )
  if (rows.length === 0) return createElement(Fragment)
  return createElement(
    "div",
    { className: "simetra-report__filters" },
    rows.map((row) =>
      createElement(FilterRow, {
        key: row.column.name,
        row,
        title: titleOf(entry.fields.find(({ id }) => id === row.column.name)!),
        onSwitch: (isOn) => change(row, { filter: row.chosen!.filter, isOn }),
        onCondition: (condition) => {
          const filter = enteredFilter(row, variant, condition, timezone)
          if (filter !== undefined) change(row, { filter, isOn: true })
        },
      })
    )
  )
}

function FilterRow(props: {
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
    createElement("label", { htmlFor: id }, title),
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
          ...{ columns: [column], titleOf: () => title },
          ...{ filter, rowScope: null },
          onApply: (_, condition) => {
            close()
            onCondition(condition)
          },
        }),
    })
  )
}
