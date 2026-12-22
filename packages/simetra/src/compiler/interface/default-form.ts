import {
  FORM_THRESHOLD_DEFAULT,
  parseStandardElementId,
  relatedListId,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogForm,
  type CatalogFormElement,
  type CatalogRelatedList,
} from "simetra/model"

/**
 * Чи показує типова форма поле реквізиту; те саме правило — у каталозі
 * елементів. Службовий реквізит людині не показують, а стандартне поле, якого
 * не пише жодна команда, веде система.
 */
export function isFormField<A extends CatalogEntryAttribute>(
  attribute: A
): attribute is A & { id: string } {
  const { id, service, insert, update } = attribute
  if (id === undefined || service === true) return false
  return parseStandardElementId(id) === undefined || insert || update
}

/**
 * Форма об'єкта, який її не оголошує: поля шапки в порядку каталогу, таблиця
 * на кожну табличну частину, далі пов'язані списки. `lists` — результат
 * `relatedLists` по всій моделі, `pinned` — id реквізитів, чиє поле
 * закріплене (`personAttributes`). Решта властивостей — типові значення
 * `formSchema`.
 */
export function defaultForm(
  entry: Pick<CatalogEntry, "id" | "attributes" | "tabularSections">,
  lists: ReadonlyMap<string, readonly CatalogRelatedList[]>,
  pinned: Pick<ReadonlySet<string>, "has">
): CatalogForm {
  return {
    arrangement: "auto",
    threshold: FORM_THRESHOLD_DEFAULT,
    customizable: true,
    elements: [
      ...entry.attributes
        .filter(isFormField)
        .map(({ id }): CatalogFormElement => ({
          type: "field",
          attribute: id,
          ...(pinned.has(id) ? { pinned: true } : {}),
          movable: true,
        })),
      ...entry.tabularSections.map((section): CatalogFormElement => ({
        type: "table",
        section: section.id,
        children: [],
        movable: true,
      })),
      ...(lists.get(entry.id) ?? []).map(
        ({ object, attribute }): CatalogFormElement => ({
          type: "relatedList",
          id: relatedListId(attribute),
          object,
          attribute,
          movable: true,
        })
      ),
    ],
  }
}
