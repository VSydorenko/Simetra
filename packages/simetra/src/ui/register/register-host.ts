import {
  createElement,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react"
import { useResult } from "simetra/data/react"
import type { DataRuntime } from "simetra/data"
import type { CatalogEntryRegister, CatalogIndex } from "simetra/model"
import { PageTitle, useCatalogIndex, useTimeZone } from "../catalog"
import { refInclude, type FieldColumn } from "../fields"
import { ListBar, useListAddress } from "../list/list-bar"
import type { ListSearch } from "../list/list-address"
import { ChoiceNotice } from "../list/columns-button"
import { useListChoice } from "../list/list-choice"
import { NothingFound, useTableFocus } from "../list/list-table"
import { useTexts } from "../messages"
import {
  ChosenDocument,
  type ChosenDocumentChoice,
} from "../settings/chosen-document"
import { preloadChoice } from "../settings/preload-choice"
import { registerScope, useSelectedScope } from "../selected-scope"
import { viewStateOf } from "../view-markers"
import {
  hasSlice,
  resolveRegister,
  usualOrder,
  type RegisterSearch,
} from "./register-address"
import { useOpenRecord, type RegisterRecordPlace } from "./open-record"
import { registerColumns } from "./register-columns"
import { RegisterStatus, RegisterTable } from "./register-table"
import { SliceSwitch } from "./slice-switch"

export interface RegisterHostProps {
  /** Logical name of the register `"<kind>.<name>"`. */
  register: string
  /** The host is the page: it names the browser tab too (`PageTitle`). */
  page?: boolean
  /**
   * The day the project has now, `YYYY-MM-DD`: what «today» of the records in
   * force stands for. A route reads it once, so the server and the first frame
   * of the browser agree.
   */
  today: string
  /**
   * The filter, the sort and the date of the page address. Without `onSearch`
   * the host keeps them itself; the rest is as in `ListHost`.
   */
  search?: RegisterSearch
  /** `replace` — in the place of the current history entry. */
  onSearch?(
    change: (latest: RegisterSearch) => RegisterSearch,
    options: { replace: boolean }
  ): Promise<RegisterSearch> | void
  /**
   * The record open in its form and how to open and to close it. `registerRoute`
   * gives it from the state of the history entry, so «Back» closes the form.
   * Without it the host keeps the open record itself.
   */
  record?: RegisterRecordPlace
}

/** The register by its logical name; a `TypeError` outside the client catalog. */
function registerOf(catalog: CatalogIndex, name: string): CatalogEntryRegister {
  const register = catalog.registerByRef.get(name)
  if (register === undefined)
    throw new TypeError(
      `RegisterHost: the client catalog has no register "${name}". ` +
        "A screen shows a register whose records or movements the client reads: an accumulation register, or an information register that no document writes. " +
        'Pass its logical name, for example "AccumulationRegister.Stock", or declare the register and regenerate the client catalog. ' +
        "(ui.register-unknown)"
    )
  return register
}

/**
 * Reads the columns the person chose for the register, for a route loader; it
 * never rejects, as {@link preloadListColumns}.
 */
export const preloadRegisterColumns = (
  runtime: DataRuntime,
  register: CatalogEntryRegister,
  catalog: CatalogIndex
): Promise<void> => preloadChoice(runtime, catalog, "listVariant", register.id)

/**
 * The standard screen of a register, on the parts of the standard list: the
 * movements of an accumulation register, or the records of an information
 * register, all of them or those in force on a date. The newest stand first; a
 * filter, a sort and the columns work as in `ListHost`. A press or `Enter` on a
 * movement opens the document that wrote it.
 * Needs `CatalogProvider`, `NavigationProvider`, `DataRuntimeProvider` and the
 * stylesheet `simetra/ui/styles.css`.
 */
export function RegisterHost(props: RegisterHostProps): ReactElement {
  const register = registerOf(useCatalogIndex(), props.register)
  const record = useOpenRecord(props.register, props.record)
  // Рядки читаються вже зараз, поруч із вибором: запит від нього не залежить.
  return createElement(ChosenDocument<"listVariant">, {
    kind: "listVariant",
    target: register.id,
    anew: false,
    children: (choice) =>
      createElement(RegisterScreen, {
        // Інший регістр — інший екран: ні відбору, ні вибору старого.
        key: register.id,
        ...props,
        record,
        entry: register,
        choice,
      }),
  }) as ReactElement
}

function RegisterScreen(
  props: RegisterHostProps & {
    record: RegisterRecordPlace
    entry: CatalogEntryRegister
    choice: ChosenDocumentChoice<"listVariant">
  }
): ReactElement {
  const { register: object, entry, choice, today, onSearch } = props
  const catalog = useCatalogIndex()
  const { message, title } = useTexts()
  const timezone = useTimeZone()
  const selectedScope = useSelectedScope()
  const titleId = useId()
  const reasonId = useId()
  const name = title(`catalog.${object}`, entry.title, entry.name)
  const titleOf = ({ name, attribute }: FieldColumn) =>
    title(`catalog.${object}.${name}`, attribute.title, name)

  const offered = useMemo(() => {
    const columns = registerColumns(entry, message)
    return { available: columns, usual: columns }
  }, [entry, message])
  const known = offered.available
  const chosen = useListChoice(offered, choice)

  const read = (search: RegisterSearch) =>
    resolveRegister(entry, catalog, known, {
      ...{ search, timezone, today, selectedScope },
    })
  const [ownAt, setOwnAt] = useState<unknown>()
  const usual = useMemo(() => usualOrder(entry), [entry])
  const { search: listed, ...change } = useListAddress({
    search: props.search,
    // Дати спільна адреса списку не знає: вона лишається, яка була.
    onSearch:
      onSearch &&
      ((next, how) =>
        onSearch(
          (latest) => ({
            ...next(latest),
            // Хибна дата відпадає разом із рештою, інакше її не прибрати.
            ...(read(latest).date === undefined ? {} : { at: latest.at }),
          }),
          how
        )),
    initial: (): ListSearch => ({}),
    read: (latest) => read(latest).address,
    usual,
    onChange: () => {},
  })
  const at = onSearch === undefined ? ownAt : props.search?.at
  const { query, address, order, date } = useMemo(
    () => read({ ...listed, at }),
    [entry, catalog, known, listed, at, timezone, today, selectedScope]
  )
  const onSlice = (next: string | undefined) => {
    if (onSearch === undefined) return setOwnAt(next)
    void onSearch(
      (latest) => {
        const { sort, filter } = latest
        return {
          ...(sort === undefined ? {} : { sort }),
          ...(filter === undefined ? {} : { filter }),
          ...(next === undefined ? {} : { at: next }),
        }
      },
      { replace: false }
    )
  }

  const include = useMemo(() => refInclude(known, catalog), [known, catalog])
  const view = useResult({ query, include })
  // Проведення документа вигляду регістра не зачіпає, а сигналів застосунок
  // може не мати: утриманий вигляд віддав би рядки попереднього відвідання.
  const contentKey = JSON.stringify([object, query], (_, value: unknown) =>
    typeof value === "bigint" ? String(value) : value
  )
  useEffect(() => {
    if (view.status !== "loading") view.refresh()
  }, [contentKey])

  const scope = registerScope(entry, catalog, selectedScope)
  const grid = useRef<HTMLDivElement | null>(null)
  const onFocus = useTableFocus(grid)
  const isFiltered = address.filter.size > 0
  return createElement(
    "div",
    {
      "data-region": "register",
      "data-object": object,
      "data-view-state": viewStateOf(view.status),
      className: "simetra-list simetra-list--page",
      onFocus,
    },
    createElement(
      "div",
      { className: "simetra-list__top" },
      createElement(
        "h1",
        { id: titleId, className: "simetra-list__title" },
        name
      ),
      props.page ? createElement(PageTitle, null, name) : null,
      createElement(
        "div",
        { "data-region": "panel", className: "simetra-list__panel" },
        createElement(RegisterStatus, { view, hasFilter: true })
      )
    ),
    createElement(ListBar, {
      known,
      available: known,
      shown: chosen.columns ?? [],
      titleOf,
      address,
      order,
      change,
      rowScope: scope ? { kind: scope.kind, value: scope.value } : null,
      store: choice.available ? choice.object : undefined,
      edit: chosen.edit,
      reasonId,
      grid,
      search: hasSlice(entry)
        ? createElement(SliceSwitch, { date, onChange: onSlice })
        : undefined,
    }),
    choice.available
      ? createElement(ChoiceNotice, {
          store: choice.object,
          problem: chosen.problem,
          id: reasonId,
        })
      : null,
    createElement(RegisterTable, {
      register: entry,
      view,
      columns: chosen.columns,
      grid,
      labelledBy: titleId,
      titleOf,
      order,
      onSort: change.onSort,
      size: "page",
      contentKey,
      empty: createElement(NothingFound, {
        title: message(
          date === undefined ? "register.empty" : "register.emptyOnDate"
        ),
        text: undefined,
        isFiltered,
        onClearSearch: () => {},
        onResetFilter: () => change.onFilter(() => new Map()),
      }),
    })
  )
}
