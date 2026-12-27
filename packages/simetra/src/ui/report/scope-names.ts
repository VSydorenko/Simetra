import { createElement, type ReactElement } from "react"
import type { CatalogEntryAttribute } from "simetra/model"
import { ValueList } from "../fields/value-list"

/** The scopes a report covered, by the names of the rows of the scope root. */
export function ScopeNames(props: {
  root: string
  ids: readonly string[]
}): ReactElement {
  const attribute: CatalogEntryAttribute = {
    ...{ name: "scope", column: "scope", type: "Ref" },
    ...{ required: false, insert: false, update: false },
    ref: { object: props.root, constraint: "scope" },
  }
  return createElement(ValueList, {
    ...{ attribute, values: props.ids, rowScope: null },
  })
}
