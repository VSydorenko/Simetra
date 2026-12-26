import {
  ORDER_BY_MAX,
  isStandardField,
  standardAttribute,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type OrderBy,
} from "simetra/model"

/*
 * Група довідника (`hierarchyType: "FoldersAndItems"`) — різновид запису, а не
 * інший об'єкт: його каже ознака самого рядка.
 */

/** The flag that tells a folder from an item; `undefined` — no folders here. */
export const folderFlag = (
  entry: CatalogEntry
): CatalogEntryAttribute | undefined => standardAttribute(entry, "isFolder")

/** Whether the values are of a folder. */
export function isFolder(
  entry: CatalogEntry,
  values: Readonly<Record<string, unknown>> | undefined
): boolean {
  const flag = folderFlag(entry)
  return flag !== undefined && values?.[flag.name] === true
}

/** Whether a create may make a folder. */
export const takesFolders = (entry: CatalogEntry): boolean =>
  folderFlag(entry)?.insert === true

/** The field names a folder: it is the parent of a record that has folders. */
export function namesFolder(
  attribute: CatalogEntryAttribute,
  target: CatalogEntry
): boolean {
  const parent = standardAttribute(target, "parent")
  return (
    folderFlag(target) !== undefined &&
    parent !== undefined &&
    parent.id === attribute.id
  )
}

/** Without the attributes the application declared: a folder has none of them. */
export const folderValues = (
  entry: CatalogEntry,
  values: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> => {
  const own = new Set(
    entry.attributes.filter((one) => !isStandardField(one)).map((a) => a.name)
  )
  return Object.fromEntries(
    Object.entries(values).filter(([name]) => !own.has(name))
  )
}

/**
 * Whether the attribute of an item always has a value. The own attributes of a catalog with
 * folders are empty in a folder, but its card does not show them.
 */
export const neverEmpty = (attribute: CatalogEntryAttribute): boolean =>
  attribute.notNull === true || attribute.notNullForItem === true

/**
 * The order with the folders before the items, whatever the rest of it is: a
 * list a person has sorted would mix them otherwise. The last member of an order
 * that is full gives its place.
 */
export function foldersFirst(entry: CatalogEntry, order: OrderBy): OrderBy {
  const flag = folderFlag(entry)
  if (
    flag === undefined ||
    order.some(({ attribute }) => attribute === flag.name)
  )
    return order
  const isKey = ({ attribute }: OrderBy[number]) => attribute === entry.keyName
  return [
    { attribute: flag.name, direction: "desc" },
    ...order.filter((one) => !isKey(one)).slice(0, ORDER_BY_MAX - 1),
    ...order.filter(isKey),
  ]
}
