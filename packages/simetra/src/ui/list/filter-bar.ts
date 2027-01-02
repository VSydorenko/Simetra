import { ListFilter, X } from "lucide-react"
import { createElement, useRef, type ReactElement, type ReactNode } from "react"
import type { FieldColumn } from "../fields"
import type { RowScope } from "../fields/ref-search"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Notice } from "../primitives/notice"
import { useReturnFocus } from "../return-focus"
import { ConditionText } from "./condition-text"
import type { ListCondition } from "./list-address"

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
  /** The window with the conditions is open. */
  isOpen: boolean
  /** The mark of the settings the button belongs to. */
  mark: string
  /** Opens the conditions: on the one whose label was pressed, or on all. */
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
 * The filter of a list: the button that opens the conditions and a label for
 * each one in force, on a row of their own under the buttons.
 */
export function FilterBar(props: FilterBarProps): ReactElement {
  const { titleOf, filter, rowScope, onFilter, onOpen, dropped } = props
  const { message } = useTexts()
  const bar = useRef<HTMLDivElement | null>(null)
  // Мітка зникла: наступна, далі «Відбір».
  const onFocus = useReturnFocus((focused) => {
    const chips = () => [
      ...(bar.current?.querySelectorAll<HTMLElement>("[data-filter]") ?? []),
    ]
    const names = chips().map((chip) => chip.dataset.filter)
    const at = names.indexOf(
      focused.closest<HTMLElement>("[data-filter]")?.dataset.filter
    )
    const next = at === -1 ? [] : names.slice(at + 1)
    return () => [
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
  const chips = [...filter].flatMap(([name, condition]) => {
    const column = byName(name)
    return column === undefined ? [] : [[name, condition, column] as const]
  })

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
    // Рядок міняє лише чинний відбір: недописана умова його не показує й не ховає.
    chips.length === 0
      ? null
      : createElement(
          "div",
          { className: "simetra-filter__row" },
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
          filter.size > 1
            ? createElement(
                Button,
                {
                  variant: "ghost",
                  "data-action": "reset-filter",
                  onClick: () => onFilter(() => new Map()),
                },
                message("action.resetFilter")
              )
            : null
        ),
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
