import { createElement, type ReactElement } from "react"
import {
  scopeFieldOf,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogIndex,
} from "simetra/model"
import { ValueList } from "../fields/value-list"

/*
 * Записи, на які звіт посилається не реквізитом-посиланням: скоуп — самим UUID,
 * поліморфне поле — парою. Людині потрібна назва, тож обидва показуються як
 * посилання на свій об'єкт.
 */

/** Посилання на об'єкт каталогу, лише для показу назви. */
const refTo = (object: string): CatalogEntryAttribute => ({
  ...{ name: "record", column: "record", type: "Ref" },
  ...{ required: false, insert: false, update: false },
  ref: { object, constraint: "record" },
})

/** Корінь виду скоупу; поза каталогом, коли скоупи тримає чужа таблиця. */
export const scopeRoot = (
  catalog: CatalogIndex,
  scopeKind: string | undefined
): CatalogEntry | undefined =>
  scopeKind === undefined
    ? undefined
    : [...catalog.byRef.values()].find(
        (one) =>
          one.scopeKindId === scopeKind && scopeFieldOf(one) === one.keyName
      )

/** The scopes a report covered, by the names of the rows of the scope root. */
export const ScopeNames = (props: {
  root: string
  ids: readonly string[]
}): ReactElement =>
  createElement(ValueList, {
    ...{ attribute: refTo(props.root), values: props.ids, rowScope: null },
  })

/** Носій скоупу регістра показується як посилання на корінь; решта — як є. */
export function carrierAsRef(
  attribute: CatalogEntryAttribute,
  catalog: CatalogIndex,
  scopeKind: string | undefined
): CatalogEntryAttribute {
  const root =
    attribute.service === true && attribute.type === "UUID"
      ? scopeRoot(catalog, scopeKind)
      : undefined
  return root === undefined ? attribute : refTo(root.id)
}

/** Значення пари `{ type, id }` як посилання на її об'єкт. */
export function pairAsRef(
  catalog: CatalogIndex,
  value: unknown
):
  | { readonly attribute: CatalogEntryAttribute; readonly value: string }
  | undefined {
  const { type, id } = (value ?? {}) as { type?: unknown; id?: unknown }
  const target = catalog.byRef.get(String(type))
  return target === undefined || typeof id !== "string"
    ? undefined
    : { attribute: refTo(target.id), value: id }
}
