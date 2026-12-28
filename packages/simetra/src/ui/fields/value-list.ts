import { createElement, Fragment, type ReactElement } from "react"
import type { CatalogEntryAttribute } from "simetra/model"
import { useTexts } from "../messages"
import { RecordWords } from "./record-words"
import type { RowScope } from "./ref-search"

/** Скільки назв показує перелік; решту каже число. */
export const NAMES = 2

/** The first values of a list in words, and how many more there are. */
export function ValueList(props: {
  attribute: CatalogEntryAttribute
  values: readonly unknown[]
  rowScope: RowScope | null
  ofPair?: boolean
}): ReactElement {
  const { attribute, values, rowScope, ofPair = false } = props
  const { message } = useTexts()
  const rest = values.length - NAMES
  return createElement(
    Fragment,
    null,
    values
      .slice(0, NAMES)
      .map((value, i) =>
        createElement(
          Fragment,
          { key: i },
          i === 0 ? null : ", ",
          createElement(RecordWords, { attribute, value, rowScope, ofPair })
        )
      ),
    rest > 0 ? `, ${message("filter.more")} ${rest}` : null
  )
}
