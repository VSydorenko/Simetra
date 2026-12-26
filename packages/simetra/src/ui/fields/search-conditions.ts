import type { CatalogEntry, Filter } from "simetra/model"
import type { FieldColumn } from "./columns"
import { numberMatch } from "./number-match"

/*
 * Набраний текст → умова читання: одна чиста функція для рядка пошуку списку
 * (хост і завантажувач маршруту), поля посилання й палітри. Поля й режим дає
 * каталог, тут лише збіг.
 */

/** What a person searches an object by: `search` of its catalog entry. */
export type SearchFields = NonNullable<CatalogEntry["search"]>

/** Збіг слова в одному полі; `undefined` — у це поле таке слово не лягає. */
function match(
  { name, attribute }: FieldColumn,
  word: string,
  mode: SearchFields["mode"]
): Filter | undefined {
  const number = numberMatch(attribute, word)
  return number === "text" ? { attribute: name, op: mode, value: word } : number
}

/** A word of a searched text and the condition of every field that can hold it. */
export interface SearchedWord {
  readonly word: string
  readonly matches: readonly {
    readonly column: FieldColumn
    readonly filter: Filter
  }[]
}

/**
 * The words of a searched text with their matches: under `contains` each of
 * them, under `startsWith` the whole text as one.
 */
// `startsWith` на слова не ділиться: «м8» не є початком «Болт м8», тож друге
// слово завжди давало б порожньо.
export function searchedWords(
  text: string,
  { fields, mode }: SearchFields,
  columns: readonly FieldColumn[]
): SearchedWord[] {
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
  return words.map((word) => ({
    word,
    matches: searched.flatMap((column) => {
      const filter = match(column, word, mode)
      return filter === undefined ? [] : [{ column, filter }]
    }),
  }))
}

/**
 * The conditions of a searched text: every one of {@link searchedWords} is in
 * some field. A word no field can hold gives a condition no row meets.
 */
export function searchConditions(
  text: string,
  search: SearchFields,
  columns: readonly FieldColumn[],
  keyName: string
): Filter[] {
  return searchedWords(text, search, columns).map(({ matches }) => {
    const [first, ...rest] = matches.map(({ filter }) => filter)
    // Без умови список показав би все, а не нічого.
    if (first === undefined) return { attribute: keyName, op: "isNull" }
    return rest.length === 0 ? first : { or: [first, ...rest] }
  })
}
