import type { CatalogEntry } from "simetra/model"

/**
 * The name of a record by its values: its main presentation attribute (P4-D spec
 * §5.3); `undefined` — the record has none, never its key. The attribute is the
 * entry's `presentation`, derived from the kind registry's main attribute; an
 * attribute name is never guessed, since a custom `description` is not it. A
 * numeric code or number shows its exact digits.
 */
export function valuesPresentation(
  values: Readonly<Record<string, unknown>>,
  target: CatalogEntry
): string | undefined {
  const attribute = target.presentation?.attribute
  const value = attribute === undefined ? undefined : values[attribute]
  // Самі пробіли на вигляд — порожній підпис: такі записи лишились у базах.
  if (typeof value === "string" && value.trim() !== "") return value
  // Числовий код чи номер (`Integer` — `number`, `BigInt` — `bigint`): цифри
  // як є, без локального форматування.
  if (typeof value === "number" || typeof value === "bigint")
    return String(value)
  return undefined
}
