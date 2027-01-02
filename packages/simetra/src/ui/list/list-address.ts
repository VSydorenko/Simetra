import {
  CommandFailure,
  compileFilter,
  fieldInfoOfColumns,
  fieldOrderable,
  filterCollator,
  filterOperatorAllowed,
  filterFitsPages,
  isDate,
  isPathName,
  isPlainObject,
  zonedDayStart,
  type CatalogEntryAttribute,
  type Filter,
  type FilterOperator,
  type OrderBy,
} from "simetra/model"
import type { FieldColumn } from "../fields/columns"
import {
  searchConditions,
  type SearchFields,
} from "../fields/search-conditions"
import { fieldKind, type FieldKind } from "simetra/ui/model"

/*
 * Адреса списку ↔ запит читання (спека моделі інтерфейсу §5.5): чисті функції
 * без React і маршрутизатора. Адреса — чужий вхід: хибна частина відпадає з
 * назвою поля, решта діє.
 */

/** The part of a page address a list owns: what a route gives, not yet judged. */
export interface ListSearch {
  /** The name of a column; `-` before it — descending. */
  sort?: unknown
  /** One condition for a column: `{ "<column>": ListCondition }`. */
  filter?: unknown
  /** The searched text. */
  q?: unknown
}

/** The text of `q`; a router gives `?q=12` as a number. */
export const searchText = (q: unknown): string =>
  typeof q === "string" || typeof q === "number" || typeof q === "boolean"
    ? String(q).trim()
    : ""

/**
 * One condition on one column. `from` and `to` are both included; those of a
 * `DateTime` are days of the time zone of the project.
 */
export type ListCondition =
  | { readonly eq: unknown }
  | { readonly in: readonly unknown[] }
  /** Any other value, and none: a person takes away only what is named. */
  | { readonly except: readonly unknown[] }
  | { readonly contains: string }
  | { readonly starts: string }
  | { readonly from?: unknown; readonly to?: unknown }
  | { readonly empty: true }

export type ConditionKind =
  "contains" | "starts" | "eq" | "in" | "except" | "range" | "empty"

export interface ListSort {
  readonly attribute: string
  readonly direction: "asc" | "desc"
}

/** What of the address is in force. */
export interface ListSelection {
  readonly sort?: ListSort | undefined
  readonly filter: ReadonlyMap<string, ListCondition>
  /** The searched text, never empty. */
  readonly text?: string | undefined
}

export interface ListAddress extends ListSelection {
  readonly conditions: readonly Filter[]
  readonly orderBy?: OrderBy
  /** Names from the address that are not in force: unknown ones too. */
  readonly dropped: readonly string[]
}

const NEEDS: Record<ConditionKind, readonly FilterOperator[]> = {
  contains: ["contains"],
  starts: ["startsWith"],
  eq: ["eq"],
  in: ["in"],
  except: ["in", "isNull"],
  range: ["gte", "lte"],
  empty: ["isNull"],
}

/** Види умови, які мають сенс для поля; дозвіл дає таблиця операторів T0. */
const SUITED: Partial<Record<FieldKind, readonly ConditionKind[]>> = {
  text: ["contains", "starts", "eq"],
  longText: ["contains", "starts", "eq"],
  integer: ["range", "eq"],
  decimal: ["range", "eq"],
  date: ["range", "eq"],
  dateTime: ["range"],
  boolean: ["eq"],
  enum: ["in", "except"],
  object: ["in", "except"],
}

/** The kinds of condition a column takes, the usual one first. */
export function conditionKinds(
  attribute: CatalogEntryAttribute
): ConditionKind[] {
  const kinds: ConditionKind[] = [
    ...(SUITED[fieldKind(attribute)] ?? []),
    ...(attribute.notNull === true ? [] : ["empty" as const]),
  ]
  return kinds.filter((kind) =>
    NEEDS[kind].every((op) => filterOperatorAllowed(attribute, op))
  )
}

export function conditionKind(condition: ListCondition): ConditionKind {
  if ("empty" in condition) return "empty"
  if ("eq" in condition) return "eq"
  if ("in" in condition) return "in"
  if ("except" in condition) return "except"
  if ("contains" in condition) return "contains"
  if ("starts" in condition) return "starts"
  return "range"
}

