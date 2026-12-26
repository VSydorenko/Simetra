import { ArrowDown, ArrowUp } from "lucide-react"
import { createElement, type ReactElement } from "react"
import type { OrderBy } from "simetra/model"
import type { ListSort } from "./list-address"

export type SortDirection = ListSort["direction"]

/** `aria-sort` of the header of a column shown in this direction. */
export const ariaSort = (direction: SortDirection | undefined) =>
  direction === undefined
    ? undefined
    : direction === "asc"
      ? ("ascending" as const)
      : ("descending" as const)

/** The direction the rows are in by this column: only the first field counts. */
export const directionOf = (
  orderBy: OrderBy,
  attribute: string
): SortDirection | undefined =>
  orderBy[0]?.attribute === attribute ? orderBy[0].direction : undefined

/**
 * What a press on the header of `attribute` chooses: ascending, descending, the
 * usual order (`undefined`). A step that would leave the column in the
 * direction it already shows is skipped.
 */
export function nextSort(
  attribute: string,
  chosen: ListSort | undefined,
  usual: OrderBy
): ListSort | undefined {
  const own = chosen?.attribute === attribute ? chosen.direction : undefined
  const steps = ["asc", "desc", undefined] as const
  const byDefault = directionOf(usual, attribute)
  const shown = own ?? (chosen === undefined ? byDefault : undefined)
  const at = steps.indexOf(own)
  const next = [1, 2]
    .map((step) => steps[(at + step) % steps.length])
    .find((step) => shown === undefined || (step ?? byDefault) !== shown)
  return next === undefined ? undefined : { attribute, direction: next }
}

/** The header of a column that sorts the rows. */
export function SortButton(props: {
  title: string
  direction: SortDirection | undefined
  onSort(): void
}): ReactElement {
  const { title, direction, onSort } = props
  return createElement(
    "button",
    { type: "button", className: "simetra-sort", onClick: onSort },
    createElement("span", { className: "simetra-sort__title" }, title),
    // Місце стрілки стоїть завжди: натиск не рухає назви.
    createElement(
      "span",
      { className: "simetra-sort__glyph", "aria-hidden": true },
      direction === undefined
        ? null
        : createElement(direction === "asc" ? ArrowUp : ArrowDown, {
            size: "1em",
          })
    )
  )
}
