import {
  createElement,
  Fragment,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"
import type { OrderBy } from "simetra/model"
import type { FieldColumn } from "../fields"
import type { RowScope } from "../fields/ref-search"
import { openTableSettings } from "../table-settings/open-settings"
import { useTableSettings } from "../table-settings/settings-button"
import { FilterBar } from "./filter-bar"
import {
  ownSortable,
  writeListAddress,
  type ListAddress,
  type ListSearch,
  type ListSelection,
} from "./list-address"
import type { ListChoice } from "./list-choice"
import { OrderLabel } from "./order-label"
import type { ScreenField } from "./screen-choice"
import { directionOf, nextSort } from "./sort-button"

/** The address of a list and its changes. */
export interface ListAddressState {
  /** What the address says now, not yet judged. */
  readonly search: ListSearch | undefined
  /** Changes the latest address; the promise gives it once it has settled. */
  go(
    change: (latest: ListSelection) => ListSelection,
    options: { replace: boolean }
  ): Promise<ListSearch> | void
  onFilter(
    change: (filter: ListSelection["filter"]) => ListSelection["filter"]
  ): void
  onSort(name: string): void
  /** What of an address is in force. */
  read(search: ListSearch): ListAddress
}

/** The filter and the order of a list: of its page, else kept beside the list. */
export function useListAddress(options: {
  search: ListSearch | undefined
  /** Without it the list keeps the address itself. */
  onSearch:
    | ((
        change: (latest: ListSearch) => ListSearch,
        options: { replace: boolean }
      ) => Promise<ListSearch> | void)
    | undefined
  /** The address a list that keeps it opens with. */
  initial(): ListSearch
  /** What of an address is in force. */
  read(search: ListSearch): ListAddress
  /** The order without the choice of a person. */
  usual: OrderBy
  /** Called at each change of the address. */
  onChange(): void
}): ListAddressState {
  const { onSearch, read, usual } = options
  // Вбудований список адреси не має: відбір живе разом із ним.
  const [ownSearch, setOwnSearch] = useState<ListSearch>(options.initial)
  // Наступний відбір — від останньої адреси, а не від показаної: доки рядки
  // їдуть, екран ще тримає попередню, і друга дія скасувала б першу.
  const go: ListAddressState["go"] = (change, how) => {
    const update = (latest: ListSearch) =>
      writeListAddress(change(read(latest)))
    options.onChange()
    if (onSearch !== undefined) return onSearch(update, how)
    setOwnSearch(update)
  }
  return {
    search: onSearch === undefined ? ownSearch : options.search,
    go,
    read,
    // Новий запис історії: «Назад» скасовує відбір. Сортування — заміна: три
    // натиски на заголовок не коштують трьох «Назад».
    onFilter: (change) =>
      void go((latest) => ({ ...latest, filter: change(latest.filter) }), {
        replace: false,
      }),
    onSort: (name) =>
      void go(
        (latest) => ({ ...latest, sort: nextSort(name, latest.sort, usual) }),
        { replace: true }
      ),
  }
}

export interface ListBarProps {
  /** Every column an address may name. */
  known: readonly FieldColumn[]
  /** The columns a person may show and filter by. */
  available: readonly FieldColumn[]
  shown: readonly FieldColumn[]
  /** Whether the rows may be sorted by a column; by default by its own value. */
  sortable?: ((this: void, column: FieldColumn) => boolean) | undefined
  titleOf(this: void, column: FieldColumn): string
  /** What of the address is in force. */
  address: ListAddress
  /** The order as a person knows it. */
  order: OrderBy
  change: Omit<ListAddressState, "search">
  rowScope: RowScope | null
  /** The object that keeps the choice of columns; `undefined` — nothing does. */
  store: string | undefined
  edit: ListChoice["edit"]
  /** The look of the table under the bar. */
  look: ListChoice["look"]
  problem: ListChoice["problem"]
  /** The fields the person chose; `undefined` — the choice is still being read. */
  fields: readonly ScreenField[] | undefined
  /** The place of the list has given this column its value: it has no field here. */
  isFixed?: ((this: void, column: FieldColumn) => boolean) | undefined
  /** What the table is called in its settings. */
  name: string
  /** The id of the text that tells why the choice cannot be changed. */
  reasonId: string
  /** Fits every shown column to what the loaded rows say. */
  onFitColumns(): void
  /** The table under the bar. */
  grid: RefObject<HTMLElement | null>
  /** The search line. */
  search?: ReactNode
  /** What else of the address makes an entry of the history, as text. */
  entry?: string | undefined
}

/** The bar over a table: the filter, the settings of the table, the order. */
export function ListBar(props: ListBarProps): ReactElement {
  const { known, available, shown, titleOf, address, order, store } = props
  const { go, read, onFilter, onSort } = props.change
  const isFree = (column: FieldColumn) => props.isFixed?.(column) !== true
  const fields = props.fields?.filter(({ column }) => isFree(column))
  const ordered = known.find(({ name }) => name === order[0]?.attribute)
  const settings = useTableSettings({
    table: props.grid,
    name: props.name,
    choice:
      store === undefined
        ? undefined
        : {
            ...{ store, available, titleOf, hasDensity: true },
            chosen: shown,
            edit: props.edit,
            look: props.look,
            problem: props.problem,
            reasonId: props.reasonId,
            onFit: props.onFitColumns,
          },
    filter: {
      ...{ columns: available, known, titleOf },
      filter: address.filter,
      rowScope: props.rowScope,
      // Суддя всієї адреси: умова, придатна сама, разом із рештою буває зайва.
      judge: (filter) => read(writeListAddress({ ...address, filter })).filter,
      onFilter: (change, how) =>
        go(
          (latest) => ({ ...latest, filter: change(latest.filter) }),
          how
        )?.then((settled) => read(settled).filter),
      entry: props.entry,
      fields,
      allFields: props.fields,
      mayHaveField: isFree,
    },
    area: () =>
      props.grid.current?.querySelector<HTMLElement>(
        "[data-scroll], .simetra-list__still"
      ) ?? null,
    // Вузька таблиця шапки не має: інших ознак ширини тут не треба.
    narrowHint: () => {
      const head = props.grid.current?.querySelector(".simetra-list__head")
      return head != null && getComputedStyle(head).display === "none"
        ? "columns.narrow"
        : undefined
    },
  })
  return createElement(FilterBar, {
    known,
    titleOf,
    filter: address.filter,
    rowScope: props.rowScope,
    onFilter,
    fields,
    live: settings.live,
    isInWindow: settings.opened !== undefined,
    isOpen: settings.opened?.section === "filter",
    mark: settings.mark,
    onOpen: (label) =>
      openTableSettings(props.grid, {
        section: "filter",
        condition: label?.name,
        from: label?.element,
      }),
    search: props.search,
    settingsButton: settings.button,
    order: createElement(OrderLabel, {
      shown: ordered && {
        title: titleOf(ordered),
        direction: directionOf(order, ordered.name)!,
      },
      needed:
        ordered !== undefined &&
        !shown.some(({ name }) => name === ordered.name),
      columns: shown.filter(props.sortable ?? ownSortable).map((column) => ({
        name: column.name,
        title: titleOf(column),
        direction: directionOf(order, column.name),
      })),
      onSort,
      onClear:
        address.sort === undefined
          ? undefined
          : () =>
              void go((latest) => ({ ...latest, sort: undefined }), {
                replace: true,
              }),
    }),
    dropped: address.dropped,
    onForget: () => void go((latest) => latest, { replace: true }),
  })
}

/** The title with «Create» and the filter: one row when no title is on the screen. */
export function ListBars(props: {
  untitled: boolean
  children?: ReactNode
}): ReactElement {
  return props.untitled
    ? createElement("div", { className: "simetra-list__bars" }, props.children)
    : createElement(Fragment, null, props.children)
}
