import { createElement, Fragment, type ReactElement } from "react"
import type { CatalogEntryAttribute } from "simetra/model"
import { useTexts } from "../messages"
import { RefView } from "./field"
import type { RowScope } from "./ref-search"

/** Скільки назв показує перелік; решту каже число. */
const NAMES = 2

/**
 * The first values of a list in words, and how many more there are. A record that
 * is gone or closed to the person is said in words: its key tells nothing.
 */
export function ValueList(props: {
  attribute: CatalogEntryAttribute
  values: readonly unknown[]
  rowScope: RowScope | null
}): ReactElement {
  const { attribute, values, rowScope } = props
  const { message } = useTexts()
  const rest = values.length - NAMES
  return createElement(
    Fragment,
    null,
    values.slice(0, NAMES).map((value, i) =>
      createElement(
        Fragment,
        { key: i },
        i === 0 ? null : ", ",
        createElement(RefView, {
          ...{ attribute, value, rowScope },
          unavailable: message("value.missing.unavailable"),
        })
      )
    ),
    rest > 0 ? `, ${message("filter.more")} ${rest}` : null
  )
}
