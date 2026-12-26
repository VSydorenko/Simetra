import {
  isFormField,
  postAction,
  standardAttribute,
  type CatalogEntry,
  type CatalogInterfaceObject,
  type OrderBy,
} from "simetra/model"
import { headerColumns, type FieldColumn } from "../fields/columns"

/*
 * Які колонки має список (спека моделі інтерфейсу §5.5): чисті функції над
 * записом каталогу й оголошенням об'єкта, без React.
 */

/** Колонки за id реквізитів, у їхньому порядку; невідомий id пропущено. */
function byIds(
  entry: CatalogEntry,
  ids: readonly string[]
): readonly FieldColumn[] {
  const known = new Map(headerColumns(entry).map((c) => [c.attribute.id, c]))
  return ids.flatMap((id) => known.get(id) ?? [])
}

/**
 * The columns a person may show and filter by: every one of the header, also
 * the times of the row and the deletion mark, without bare `UUID` values and
 * without the attributes the application does not offer (`offerToUser: false`).
 * What the declared list names is always here.
 */
export function availableColumns(
  entry: CatalogEntry,
  presentation: CatalogInterfaceObject | undefined
): readonly FieldColumn[] {
  const declared = new Set(presentation?.list?.columns)
  const offered = presentation && new Set(presentation.elements.attributes)
  return headerColumns(entry).filter(({ attribute }) => {
    const { id, type } = attribute
    if (id !== undefined && declared.has(id)) return true
    if (type === "UUID") return false
    // Поле форми, якого немає в каталозі елементів, застосунок не пропонує.
    return !(
      offered !== undefined &&
      id !== undefined &&
      isFormField(attribute) &&
      !offered.has(id)
    )
  })
}

/**
 * The columns of a list nobody has changed: the declared ones; without a
 * declaration the fields a person fills and whether the document is posted.
 */
export function usualColumns(
  entry: CatalogEntry,
  presentation: CatalogInterfaceObject | undefined
): readonly FieldColumn[] {
  const declared = byIds(entry, presentation?.list?.columns ?? [])
  if (declared.length > 0) return declared
  const available = availableColumns(entry, presentation)
  const posted = standardAttribute(entry, postAction.transition!.column)
  const usual = available.filter(
    ({ attribute }) => isFormField(attribute) || attribute === posted
  )
  return usual.length > 0 ? usual : available
}

/** The declared order of the list; `undefined` — there is none. */
export function declaredOrder(
  entry: CatalogEntry,
  presentation: CatalogInterfaceObject | undefined
): OrderBy | undefined {
  const order = (presentation?.list?.sort ?? []).flatMap(
    ({ attribute, direction }) =>
      byIds(entry, [attribute]).map(({ name }) => ({
        attribute: name,
        direction,
      }))
  )
  return order.length === 0 ? undefined : order
}
