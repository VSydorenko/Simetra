import {
  isDate,
  zonedDayEnd,
  type CatalogEntryRegister,
  type CatalogIndex,
  type Filter,
  type OrderBy,
} from "simetra/model"
import type { UseResultInput } from "simetra/data/react"
import type { FieldColumn } from "../fields"
import {
  readListAddress,
  type ListAddress,
  type ListSearch,
} from "../list/list-address"
import { registerScope, type SelectedScope } from "../selected-scope"
import { registerTable, standardColumn } from "./register-columns"

/** The part of a page address a register owns: that of a list and the date. */
export interface RegisterSearch extends ListSearch {
  /**
   * The records in force on a date: `"today"` or `YYYY-MM-DD`; without it — all
   * of them.
   */
  at?: unknown
}

/** The date of `at`; `undefined` — every record, or no date. */
const dateOf = (at: unknown, today: string): string | undefined =>
  at === "today" ? today : typeof at === "string" && isDate(at) ? at : undefined

/** Whether the register tells what is in force on a date. */
export const hasSlice = (register: CatalogEntryRegister): boolean =>
  register.virtualTables.some(({ kind }) => kind === "sliceLast")

/** The newest first; a register without a period stands by its key. */
export function usualOrder(register: CatalogEntryRegister): OrderBy {
  const period = standardColumn(register, "period")
  return period === undefined
    ? []
    : [{ attribute: period.name, direction: "desc" }]
}

/** The read of the screen of a register and what of its address is in force. */
export function resolveRegister(
  register: CatalogEntryRegister,
  catalog: CatalogIndex,
  columns: readonly FieldColumn[],
  options: {
    search: RegisterSearch
    timezone: string
    /** The day the project has now, `YYYY-MM-DD`. */
    today: string
    selectedScope: SelectedScope
    /** What every read is narrowed by besides the address: the record of a card. */
    pinned?: Filter | undefined
  }
): {
  query: UseResultInput["query"]
  /**
   * The records in force today, narrowed by nothing a person chose; `undefined`
   * — the register tells no such thing, or the query already reads those.
   */
  inForce: UseResultInput["query"] | undefined
  address: ListAddress
  order: OrderBy
  /** The date the records are in force on; `undefined` — all of them. */
  date: string | undefined
} {
  const { search, timezone, today, pinned } = options
  const scope = registerScope(register, catalog, options.selectedScope)
  const fixed: Filter[] = [
    ...(scope === undefined
      ? []
      : [
          {
            attribute: scope.attribute,
            op: "eq" as const,
            value: scope.value,
          },
        ]),
    ...(pinned === undefined ? [] : [pinned]),
  ]
  const usual = usualOrder(register)
  const read = readListAddress(columns, search, { timezone, fixed, usual })
  const wanted = hasSlice(register) ? dateOf(search.at, today) : undefined
  const at = wanted && zonedDayEnd(wanted, timezone)
  const address =
    search.at === undefined || at !== undefined
      ? read
      : { ...read, dropped: [...read.dropped, "at"] }
  const order = address.orderBy ?? usual
  const now = hasSlice(register) ? zonedDayEnd(today, timezone) : undefined
  const sliceAt = (moment: string) =>
    ({ virtualTable: "sliceLast", at: moment }) as const
  const queryOf = (
    source: UseResultInput["query"]["source"],
    [first, ...rest]: readonly Filter[]
  ): UseResultInput["query"] => ({
    register: { kind: register.kind, name: register.name },
    source,
    ...(first === undefined
      ? {}
      : { where: rest.length === 0 ? first : { and: [first, ...rest] } }),
  })
  return {
    query: {
      ...queryOf(at === undefined ? registerTable(register) : sliceAt(at), [
        ...fixed,
        ...address.conditions,
      ]),
      ...(order.length === 0 ? {} : { orderBy: order }),
    },
    inForce:
      now === undefined || at !== undefined
        ? undefined
        : queryOf(sliceAt(now), fixed),
    address,
    order,
    date: at === undefined ? undefined : wanted,
  }
}
