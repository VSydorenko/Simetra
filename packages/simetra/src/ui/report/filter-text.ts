import {
  createElement,
  Fragment,
  type ReactElement,
  type ReactNode,
} from "react"
import {
  UUID_TEXT,
  type CatalogEntryAttribute,
  type Filter,
  type FilterOperator,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useCatalogIndex } from "../catalog"
import { NAMES, ValueList } from "../fields/value-list"
import { exceptOf } from "../list/list-address"
import { useTexts } from "../messages"
import { pairAsRef } from "./record-names"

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
  // Поле, якого каталог не знає: число й дату показуємо як є, а ключ людині
  // нічого не каже.
  const plain = (values: readonly unknown[]) =>
    values
      .map((value) => String(value))
      .map((text) =>
        UUID_TEXT.test(text) ? message("value.missing.unavailable") : text
      )
      .join(", ")
  const catalog = useCatalogIndex()
  const textOf = (node: Filter, inner: boolean): ReactNode => {
    const other = exceptOf(node)
    if (other !== undefined) {
      const { title, attribute } = fieldOf(other.attribute)
      return createElement(
        Fragment,
        null,
        `${title}: ${message("filter.except")} `,
        attribute === undefined
          ? plain(other.values)
          : createElement(ValueList, {
              ...{ attribute, values: other.values, rowScope: null },
            })
      )
    }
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
    // Поле з кількома видами: у кожного значення свій об'єкт, тож і назва своя.
    const pairs =
      attribute?.pair === undefined
        ? []
        : values.flatMap((one) => pairAsRef(catalog, one) ?? [])
    const isPairs = values.length > 0 && pairs.length === values.length
    return createElement(
      Fragment,
      null,
      `${title} ${message(WORDS[op])}`,
      values.length === 0 ? null : " ",
      attribute === undefined
        ? plain(values)
        : isPairs
          ? [
              pairs.slice(0, NAMES).map(({ attribute: of, value: id }, i) =>
                createElement(
                  Fragment,
                  { key: i },
                  i === 0 ? null : ", ",
                  createElement(ValueList, {
                    ...{ attribute: of, values: [id] },
                    ...{ rowScope: null, ofPair: true },
                  })
                )
              ),
              pairs.length > NAMES
                ? `, ${message("filter.more")} ${pairs.length - NAMES}`
                : null,
            ]
          : createElement(ValueList, { attribute, values, rowScope: null })
    )
  }
  return createElement(Fragment, null, textOf(props.filter, false))
}
