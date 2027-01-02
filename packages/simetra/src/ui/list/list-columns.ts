import {
  fieldOrderable,
  isFormField,
  keyColumn,
  listField,
  recordFlags,
  standardElementId,
  fieldKind,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogIndex,
  type CatalogInterfaceObject,
  type OrderBy,
  type TableChoice,
} from "simetra/model"
import { headerColumns, isObjectRef, type FieldColumn } from "../fields/columns"
import { folderFlag, foldersFirst } from "../folder"

/*
 * Які колонки має список (спека моделі інтерфейсу §5.5): чисті функції над
 * записом каталогу й оголошенням об'єкта, без React.
 */

/** Колонки за id реквізитів, у їхньому порядку; невідомий id пропущено. */
function byIds(
  columns: readonly FieldColumn[],
  ids: readonly string[]
): readonly FieldColumn[] {
  const known = new Map(columns.map((c) => [c.attribute.id, c]))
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
    const { id } = attribute
    if (id !== undefined && declared.has(id)) return true
    if (fieldKind(attribute) === "uuid") return false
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
 * declaration the fields a person fills and the state flags of the record.
 */
export function usualColumns(
  entry: CatalogEntry,
  presentation: CatalogInterfaceObject | undefined
): readonly FieldColumn[] {
  const declared = byIds(
    headerColumns(entry),
    presentation?.list?.columns ?? []
  )
  if (declared.length > 0) return declared
  const available = availableColumns(entry, presentation)
  const flags = recordFlags(entry).map(({ attribute }) => attribute)
  const usual = available.filter(
    // Групу видно зі знака перед назвою.
    ({ attribute }) =>
      (isFormField(attribute) && attribute !== folderFlag(entry)) ||
      flags.includes(attribute)
  )
  return usual.length > 0 ? usual : available
}

/** The declared order of the list; `undefined` — there is none. */
export function declaredOrder(
  entry: CatalogEntry,
  presentation: CatalogInterfaceObject | undefined
): OrderBy | undefined {
  // Ключ — не реквізит, а сортувати за ним можна: останнім або єдиним полем.
  const keyId = standardElementId(entry.id, keyColumn(false))
  const order = (presentation?.list?.sort ?? []).flatMap(
    ({ attribute, direction }) => {
      const name =
        attribute === keyId
          ? entry.keyName
          : byIds(headerColumns(entry), [attribute])[0]?.name
      return name === undefined ? [] : [{ attribute: name, direction }]
    }
  )
  return order.length === 0 ? undefined : order
}

/**
 * What the rows are read by when a person sorts by the column: its own name, and
 * for a reference to one object the path to the name of its target. `undefined` —
 * the column gives no order.
 */
function orderAttribute(
  entry: CatalogEntry,
  catalog: CatalogIndex,
  attribute: CatalogEntryAttribute
): string | undefined {
  if (fieldOrderable(attribute)) return attribute.name
  if (!isObjectRef(attribute)) return undefined
  // Ціль поза каталогом не має ні назви, ні прав: порядку за нею немає.
  const target = catalog.byId.get(attribute.ref!.object)
  if (target?.presentation === undefined) return undefined
  const path = `${attribute.name}.${target.presentation.attribute}`
  const field = listField(entry, path, "logical", [target])
  return "steps" in field && fieldOrderable(field.attribute) ? path : undefined
}

/** Whether the rows of a list may be sorted by a column of its object. */
export const sortableIn =
  (entry: CatalogEntry, catalog: CatalogIndex) =>
  ({ attribute }: FieldColumn): boolean =>
    orderAttribute(entry, catalog, attribute) !== undefined

/**
 * The order as the list reads it, whoever gave it: the press on a header, the
 * address, the declaration or the route. A person and the address name columns;
 * the read names a field. The rows without a value stand last in either
 * direction.
 */
export function readOrder(
  entry: CatalogEntry,
  catalog: CatalogIndex,
  order: OrderBy
): OrderBy {
  return foldersFirst(
    entry,
    order.map((one) => {
      // Ключ порожнім не буває, і місце порожніх забрало б у нього індекс.
      if (one.attribute === entry.keyName) return one
      const own = entry.attributes.find(({ name }) => name === one.attribute)
      const attribute = own && orderAttribute(entry, catalog, own)
      return {
        nulls: "last",
        ...one,
        ...(attribute === undefined ? {} : { attribute }),
      }
    })
  )
}

/** The columns a person chooses from. */
export interface OfferedColumns {
  /** Every column that may be shown. */
  readonly available: readonly FieldColumn[]
  /** The columns shown until the person chooses. */
  readonly usual: readonly FieldColumn[]
}

/**
 * The columns a person chose, in their order, and the ids this build does not
 * offer: a gone attribute is not shown and not forgotten. None of them known —
 * the usual columns.
 */
export function chosenColumns(
  { available, usual }: OfferedColumns,
  ids: readonly string[]
): {
  readonly shown: readonly FieldColumn[]
  readonly unknown: readonly string[]
} {
  // Колонку, якої застосунок більше не пропонує, людина б і не вимкнула.
  const shown = byIds(available, ids)
  const known = new Set(shown.map(({ attribute }) => attribute.id))
  return {
    shown: shown.length > 0 ? shown : usual,
    unknown: ids.filter((id) => !known.has(id)),
  }
}

/** The ids of the attributes, in the order of the columns. */
export const idsOf = (columns: readonly FieldColumn[]): ReadonlySet<string> =>
  new Set(columns.flatMap(({ attribute }) => attribute.id ?? []))

/**
 * `order` with the ids of `previous` that are not `known`, each on its place:
 * after the nearest one before it there that is left, else first. An unknown id
 * of `order` that `previous` no longer has is dropped.
 */
export function withUnknown(
  known: ReadonlySet<string>,
  order: readonly string[],
  previous: readonly string[]
): string[] {
  const unknown = new Set(previous.filter((id) => !known.has(id)))
  const placed = order.filter((id) => known.has(id) || unknown.has(id))
  let at = 0
  for (const id of previous) {
    const stands = placed.indexOf(id)
    if (stands >= 0) at = stands + 1
    else if (unknown.has(id)) placed.splice(at++, 0, id)
  }
  return placed
}

/**
 * The change that shows `next` in a table whose choice is `now`. The columns
 * this build does not know keep their places.
 */
// Повний порядок рахуємо тут, у мить натиску, а не в самій зміні: писар
// накладає весь ланцюг змін наново, також на тіло, яке їх уже має, і правило
// всередині зміни зсувало б невідомі за сусідами проміжних кроків.
export function showing(
  { available }: OfferedColumns,
  now: TableChoice,
  next: readonly FieldColumn[]
): <S extends TableChoice>(latest: S) => S {
  const known = idsOf(available)
  const order = withUnknown(known, [...idsOf(next)], now.columns ?? [])
  return (latest) => ({
    ...latest,
    columns: withUnknown(known, order, latest.columns ?? []),
  })
}
