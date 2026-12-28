import type { RowView } from "simetra/data/react"
import {
  standardAttribute,
  type CatalogEntry,
  type CatalogEntryAttribute,
} from "simetra/model"
import { useTexts } from "../messages"
import { isUnnamed, valuesOf } from "../record-title"
import { foundBy } from "./ref-search"

/**
 * Says by which field a row is found, «Tax id: 12345678»; `undefined` — the
 * name says it. A row without a name is told from the others by its code.
 */
export function useFoundByText(): (
  entry: CatalogEntry,
  text: string
) => (row: RowView) => string | undefined {
  const { title } = useTexts()
  return (entry, text) => {
    const found = foundBy(entry, text)
    const code = standardAttribute(entry, "code")
    const said = (
      { name, title: own }: Pick<CatalogEntryAttribute, "name" | "title">,
      value: unknown
    ) =>
      `${title(`catalog.${entry.kind}.${entry.name}.${name}`, own, name)}: ${String(value)}`
    return (row) => {
      const by = found(row).map(({ attribute, value }) =>
        said(attribute, value)
      )
      if (by.length > 0) return by.join(" · ")
      const own = code && isUnnamed(row, entry) && valuesOf(row)?.[code.name]
      return own ? said(code, own) : undefined
    }
  }
}
