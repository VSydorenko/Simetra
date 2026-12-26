import {
  FORM_THRESHOLD_DEFAULT,
  isFormField,
  relatedListId,
  type CatalogEntry,
  type CatalogForm,
  type CatalogFormElement,
  type CatalogRelatedList,
} from "simetra/model"

/** Id полів, які заповнює людина, у порядку каталогу. */
export const formFieldIds = (entry: Pick<CatalogEntry, "attributes">) =>
  entry.attributes.flatMap((attribute) =>
    attribute.id !== undefined && isFormField(attribute) ? [attribute.id] : []
  )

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
      ...formFieldIds(entry).map((id): CatalogFormElement => ({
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
