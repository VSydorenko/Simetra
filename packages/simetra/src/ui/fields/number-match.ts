import {
  encodeFilterValue,
  type CatalogEntryAttribute,
  type Filter,
} from "simetra/model"
import { fieldKind } from "simetra/ui/model"

const INTEGER = /^-?\d+$/

/**
 * How a typed word is searched in a number: whole, by equality. `"text"` — the
 * attribute is not a number, `undefined` — it cannot hold the word.
 */
// Одне правило для рядка пошуку списку й вибору посилання за кодом.
export function numberMatch(
  attribute: CatalogEntryAttribute,
  word: string
): Filter | "text" | undefined {
  const kind = fieldKind(attribute)
  if (kind !== "integer" && kind !== "decimal") return "text"
  const value = kind === "integer" && INTEGER.test(word) ? Number(word) : word
  return "error" in encodeFilterValue(attribute, value, "where", "structural")
    ? undefined
    : { attribute: attribute.name, op: "eq", value }
}
