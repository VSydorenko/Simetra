import { ListFilter, X } from "lucide-react"
import {
  createElement,
  useCallback,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import { localizedText } from "simetra/ui/model"
import type { FieldColumn } from "../fields"
import type { RowScope } from "../fields/ref-search"
import { useTextOptions, useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Notice } from "../primitives/notice"
import { useReturnFocus } from "../return-focus"
import {
  isFilled,
  type LiveConditions,
} from "../table-settings/live-conditions"
import { ConditionText } from "./condition-text"
import type { ListCondition } from "./list-address"
import { NoteOver } from "./note-over"
import type { ScreenField } from "./screen-choice"
import { FIELD_CONTROL, reasonOf, ScreenFieldView } from "./screen-fields"

type Conditions = ReadonlyMap<string, ListCondition>

export interface FilterBarProps {
  /** Every column an address may name: a condition of any has its label. */
  known: readonly FieldColumn[]
  titleOf(column: FieldColumn): string
  filter: Conditions
  /** The scope a reference is picked in; `null` — in any. */
  rowScope: RowScope | null
  /** Gets a change of the filter in force, never a filter of its own. */
  onFilter(change: (filter: Conditions) => Conditions): void
  /** The fields over the table; `undefined` — the choice is still being read. */
  fields: readonly ScreenField[] | undefined
  /** The conditions as they are edited. */
  live: LiveConditions
  /** The window of the table is open: the conditions are edited there. */
  isInWindow: boolean
  /** The window is open on the conditions. */
  isOpen: boolean
  /** The mark of the settings the button belongs to. */
  mark: string
  /** Opens the conditions: on the one whose label or field was pressed, or on all. */
  onOpen(this: void, label?: { name: string; element: HTMLElement }): void
  /** The search line, at the start of the bar. */
  search?: ReactNode
  /** The label of the order. */
  order?: ReactNode
  /** The settings of the table, beside the filter button. */
  settingsButton?: ReactNode
  /** Names from the address that are not in force. */
  dropped: readonly string[]
  /** Takes them out of the address. */
  onForget(): void
}

/**
 * The filter of a list: the button that opens the conditions and, on a row of
 * their own under the buttons, the fields and a label for each condition in force
 * that has no field.
 */
export function FilterBar(props: FilterBarProps): ReactElement {
  const { titleOf, filter, rowScope, onFilter, onOpen, dropped } = props
  const { live } = props
  const { message } = useTexts()
  const options = useTextOptions()
  const bar = useRef<HTMLDivElement | null>(null)
  // Мітка зникла: наступна, далі «Відбір». Поле з іншим видом умови має інші
  // редактори, а людина лишається в ньому.
  const onFocus = useReturnFocus((focused) => {
    const field = focused.closest<HTMLElement>("[data-screen-field]")?.dataset
      .screenField
    const chips = () => [
      ...(bar.current?.querySelectorAll<HTMLElement>("[data-filter]") ?? []),
    ]
    const names = chips().map((chip) => chip.dataset.filter)
    const at = names.indexOf(
      focused.closest<HTMLElement>("[data-filter]")?.dataset.filter
    )
    const next = at === -1 ? [] : names.slice(at + 1)
    return () => [
      [
        ...(bar.current?.querySelectorAll<HTMLElement>("[data-screen-field]") ??
          []),
      ]
        .find((one) => one.dataset.screenField === field)
        ?.querySelector<HTMLElement>(FIELD_CONTROL),
      ...next.map((name) =>
        chips()
          .find((chip) => chip.dataset.filter === name)
          ?.querySelector<HTMLElement>("button")
      ),
      bar.current?.querySelector<HTMLElement>('[data-action="filter"]'),
    ]
  })
  const remove = (name: string) =>
    onFilter((latest) => new Map([...latest].filter(([one]) => one !== name)))
  const byName = (name: string) => props.known.find((one) => one.name === name)
  const fields = (props.fields ?? []).flatMap((field) => {
    const line = live.lines.find(({ name }) => name === field.column.name)
    return line === undefined ? [] : [{ ...field, line }]
  })
  // Одна умова — одне місце: мітку має лише та, що поля не має.
  const chips = [...filter].flatMap(([name, condition]) => {
    const column = byName(name)
    return column === undefined ||
      fields.some(({ column }) => column.name === name)
      ? []
      : [[name, condition, column] as const]
  })
  const [openField, setOpenField] = useState<string>()
  const onField = useCallback(
    (name: string, isOpen: boolean) =>
      setOpenField((now) => (isOpen ? name : now === name ? undefined : now)),
    []
  )
  const reset = () => {
    // Окрема дія — окремий запис історії, і наступна зміна теж має свій.
    live.enter()
    live.reset()
    live.enter()
  }

  return createElement(
    "div",
    { ref: bar, "data-region": "filter", className: "simetra-filter", onFocus },
    createElement(
      "div",
      { className: "simetra-filter__row" },
      props.search ?? null,
      createElement(
        Button,
        {
          variant: "ghost",
          "data-action": "filter",
          "data-settings-of": props.mark,
          "aria-expanded": props.isOpen,
          onClick: () => onOpen(),
        },
        createElement(ListFilter, { size: "1em", "aria-hidden": true }),
        message("action.filter")
      ),
      props.settingsButton ?? null,
      props.order ?? null
    ),
    // Доки вибір читається, не відомо, що тут поле, а що мітка: рядок стає одним
    // кадром із колонками таблиці.
    props.fields === undefined || fields.length + chips.length === 0
      ? null
      : createElement(
          "div",
          {
            className: "simetra-filter__row simetra-filter__row--conditions",
            "data-region": "conditions-row",
          },
          fields.map(({ column, title, line }) =>
            createElement(ScreenFieldView, {
              key: column.attribute.id ?? column.name,
              ...{ column, line, live, rowScope, onOpen: onField },
              isOpen: openField === column.name,
              title:
                typeof title === "string"
                  ? title
                  : (localizedText(title, options) ?? titleOf(column)),
              onCard: props.isInWindow
                ? (element) => onOpen({ name: column.name, element })
                : undefined,
            })
          ),
          chips.map(([name, condition, column]) => {
            const title = titleOf(column)
            return createElement(
              "div",
              { key: name, "data-filter": name, className: "simetra-chip" },
              createElement(
                "button",
                {
                  type: "button",
                  className: "simetra-popover__text",
                  onClick: ({ currentTarget }) =>
                    onOpen({ name, element: currentTarget }),
                },
                createElement(
                  "span",
                  { className: "simetra-chip__text" },
                  `${title}: `,
                  createElement(
                    "span",
                    { className: "simetra-chip__value" },
                    createElement(ConditionText, {
                      column,
                      condition,
                      rowScope,
                    })
                  )
                )
              ),
              createElement(
                "button",
                {
                  type: "button",
                  className: "simetra-chip__remove",
                  "aria-label": `${message("filter.remove")}: ${title}`,
                  onClick: () => remove(name),
                },
                createElement(X, { size: "1em", "aria-hidden": true })
              )
            )
          }),
          chips.length > 1 || fields.some(({ line }) => isFilled(line))
            ? createElement(
                Button,
                {
                  variant: "ghost",
                  "data-action": "reset-filter",
                  onClick: reset,
                },
                message("action.resetFilter")
              )
            : null
        ),
    // У відкритому вікні причину каже картка, а у вмісті поля — він сам.
    props.fields === undefined || props.isInWindow
      ? null
      : fields.map(({ line }) => {
          const reason = reasonOf(line)
          return reason === undefined || line.name === openField
            ? null
            : createElement(
                NoteOver,
                { key: line.name, field: line.name },
                message(reason)
              )
        }),
    dropped.length === 0
      ? null
      : createElement(
          Notice,
          {
            tone: "warning",
            actions: createElement(
              Button,
              { onClick: props.onForget },
              message("action.remove")
            ),
          },
          createElement(
            "span",
            { role: "status" },
            `${message("filter.dropped")}: ${dropped
              .map((name) => {
                if (name === "q") return message("search.label")
                if (name === "at") return message("register.date")
                const column = byName(name)
                return column === undefined ? name : titleOf(column)
              })
              .join(", ")}`
          )
        )
  )
}
