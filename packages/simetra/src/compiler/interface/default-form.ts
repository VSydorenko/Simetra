import {
  parseStandardElementId,
  relatedListId,
  type CatalogEntry,
} from "simetra/model"
import type { RelatedList } from "./related-lists"

/** Елемент типової форми: елементи моделі адресовано id, а не іменами. */
export type DefaultFormElement =
  | { type: "field"; attribute: string }
  | { type: "table"; section: string }
  | { type: "relatedList"; id: string; object: string; attribute: string }

export interface DefaultForm {
  arrangement: "auto"
  elements: DefaultFormElement[]
}

/**
 * Форма об'єкта, який її не оголошує: поля шапки в порядку каталогу, таблиця
 * на кожну табличну частину, далі пов'язані списки. `lists` — результат
 * `relatedLists` по всій моделі.
 */
export function defaultForm(
  entry: Pick<CatalogEntry, "id" | "attributes" | "tabularSections">,
  lists: ReadonlyMap<string, readonly RelatedList[]>
): DefaultForm {
  const fields = entry.attributes.flatMap(
    ({ id, service, insert, update }): DefaultFormElement[] => {
      if (id === undefined || service === true) return []
      // Стандартне поле, якого не пише жодна команда, веде система.
      const standard = parseStandardElementId(id) !== undefined
      if (standard && !insert && !update) return []
      return [{ type: "field", attribute: id }]
    }
  )
  return {
    arrangement: "auto",
    elements: [
      ...fields,
      ...entry.tabularSections.map((section): DefaultFormElement => ({
        type: "table",
        section: section.id,
      })),
      ...(lists.get(entry.id) ?? []).map(
        ({ object, attribute }): DefaultFormElement => ({
          type: "relatedList",
          id: relatedListId(attribute),
          object,
          attribute,
        })
      ),
    ],
  }
}
