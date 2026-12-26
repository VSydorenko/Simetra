import { ArrowDown, ArrowUp, X } from "lucide-react"
import { createElement, type ReactElement } from "react"
import { useTexts } from "../messages"
import { Popover } from "../primitives/popover"
import { SortButton, type SortDirection } from "./sort-button"

export interface OrderLabelProps {
  /** What the rows are sorted by; `undefined` — by nothing a person knows. */
  shown: { title: string; direction: SortDirection } | undefined
  /**
   * No header tells the order: the column is not shown. In a narrow list there
   * is no header at all, and the label stands always.
   */
  needed: boolean
  /** The columns to sort by. */
  columns: readonly {
    name: string
    title: string
    direction: SortDirection | undefined
  }[]
  onSort(name: string): void
  /** Returns the usual order; absent — the rows are in it. */
  onClear?: (() => void) | undefined
}

/** The label of the order of a list, with the choice of another one. */
export function OrderLabel(props: OrderLabelProps): ReactElement | null {
  const { shown, needed, columns, onSort, onClear } = props
  const { message } = useTexts()
  if (columns.length === 0 && !needed) return null
  return createElement(
    "div",
    {
      "data-region": "order",
      "data-needed": needed ? "" : undefined,
      className: "simetra-chip simetra-order",
    },
    createElement(Popover, {
      look: "plain",
      trigger: createElement(
        "span",
        { className: "simetra-chip__text simetra-order__text" },
        // На телефоні досить назви й стрілки: слово лишається диктору.
        shown === undefined
          ? message("list.order")
          : createElement(
              "span",
              { className: "simetra-filter__word" },
              `${message("list.order")}: `
            ),
        shown === undefined
          ? null
          : createElement(
              "span",
              { className: "simetra-order__title" },
              shown.title
            ),
        shown === undefined
          ? null
          : createElement(shown.direction === "asc" ? ArrowUp : ArrowDown, {
              className: "simetra-order__glyph",
              size: "1em",
              role: "img",
              "aria-label": message(
                shown.direction === "asc" ? "list.ascending" : "list.descending"
              ),
            })
      ),
      label: message("list.order"),
      children: () =>
        createElement(
          "ul",
          { className: "simetra-order__columns" },
          columns.map(({ name, title, direction }) =>
            createElement(
              "li",
              { key: name },
              createElement(SortButton, {
                title,
                direction,
                onSort: () => onSort(name),
              })
            )
          )
        ),
    }),
    onClear === undefined
      ? null
      : createElement(
          "button",
          {
            type: "button",
            className: "simetra-chip__remove",
            "aria-label": message("list.usualOrder"),
            onClick: onClear,
          },
          createElement(X, { size: "1em", "aria-hidden": true })
        )
  )
}
