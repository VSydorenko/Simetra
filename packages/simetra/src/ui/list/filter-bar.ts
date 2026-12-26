import { ListFilter, X } from "lucide-react"
import { createElement, useRef, type ReactElement, type ReactNode } from "react"
import type { FieldColumn } from "../fields"
import type { RowScope } from "../fields/ref-search"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Notice } from "../primitives/notice"
import { Popover } from "../primitives/popover"
import { useReturnFocus } from "../return-focus"
import { ConditionForm, useEditableKinds } from "./condition-form"
import { ConditionText } from "./condition-text"
import type { ListCondition } from "./list-address"

type Conditions = ReadonlyMap<string, ListCondition>

export interface FilterBarProps {
  /** The columns a condition is offered for. */
  columns: readonly FieldColumn[]
  /** Every column an address may name: a condition of any has its label. */
  known: readonly FieldColumn[]
  titleOf(column: FieldColumn): string
  filter: Conditions
  /** The scope a reference is picked in; `null` — in any. */
  rowScope: RowScope | null
  /** Gets a change of the filter in force, never a filter of its own. */
  onFilter(change: (filter: Conditions) => Conditions): void
  /** The search line, at the start of the bar. */
  search?: ReactNode
  /** The label of the order. */
  order?: ReactNode
  /** The choice of columns, before {@link create}. */
  columnsButton?: ReactNode
  /** The action that adds a row, at the end of the bar. */
  create?: ReactNode
  /** Names from the address that are not in force. */
  dropped: readonly string[]
  /** Takes them out of the address. */
  onForget(): void
}

/**
 * The filter of a list: the button that adds a condition and a label for each
 * one in force. It stands always, so the first label moves no rows.
 */
export function FilterBar(props: FilterBarProps): ReactElement {
  const { columns, titleOf, filter, rowScope, onFilter, dropped } = props
  const { message } = useTexts()
  const kindsOf = useEditableKinds()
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
  const apply = (name: string, condition: ListCondition) =>
    onFilter((latest) => new Map(latest).set(name, condition))
  const remove = (name: string) =>
    onFilter((latest) => new Map([...latest].filter(([one]) => one !== name)))
  const byName = (name: string) => props.known.find((one) => one.name === name)

  return createElement(
    "div",
    { ref: bar, "data-region": "filter", className: "simetra-filter", onFocus },
    createElement(
      "div",
      { className: "simetra-filter__row" },
      props.search ?? null,
      createElement(Popover, {
        trigger: [
          createElement(ListFilter, {
            key: "glyph",
            size: "1em",
            "aria-hidden": true,
          }),
          message("action.filter"),
        ],
        "data-action": "filter",
        label: message("action.filter"),
        children: (close) =>
          createElement(ConditionForm, {
            columns: columns.filter((column) => kindsOf(column).length > 0),
            titleOf,
            filter,
            rowScope,
            onApply: (name, condition) => {
              close()
              apply(name, condition)
            },
          }),
      }),
      [...filter].map(([name, condition]) => {
        const column = byName(name)
        if (column === undefined) return null
        const title = titleOf(column)
        return createElement(
          "div",
          { key: name, "data-filter": name, className: "simetra-chip" },
          createElement(Popover, {
            look: "plain",
            trigger: createElement(
              "span",
              { className: "simetra-chip__text" },
              `${title}: `,
              createElement(ConditionText, { column, condition, rowScope })
            ),
            label: title,
            children: (close) =>
              createElement(ConditionForm, {
                columns: [column],
                titleOf,
                filter,
                rowScope,
                onApply: (_, next) => {
                  close()
                  apply(name, next)
                },
              }),
          }),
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
            { variant: "ghost", onClick: () => onFilter(() => new Map()) },
            message("action.resetFilter")
          )
        : null,
      props.order ?? null,
      createElement(
        "div",
        { className: "simetra-filter__end" },
        props.columnsButton ?? null,
        props.create ?? null
      )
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
                const column = byName(name)
                return column === undefined ? name : titleOf(column)
              })
              .join(", ")}`
          )
        )
  )
}