/** Умова відомої форми; `null` — нічого не звужує; `undefined` — хибна. */
function readCondition(raw: unknown): ListCondition | null | undefined {
  if (!isPlainObject(raw)) return undefined
  const keys = Object.keys(raw)
  if (keys.every((key) => key === "from" || key === "to")) {
    const bounds = Object.fromEntries(
      Object.entries(raw).filter(([, bound]) => bound !== null)
    )
    return Object.keys(bounds).length === 0 ? null : bounds
  }
  if (keys.length !== 1) return undefined
  const [key] = keys
  const value = raw[key!]
  switch (key) {
    case "eq":
      return { eq: value }
    case "in":
    case "except":
      if (!Array.isArray(value)) return undefined
      if (value.length === 0) return null
      return key === "in" ? { in: value } : { except: value }
    case "contains":
    case "starts":
      if (typeof value !== "string") return undefined
      if (value === "") return null
      return key === "contains" ? { contains: value } : { starts: value }
    case "empty":
      return value === true ? { empty: true } : undefined
    default:
      return undefined
  }
}

/** Межі діапазону; `undefined` — межі не прочитати. */
function rangeFilters(
  { name: attribute, attribute: field }: FieldColumn,
  { from, to }: { readonly from?: unknown; readonly to?: unknown },
  timezone: string
): Filter[] | undefined {
  if (fieldKind(field) !== "dateTime") {
    return [
      ...(from === undefined
        ? []
        : [{ attribute, op: "gte" as const, value: from }]),
      ...(to === undefined
        ? []
        : [{ attribute, op: "lte" as const, value: to }]),
    ]
  }
  const filters: Filter[] = []
  for (const [day, op, later] of [
    [from, "gte", 0],
    // Останній день включно: до першої миті наступного.
    [to, "lt", 1],
  ] as const) {
    if (day === undefined) continue
    const value =
      typeof day === "string" && isDate(day)
        ? zonedDayStart(day, timezone, later)
        : undefined
    if (value === undefined) return undefined
    filters.push({ attribute, op, value })
  }
  return filters
}

/**
 * «Крім» деревом. `not` порожнього значення не пропускає, тож воно названо
 * окремо: інакше рядки без значення зникали б мовчки. Форма одна й для поля, що
 * порожнім не буває: за нею `exceptOf` читає умову назад.
 */
const exceptFilter = (
  attribute: string,
  value: readonly unknown[]
): Filter => ({
  or: [{ attribute, op: "isNull" }, { not: { attribute, op: "in", value } }],
})

/**
 * The values an «except» condition names; `undefined` — the filter is not one. A
 * bare `not` says another thing: it leaves out the rows without a value too.
 */
export function exceptOf(
  filter: Filter
):
  | { readonly attribute: string; readonly values: readonly unknown[] }
  | undefined {
  if (!("or" in filter) || filter.or.length !== 2) return undefined
  const [none, other] = filter.or
  if (none === undefined || !("attribute" in none) || none.op !== "isNull")
    return undefined
  if (other === undefined || !("not" in other)) return undefined
  const named = other.not
  return "attribute" in named &&
    named.op === "in" &&
    named.attribute === none.attribute &&
    Array.isArray(named.value)
    ? { attribute: named.attribute, values: named.value as unknown[] }
    : undefined
}

function filtersOf(
  column: FieldColumn,
  condition: ListCondition,
  timezone: string
): Filter[] | undefined {
  const attribute = column.name
  if ("empty" in condition) return [{ attribute, op: "isNull" }]
  if ("eq" in condition) return [{ attribute, op: "eq", value: condition.eq }]
  if ("in" in condition) return [{ attribute, op: "in", value: condition.in }]
  if ("except" in condition) return [exceptFilter(attribute, condition.except)]
  if ("contains" in condition)
    return [{ attribute, op: "contains", value: condition.contains }]
  if ("starts" in condition)
    return [{ attribute, op: "startsWith", value: condition.starts }]
  return rangeFilters(column, condition, timezone)
}

// Мова не впливає на те, чи прийме умову обчислювач, — лише на його відповідь.
const JUDGE = filterCollator("en")

/** Чи прийме читання ці умови разом: той самий суддя, що в ядра й сервера. */
function accepted(
  columns: readonly FieldColumn[],
  own: readonly Filter[],
  fits: (own: readonly Filter[]) => boolean
): boolean {
  try {
    compileFilter(
      { and: [...own] },
      fieldInfoOfColumns(columns.map((column) => column.attribute)),
      JUDGE
    )
  } catch (error) {
    if (error instanceof CommandFailure) return false
    throw error
  }
  return fits(own)
}

/** The value of the column itself has an order. */
export const ownSortable = ({ attribute }: FieldColumn): boolean =>
  fieldOrderable(attribute)

