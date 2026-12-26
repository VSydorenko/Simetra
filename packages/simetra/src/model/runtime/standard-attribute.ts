import {
  parseStandardElementId,
  standardElementId,
} from "../schemas/element-id"
import { postAction, publishAction } from "../kinds/actions"
import { USER_PLATFORM_COLUMNS } from "../kinds/catalog"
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

/**
 * The flags that say what state a record is in: posted, published, an invalid
 * user. Only an action or the platform changes them, so they are no form
 * fields, yet a person has to see them. The deletion mark is not one of them:
 * it is shown on the record itself.
 */
export function recordFlags(
  entry: CatalogEntry
): readonly { logicalName: string; attribute: CatalogEntryAttribute }[] {
  return [
    postAction.transition!.column,
    publishAction.transition!.column,
    USER_PLATFORM_COLUMNS.invalid.logicalName,
  ].flatMap((logicalName) => {
    const attribute = standardAttribute(entry, logicalName)
    return attribute === undefined ? [] : [{ logicalName, attribute }]
  })
}
