import {
  createElement,
  Fragment,
  type ReactElement,
  type ReactNode,
} from "react"
import { RefView, type FieldColumn } from "../fields"
import { fieldKind } from "simetra/ui/model"
import type { RowScope } from "../fields/ref-search"
import { useTexts } from "../messages"
import type { ListCondition } from "./list-address"

/** Скільки вибраних назв показує мітка; решту каже число. */
const NAMES = 2

/** The value of a condition in words, for its label. */
export function ConditionText(props: {
  column: FieldColumn
  condition: ListCondition
  rowScope: RowScope | null
}): ReactElement {
  const { column, condition, rowScope } = props
  const { message } = useTexts()
  // Межі дати-часу — дні, а не моменти.
  const attribute =
    fieldKind(column.attribute) === "dateTime"
      ? { ...column.attribute, type: "Date" as const }
      : column.attribute
  const value = (one: unknown): ReactNode =>
    createElement(RefView, { attribute, value: one, rowScope })
  const parts = (): ReactNode[] => {
    if ("empty" in condition) return [message("value.empty")]
    if ("eq" in condition) return [value(condition.eq)]
    if ("contains" in condition)
      return [message("filter.contains"), " «", condition.contains, "»"]
    if ("starts" in condition)
      return [message("filter.starts"), " «", condition.starts, "»"]
    if ("in" in condition) {
      const rest = condition.in.length - NAMES
      return [
        ...condition.in
          .slice(0, NAMES)
          .flatMap((one, i) => (i === 0 ? [value(one)] : [", ", value(one)])),
        ...(rest > 0 ? [", ", message("filter.more"), ` ${rest}`] : []),
      ]
    }
    const { from, to } = condition
    if (to === undefined) return [message("period.start"), " ", value(from)]
    if (from === undefined) return [message("period.end"), " ", value(to)]
    return [value(from), " – ", value(to)]
  }
  return createElement(Fragment, null, ...parts())
}
