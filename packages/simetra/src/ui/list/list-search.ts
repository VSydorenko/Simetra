import {
  encodeFilterValue,
  type CatalogEntry,
  type Filter,
} from "simetra/model"
import type { FieldColumn } from "../fields/columns"
import { fieldKind } from "simetra/ui/model"

/*
 * Рядок пошуку → умова читання: чиста функція для хоста й завантажувача
 * маршруту. Поля й режим дає каталог, тут лише збіг.
 */

/** What a person searches an object by: `search` of its catalog entry. */
export type SearchFields = NonNullable<CatalogEntry["search"]>

const INTEGER = /^-?\d+$/

/** Збіг слова в одному полі; `undefined` — у це поле таке слово не лягає. */
function match(
  { name, attribute }: FieldColumn,
  word: string,
  mode: SearchFields["mode"]
): Filter | undefined {
  const kind = fieldKind(attribute)
  if (kind !== "integer" && kind !== "decimal")
    return { attribute: name, op: mode, value: word }
  const value = kind === "integer" && INTEGER.test(word) ? Number(word) : word
  return "error" in encodeFilterValue(attribute, value, "where", "structural")
    ? undefined
    : { attribute: name, op: "eq", value }
}

/**
 * The conditions of a searched text: under `contains` every word is in some
 * field, under `startsWith` some field starts with the whole text. A word no
 * field can hold gives a condition no row meets.
 */
// `startsWith` на слова не ділиться: «м8» не є початком «Болт м8», тож друге
// слово завжди давало б порожньо.
export function searchConditions(
  text: string,
  { fields, mode }: SearchFields,
  columns: readonly FieldColumn[],
  keyName: string
): Filter[] {
  const whole = text.trim()
  if (whole === "") return []
  const words =
    mode === "startsWith"
      ? [whole]
      : [
          // Повтор слова нічого не звужує, лише забирає місце в межі запиту.
          ...new Map(
            whole.split(/\s+/).map((word) => [word.toLowerCase(), word])
          ).values(),
        ]
  const searched = fields.flatMap(
    (name) => columns.find((column) => column.name === name) ?? []
  )
  return words.map((word) => {
    const [first, ...rest] = searched.flatMap(
      (column) => match(column, word, mode) ?? []
    )
    // Без умови список показав би все, а не нічого.
    if (first === undefined) return { attribute: keyName, op: "isNull" }
    return rest.length === 0 ? first : { or: [first, ...rest] }
  })
}
