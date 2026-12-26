import type { RowView } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import { useTexts } from "../messages"
import { foundBy } from "./ref-search"

/**
 * Says by which field a row is found, «Tax id: 12345678»; `undefined` — the
 * name says it.
 */
export function useFoundByText(): (
  entry: CatalogEntry,
  text: string
) => (row: RowView) => string | undefined {
  const { title } = useTexts()
  return (entry, text) => {
    const found = foundBy(entry, text)
    return (row) =>
      found(row)
        .map(({ attribute: { name, title: own }, value }) => {
          const key = `catalog.${entry.kind}.${entry.name}.${name}`
          return `${title(key, own, name)}: ${value}`
        })
        .join(" · ") || undefined
  }
}