function readSort(
  columns: readonly FieldColumn[],
  raw: unknown,
  sortable: (column: FieldColumn) => boolean
): ListSort | undefined {
  if (typeof raw !== "string") return undefined
  const descending = raw.startsWith("-")
  const attribute = descending ? raw.slice(1) : raw
  const column = columns.find((one) => one.name === attribute)
  return column !== undefined && sortable(column)
    ? { attribute, direction: descending ? "desc" : "asc" }
    : undefined
}

/**
 * Judges the address of a list over its columns. A part the read would refuse
 * is left out and named in `dropped`; the rest is in force.
 */
export function readListAddress(
  columns: readonly FieldColumn[],
  search: ListSearch,
  options: {
    /** `timezone` of the catalog. */
    timezone: string
    /** The conditions the read carries besides the address. */
    fixed?: readonly Filter[]
    /** The order of the read without a sort in the address. */
    usual?: OrderBy
    /** Whether the rows may be sorted by a column; by default by its own value. */
    sortable?: (column: FieldColumn) => boolean
    /** The order as it is read; by default the given one. */
    asRead?: (order: OrderBy) => OrderBy
    /** The key of the object, the last field of any order. */
    keyName?: string
    /** What the object is searched by; without it `q` is not in force. */
    fields?: SearchFields | undefined
  }
): ListAddress {
  const { timezone, fixed = [], usual = [], keyName = "" } = options
  const { asRead = (order: OrderBy) => order } = options
  const { sortable = ownSortable } = options
  // Незмінні умови не судимо за полями: вони можуть називати й не колонки.
  const fitsIn = (orderBy: OrderBy) => (own: readonly Filter[]) =>
    filterFitsPages(
      { and: [...fixed, ...own] },
      asRead(orderBy),
      keyName,
      isPathName
    )
  const dropped: string[] = []
  const filter = new Map<string, ListCondition>()
  const conditions: Filter[] = []

  // Порядок — перший: від нього залежить, скільки умов вміщає читання. Умова
  // застосунку, що вміщалась у типовому порядку, вміщається і в вибраному.
  const wanted = readSort(columns, search.sort, sortable)
  const sort =
    wanted !== undefined && (fixed.length === 0 || fitsIn([wanted])([]))
      ? wanted
      : undefined
  const fits = fitsIn(sort === undefined ? usual : [sort])

  if (isPlainObject(search.filter)) {
    for (const [name, raw] of Object.entries(search.filter)) {
      const condition = readCondition(raw)
      if (condition === null) continue
      const column = columns.find((one) => one.name === name)
      const own =
        column !== undefined &&
        condition !== undefined &&
        conditionKinds(column.attribute).includes(conditionKind(condition))
          ? filtersOf(column, condition, timezone)
          : undefined
      if (
        own === undefined ||
        !accepted(columns, own, (one) => fits([...conditions, ...one]))
      ) {
        dropped.push(name)
        continue
      }
      filter.set(name, condition!)
      conditions.push(...own)
    }
  } else if (search.filter !== undefined) {
    dropped.push("filter")
  }

  // Останнім: завелика умова пошуку не забирає місця у відбору людини.
  const asked = searchText(search.q)
  const found =
    options.fields === undefined
      ? []
      : searchConditions(asked, options.fields, columns, keyName)
  // Ключ — не колонка, і судити умову «нічого» нема чого.
  const judged = found.filter(
    (one) => !("attribute" in one) || one.attribute !== keyName
  )
  const fitsFound = () => fits([...conditions, ...found])
  const isSearched =
    found.length > 0 &&
    (judged.length === 0 ? fitsFound() : accepted(columns, judged, fitsFound))
  if (isSearched) conditions.push(...found)
  else if (asked !== "") dropped.push("q")

  if (sort === undefined && search.sort !== undefined) {
    dropped.push(
      typeof search.sort === "string" ? search.sort.replace(/^-/, "") : "sort"
    )
  }
  return {
    filter,
    conditions,
    dropped,
    ...(isSearched ? { text: asked } : {}),
    ...(sort === undefined ? {} : { sort, orderBy: [sort] }),
  }
}

/** The address of a selection: what {@link readListAddress} reads back. */
export function writeListAddress({
  sort,
  filter,
  text,
}: ListSelection): ListSearch {
  return {
    ...(sort === undefined
      ? {}
      : { sort: `${sort.direction === "desc" ? "-" : ""}${sort.attribute}` }),
    ...(filter.size === 0 ? {} : { filter: Object.fromEntries(filter) }),
    ...(text === undefined || text === "" ? {} : { q: text }),
  }
}
