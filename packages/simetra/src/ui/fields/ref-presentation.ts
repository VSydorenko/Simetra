import type { CatalogEntry } from "simetra/model"
import type { RowView } from "simetra/data/react"

/**
 * The text of a `Ref` to an object: its main presentation attribute, else the
 * key (P4-D spec §5.3). The attribute is the entry's `presentation`, derived
 * from the kind registry's main attribute; an attribute name is never guessed,
 * since a custom `description` is not it. A numeric code or number shows its
 * exact digits. A removed or missing target shows an empty text.
 */
export function refPresentation(
  row: RowView | null,
  target: CatalogEntry
): string {
  if (row === null || row.state === "removed") return ""
  // Схований рядок значень не несе: показ — ключ, як і без значення.
  return valuesPresentation(
    row.state === "hidden" ? {} : row.values,
    row.key,
    target
  )
}

/** {@link refPresentation} of values read without a row of the store. */
export function valuesPresentation(
  values: Readonly<Record<string, unknown>>,
  key: string,
  target: CatalogEntry
): string {
  const attribute = target.presentation?.attribute
  const value = attribute === undefined ? undefined : values[attribute]
  // Колонка може бути порожньою (`''` чи `NULL`): тоді посилання не мало б
  // жодного тексту, тож показується ключ.
  if (typeof value === "string" && value !== "") return value
  // Числовий код чи номер (`Integer` — `number`, `BigInt` — `bigint`): цифри
  // як є, без локального форматування.
  if (typeof value === "number" || typeof value === "bigint")
    return String(value)
  return key
}
