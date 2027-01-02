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
export function standardAttribute<
  A extends Pick<CatalogEntryAttribute, "id"> = CatalogEntryAttribute,
>(
  entry: { id: string; attributes: readonly A[] },
  logicalName: string
): A | undefined {
  const id = standardElementId(entry.id, { logicalName })
  return entry.attributes.find((attribute) => attribute.id === id)
}

/** An object as far as its name is made of its attributes. */
interface NamedObject<A> {
  id: string
  attributes: readonly A[]
  presentation?: { attribute: string } | undefined
}

/** The attribute that names a row of the object; `undefined` — the kind has none. */
export const mainAttributeOf = <
  A extends Pick<CatalogEntryAttribute, "id" | "name">,
>({
  presentation,
  attributes,
}: NamedObject<A>): A | undefined =>
  presentation === undefined
    ? undefined
    : attributes.find(({ name }) => name === presentation.attribute)

/**
 * The date of an object whose rows are named by a number: without it the name of
 * a document is not complete.
 */
export function dateAttributeOf<
  A extends Pick<CatalogEntryAttribute, "id" | "name">,
>(object: NamedObject<A>): A | undefined {
  const number = standardAttribute(object, "number")
  return number !== undefined && number === mainAttributeOf(object)
    ? standardAttribute(object, "date")
    : undefined
}

/**
 * Whether the attribute is a field a person fills: not a service one and not a
 * standard one that no command writes (the times of the row, the deletion
 * mark), which the system keeps.
 */
export function isFormField(attribute: CatalogEntryAttribute): boolean {
  const { id, service, insert, update } = attribute
  if (service === true) return false
  return id === undefined || !isStandardField(attribute) || insert || update
}

/** Whether the kind gives the attribute: the application has not declared it. */
export const isStandardField = ({
  id,
}: Pick<CatalogEntryAttribute, "id">): boolean =>
  id === undefined || parseStandardElementId(id) !== undefined

/**
 * The flags that say what state a record is in: posted, published, an invalid
 * user. Only an action or the platform changes them, so they are no form
 * fields, yet a person has to see them. The deletion mark is not one of them:
 * it is shown on the record itself.
 */
// Перелік іменами, щоб слово й тон кожної вимагав компілятор; з переходами
// дій у реєстрі видів його звіряє тест.
export const RECORD_FLAGS = ["posted", "published", "invalid"] as const

export type RecordFlagName = (typeof RECORD_FLAGS)[number]

/** The {@link RECORD_FLAGS} the object has. */
export const recordFlags = (
  entry: CatalogEntry
): readonly { flag: RecordFlagName; attribute: CatalogEntryAttribute }[] =>
  RECORD_FLAGS.flatMap((flag) => {
    const attribute = standardAttribute(entry, flag)
    return attribute === undefined ? [] : [{ flag, attribute }]
  })
