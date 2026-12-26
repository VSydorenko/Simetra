import {
  parseStandardElementId,
  standardElementId,
} from "../schemas/element-id"
import type { CatalogEntry, CatalogEntryAttribute } from "./catalog"

/**
 * The standard attribute of an object by its logical name in the kind registry
 * (`deletionMark`, `posted`); `undefined` — the object has none.
 */
// За id, а не за іменем у каталозі: ім'я реквізиту залежить від стилю проєкту.
export function standardAttribute(
  entry: CatalogEntry,
  logicalName: string
): CatalogEntryAttribute | undefined {
  const id = standardElementId(entry.id, { logicalName })
  return entry.attributes.find((attribute) => attribute.id === id)
}

/**
 * Whether the attribute is a field a person fills: not a service one and not a
 * standard one that no command writes (the times of the row, the deletion
 * mark), which the system keeps.
 */
export function isFormField(attribute: CatalogEntryAttribute): boolean {
  const { id, service, insert, update } = attribute
  if (service === true) return false
  return (
    id === undefined ||
    parseStandardElementId(id) === undefined ||
    insert ||
    update
  )
}
