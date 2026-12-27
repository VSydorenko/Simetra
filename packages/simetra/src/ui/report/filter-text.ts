import {
  createElement,
  Fragment,
  type ReactElement,
  type ReactNode,
} from "react"
import type {
  CatalogEntryAttribute,
  Filter,
  FilterOperator,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { RefView } from "../fields"
import { useTexts } from "../messages"

const WORDS = {
  eq: "filter.eq",
  ne: "report.ne",
  lt: "report.lt",
  lte: "report.lte",
  gt: "report.gt",
  gte: "report.gte",
  in: "filter.in",
  isNull: "filter.empty",
  contains: "filter.contains",
  startsWith: "filter.starts",
} as const satisfies Record<FilterOperator, MessageKey>

/** Скільки значень переліку показує рядок; решту каже число. */
const VALUES = 3

/** Поле відбору: назва й тип значення. */
export interface FilterField {
  readonly title: string
  readonly attribute: CatalogEntryAttribute | undefined
}

/**
 * The filters of a report in words: a number narrowed by a condition nobody sees
 * would read as the whole one.
 */
export function FilterText(props: {
  filter: Filter
  fieldOf(field: string): FilterField
}): ReactElement {
  const { message } = useTexts()
  const { fieldOf } = props
  const textOf = (node: Filter, inner: boolean): ReactNode => {
    if ("not" in node)
      return createElement(
        Fragment,
        null,
        `${message("report.not")} (`,
        textOf(node.not, false),
        ")"
      )
    if ("and" in node || "or" in node) {
      const [nodes, word] =
        "and" in node
          ? [node.and, message("report.and")]
          : [node.or, message("report.or")]
      // Дужки лише там, де без них сполучники злилися б.
      const wraps = inner && nodes.length > 1
      return createElement(
        Fragment,
        null,
        wraps ? "(" : null,
        nodes.map((one, i) =>
          createElement(
            Fragment,
            { key: i },
            i === 0 ? null : ` ${word} `,
            textOf(one, nodes.length > 1)
          )
        ),
        wraps ? ")" : null
      )
    }
    const { attribute: field, op, value } = node
    const { title, attribute } = fieldOf(field)
    const values = op === "isNull" ? [] : Array.isArray(value) ? value : [value]
    const rest = values.length - VALUES
    return createElement(
      Fragment,
      null,
      `${title} ${message(WORDS[op])}`,
      values.slice(0, VALUES).map((one: unknown, i) =>
        createElement(
          Fragment,
          { key: i },
          i === 0 ? " " : ", ",
          attribute === undefined
            ? String(one)
            : createElement(RefView, {
                attribute,
                value: one,
                rowScope: null,
              })
        )
      ),
      rest > 0 ? `, ${message("filter.more")} ${rest}` : null
    )
  }
  return createElement(Fragment, null, textOf(props.filter, false))
}
