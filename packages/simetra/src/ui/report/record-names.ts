import { createElement, useCallback, type ReactElement } from "react"
import {
  reportCellAttribute,
  standardAttribute,
  scopeFieldOf,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogEntryReport,
  type CatalogIndex,
} from "simetra/model"
import type { TextOptions } from "simetra/ui/model"
import { ValueList } from "../fields/value-list"
import { useSingularTitles } from "../card/record-heading"
import { useValuesTitle } from "../record-title"
import type { FilterField } from "./filter-text"
import { elementTitle, fieldTitle, reportColumns } from "./report-fields"
import type { SheetContext } from "./sheet-part"

/*
 * Записи, на які звіт посилається не реквізитом-посиланням: скоуп — самим UUID,
 * поліморфне поле — парою. Людині потрібна назва, тож обидва показуються як
 * посилання на свій об'єкт.
 */

/** The name of a record a report is grouped by; the function is stable. */
export function useReportRecordName(): SheetContext["recordName"] {
  const title = useValuesTitle()
  const singular = useSingularTitles()
  return useCallback(
    ({ entry, key, presentation, date, ofPair }) => {
      const main = entry.presentation?.attribute
      const dated = standardAttribute(entry, "date")?.name
      const text = title(
        {
          ...(main === undefined ? {} : { [main]: presentation }),
          ...(dated === undefined || date === undefined
            ? {}
            : { [dated]: date }),
        },
        key,
        entry
      )
      return ofPair ? `${singular(entry)} ${text}` : text
    },
    [title, singular]
  )
}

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
  if (root === undefined) return attribute
  // Порожнім носій буває лише там, де це дозволено: інакше такий відбір зайвий.
  const { notNull } = attribute
  return { ...refTo(root.id), ...(notNull === undefined ? {} : { notNull }) }
}

/** The type a field of the report has in a filter: what its values mean to a person. */
export function filterAttribute(
  of: { readonly report: CatalogEntryReport; readonly catalog: CatalogIndex },
  field: string
): CatalogEntryAttribute | undefined {
  const { report, catalog } = of
  const attribute = reportColumns(of).get(field)
  const register = catalog.registerById.get(report.sources[0]!.register)
  return attribute && carrierAsRef(attribute, catalog, register?.scopeKind)
}

/**
 * What a condition of a filter names, for the words of the filter: a field, or a
 * measure with the number of its cell.
 */
export function filterMember(
  of: { readonly report: CatalogEntryReport; readonly catalog: CatalogIndex },
  id: string,
  options: TextOptions
): FilterField {
  const measure = of.report.measures.find((one) => one.id === id)
  return measure === undefined
    ? {
        title: fieldTitle(of, { field: id }, options),
        attribute: filterAttribute(of, id),
      }
    : {
        title: elementTitle(of.report, measure, options),
        attribute: reportCellAttribute(id),
      }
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
