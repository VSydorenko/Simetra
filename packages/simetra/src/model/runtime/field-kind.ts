import type { CatalogEntryAttribute } from "./catalog"

/*
 * Окремо від видів умови: файл, що називає логічні типи й читає контракт
 * операторів, став би другою таблицею «оператор × тип» (сторож
 * `filter-type-table-guard`).
 */

/** How a logical type is shown and edited in the slice (P4-D spec §5.3). */
export type FieldKind =
  | "text"
  | "longText"
  | "integer"
  | "decimal"
  | "boolean"
  | "date"
  | "dateTime"
  | "enum"
  | "object"
  | "uuid"
  | "unsupported"

/** The {@link FieldKind} of an attribute: an array and a pair have none of their own. */
export function fieldKind(
  a: Pick<CatalogEntryAttribute, "type" | "array" | "pair" | "enumValues">
): FieldKind {
  // Масив і пара — до типу: масив `String` не текстове поле.
  if (a.array === true || a.pair !== undefined) return "unsupported"
  switch (a.type) {
    case "String":
      return "text"
    case "Text":
      return "longText"
    case "Integer":
    case "SmallInt":
      return "integer"
    case "BigInt":
    case "Numeric":
      return "decimal"
    case "Boolean":
      return "boolean"
    case "Date":
      return "date"
    case "DateTime":
      return "dateTime"
    case "Ref":
      return a.enumValues === undefined ? "object" : "enum"
    case "UUID":
      return "uuid"
    default:
      return "unsupported"
  }
}
