import type { RuntimeAttribute } from "./catalog"
import { isStandardField } from "./standard-attribute"

/**
 * Code points of the `\s` of Postgres in a database of the platform, spelled
 * out: `roles` creates it with an ICU collation and refuses another provider.
 */
// Не `\s` JS: той не знає U+001C–U+001F і U+0085, зате бере U+FEFF. Під libc і
// `C` перелік Postgres вужчий, тож з іншим провайдером він не збігся б.
export const POSTGRES_WHITESPACE: readonly number[] = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0,
  0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
  0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]

const WHITESPACE = new Set(POSTGRES_WHITESPACE)

function isBlank(text: string): boolean {
  for (const char of text) {
    if (!WHITESPACE.has(char.codePointAt(0)!)) return false
  }
  return true
}

/**
 * Whether an attribute with this logical value is empty for `required`,
 * `requiredForItem` and `requiredOnPost`: `null` or absent, a polymorphic
 * reference without one of its halves, and a single `String` or `Text` of
 * whitespace only. The last one is a value in a standard attribute, such as a
 * file named " ", unless posting requires the attribute or a setting of the
 * object does (`blankIsEmpty`). An array is a value, also an empty one and one
 * of blank texts.
 *
 * The kernels and the CHECKs of the database judge declared attributes by the
 * same condition and stay the guard. `blankIsEmpty` has no such guard: direct
 * SQL may store an empty or a blank text there.
 */
// Пара — до умови ядра «будь-яка колонка NULL» (`emptyCondition` T1). Ядро
// судить і колонку мітки перерахування як текст, але мітка порожньою не буває.
export function isAttributeEmpty(
  attribute: Pick<
    RuntimeAttribute,
    "id" | "type" | "array" | "pair" | "requiredOnPost" | "blankIsEmpty"
  >,
  value: unknown
): boolean {
  if (value === null || value === undefined) return true
  if (attribute.array === true) return false
  if (attribute.pair !== undefined) {
    const { type, id } = value as { type?: unknown; id?: unknown }
    return (type ?? null) === null || (id ?? null) === null
  }
  if (
    isStandardField(attribute) &&
    attribute.requiredOnPost !== true &&
    attribute.blankIsEmpty !== true
  )
    return false
  return (
    (attribute.type === "String" || attribute.type === "Text") &&
    typeof value === "string" &&
    isBlank(value)
  )
}

/** The attribute facts {@link isFilledByDatabase} judges by. */
type FilledFacts = Pick<
  RuntimeAttribute,
  | "required"
  | "notNull"
  | "requiredForItem"
  | "notNullForItem"
  | "defaultValue"
  | "generated"
  | "autonumber"
  | "autotime"
  | "filledByHandler"
  | "filledByDefault"
>

/**
 * Whether the database gives a value to an attribute the write leaves empty, so
 * the empty value is no problem:
 *
 * - `create` — a number, the date of a document, a column a SQL handler
 *   assigns, a generated column; a default, also one only the database computes
 *   (`filledByDefault`), only when the input does not name
 *   the attribute (`named: false`), because an explicit `null` stays empty;
 * - `update` — a number, the date and the column of a handler, no default;
 * - `post` — nothing: what is empty in the row is empty.
 *
 * The action is that of the row: a new line of a tabular section is created
 * also when its document is updated.
 */
// Саме `required: false` нічого не каже: таким він є і в реквізиту, який
// вимагає проведення чи елемент. Колонка, що не вміщає NULL і все ж не
// обов'язкова, має типове значення або її пише платформа (копія, скоуп).
export function isFilledByDatabase(
  attribute: FilledFacts,
  action: "create" | "update" | "post",
  named: boolean
): boolean {
  if (action === "post") return false
  if (
    attribute.autonumber === true ||
    attribute.autotime === true ||
    attribute.filledByHandler === true
  )
    return true
  if (action === "update") return false
  if (attribute.generated === true) return true
  return (
    !named &&
    (attribute.defaultValue !== undefined ||
      attribute.filledByDefault === true ||
      (attribute.notNull === true && !attribute.required) ||
      (attribute.notNullForItem === true && attribute.requiredForItem !== true))
  )
}
