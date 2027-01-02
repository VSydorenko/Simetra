import {
  createElement,
  Fragment,
  type ReactElement,
  type ReactNode,
} from "react"
import { RefView, type FieldColumn } from "../fields"
import { fieldKind } from "simetra/ui/model"
import type { RowScope } from "../fields/ref-search"
import { ValueList } from "../fields/value-list"
import { useTexts } from "../messages"
import type { ListCondition } from "./list-address"

/** The value of a condition in words, for its label. */
export function ConditionText(props: {
  column: FieldColumn
  condition: ListCondition
  rowScope: RowScope | null
  /** The kind of the condition stands beside, so only the value is said. */
  isBare?: boolean
}): ReactElement {
  const { column, condition, rowScope, isBare = false } = props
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
      return isBare
        ? [condition.contains]
        : [message("filter.contains"), " «", condition.contains, "»"]
    if ("starts" in condition)
      return isBare
        ? [condition.starts]
        : [message("filter.starts"), " «", condition.starts, "»"]
    if ("in" in condition)
      return [
        createElement(ValueList, { attribute, values: condition.in, rowScope }),
      ]
    if ("except" in condition)
      return [
        ...(isBare ? [] : [message("filter.except"), " "]),
        createElement(ValueList, {
          ...{ attribute, values: condition.except, rowScope },
        }),
      ]
    const { from, to } = condition
    if (to === undefined) return [message("filter.fromHint"), " ", value(from)]
    if (from === undefined) return [message("filter.toHint"), " ", value(to)]
    return [value(from), " – ", value(to)]
  }
  return createElement(Fragment, null, ...parts())
}
