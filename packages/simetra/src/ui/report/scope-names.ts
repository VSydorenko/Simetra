import { createElement, Fragment, type ReactElement } from "react"
import type { CatalogEntryAttribute } from "simetra/model"
import { RefView } from "../fields"
import { useTexts } from "../messages"

/** Скільки скоупів називає рядок; решту каже число. */
const SCOPES = 3

/** The scopes a report covered, by the names of the rows of the scope root. */
export function ScopeNames(props: {
  root: string
  ids: readonly string[]
}): ReactElement {
  const { root, ids } = props
  const { message } = useTexts()
  const attribute: CatalogEntryAttribute = {
    ...{ name: "scope", column: "scope", type: "Ref" },
    ...{ required: false, insert: false, update: false },
    ref: { object: root, constraint: "scope" },
  }
  const rest = ids.length - SCOPES
  return createElement(
    Fragment,
    null,
    ids
      .slice(0, SCOPES)
      .map((id, i) =>
        createElement(
          Fragment,
          { key: id },
          i === 0 ? null : ", ",
          createElement(RefView, { attribute, value: id, rowScope: null })
        )
      ),
    rest > 0 ? `, ${message("filter.more")} ${rest}` : null
  )
}
