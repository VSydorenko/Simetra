import {
  createElement,
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactElement,
  type RefObject,
} from "react"
import { useResult, type UseResultInput } from "simetra/data/react"
import type { DataRuntime } from "simetra/data"
import {
  dayInZone,
  type CatalogEntryRegister,
  type CatalogIndex,
} from "simetra/model"
import { PageTitle, useCatalogIndex, useTimeZone } from "../catalog"
import type { FieldColumn } from "../fields"
import { ListBar, ListBars, useListAddress } from "../list/list-bar"
import type { ListSearch } from "../list/list-address"
import { useListChoice, type ListChoice } from "../list/list-choice"
import type { ScreenField } from "../list/screen-choice"
import { NothingFound, useTableFocus } from "../list/list-table"
import { LIST_LOOK } from "../list/table-look"
import { useTexts } from "../messages"
import {
  ChosenDocument,
  type ChosenDocumentChoice,
} from "../settings/chosen-document"
import { preloadChoice } from "../settings/preload-choice"
import { registerScope, useSelectedScope } from "../selected-scope"
import { ChoiceNotice } from "../table-settings/choice-notice"
import { closeTableSettings } from "../table-settings/open-settings"
import { SettingsPlace } from "../table-settings/settings-place"
import { viewStateOf } from "../view-markers"
import {
  hasSlice,
  resolveRegister,
  usualOrder,
  type RegisterSearch,
} from "./register-address"
import { useInForce } from "./in-force"
import {
  useOpenRecord,
  type RegisterKeyValue,
  type RegisterRecordPlace,
} from "./open-record"
import { useRegisterRecords, type RecordRows } from "./records"
import { registerColumns } from "./register-columns"
import {
  RegisterStatus,
  RegisterTable,
  type RegisterTableProps,
} from "./register-table"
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
        "A screen shows a register of the client catalog; a register written by documents is there when a document that writes it is. " +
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

/** The register stands inside a card, not on a page of its own; internal. */
export interface RegisterPart {
  /** The dimension that names the record of the card, and its value. */
  pinned: {
    readonly attribute: string
    readonly op: "eq"
    readonly value: RegisterKeyValue
  }
  /** The title is on the screen; a tab with nothing else says it already. */
  titled: boolean
  /** The window of a record, which the card draws over itself. */
  window: RefObject<RecordRows | null>
}

/**
 * The standard screen of a register, on the parts of the standard list: the
 * movements of an accumulation register, or the records of an information
 * register, all of them or those in force on a date. The newest stand first; a
 * filter, a sort and the columns work as in `ListHost`. A press or `Enter` on a
 * movement opens the document that wrote it. A record of an independent
 * information register opens in its form, and with the right to write a person
 * adds, changes and deletes records there; the rest is written by documents.
 * Needs `CatalogProvider`, `NavigationProvider`, `DataRuntimeProvider` and the
 * stylesheet `simetra/ui/styles.css`.
 */
export function RegisterHost(props: RegisterHostProps): ReactElement {
  const register = registerOf(useCatalogIndex(), props.register)
  const record = useOpenRecord(props.register, props.record)
  // Рядки читаються вже зараз, поруч із вибором: запит від нього не залежить.
  return createElement(
    SettingsPlace,
    null,
    createElement(ChosenDocument<"listVariant">, {
      kind: "listVariant",
      target: register.id,
      anew: false,
      children: (choice) =>
        createElement(ChosenRegister, {
          // Інший регістр — інший екран: ні відбору, ні вибору старого.
          key: register.id,
          ...props,
          record,
          entry: register,
          choice,
        }),
    })
  )
}

function ChosenRegister({
  choice,
  ...props
}: RegisterHostProps & {
  record: RegisterRecordPlace
  entry: CatalogEntryRegister
  choice: ChosenDocumentChoice<"listVariant">
}): ReactElement {
  const known = useRegisterColumns(props.entry)
  const offered = useMemo(() => ({ available: known, usual: known }), [known])
  const { columns, edit, problem, widths, setWidths, look, fields } =
    useListChoice(offered, choice)
  return createElement(RegisterScreen, {
    ...props,
    ...{ known, columns, widths, setWidths, look, fields },
    choice: choice.available
      ? { store: choice.object, edit, problem }
      : undefined,
  })
}

// Вибору картка не має, тож і полів над таблицею.
const NO_FIELDS: readonly ScreenField[] = []

/**
 * {@link RegisterHost} inside a card: the records of one dimension value, as
 * high as they are, up to a limit. It has no choice of columns: the choice is
 * kept for the register, and one made without the pinned dimension would take
 * that dimension off the page of the register.
 */
export function PartRegister(
  props: Required<Pick<RegisterHostProps, "register" | "search" | "record">> & {
    onSearch(change: (latest: RegisterSearch) => RegisterSearch): void
    part: RegisterPart
  }
): ReactElement {
  const { register, part } = props
  const entry = registerOf(useCatalogIndex(), register)
  const all = useRegisterColumns(entry)
  const { attribute: column } = part.pinned
  // Вимір у кожному рядку той самий.
  const known = useMemo(
    () => all.filter(({ name }) => name !== column),
    [all, column]
  )
  const timezone = useTimeZone()
  // День читається раз: вкладку малює браузер, коли права вже відомі.
  const [today] = useState(() => dayInZone(new Date().toISOString(), timezone))
  return createElement(RegisterScreen, {
    ...props,
    ...{ entry, known, today, columns: known, fields: NO_FIELDS },
    choice: undefined,
  })
}

function useRegisterColumns(
  entry: CatalogEntryRegister
): readonly FieldColumn[] {
  const { message } = useTexts()
  return useMemo(() => registerColumns(entry, message), [entry, message])
}

function RegisterScreen(
  props: RegisterHostProps & {
    record: RegisterRecordPlace
    entry: CatalogEntryRegister
    /** Every column a person may see and filter by here. */
    known: readonly FieldColumn[]
    /** The shown ones; `undefined` — the choice is still being read. */
    columns: readonly FieldColumn[] | undefined
    /** The widths by the choice; without them the table keeps its own. */
    widths?: ListChoice["widths"]
    setWidths?: ListChoice["setWidths"]
    /** The look by the choice; without it the table has the usual one. */
    look?: ListChoice["look"]
    /** The fields over the table; `undefined` — the choice is still being read. */
    fields: readonly ScreenField[] | undefined
    /** What keeps the choice of columns; without it there is nothing to choose. */
    choice:
      (Pick<ListChoice, "edit" | "problem"> & { store: string }) | undefined
    part?: RegisterPart
  }
): ReactElement {
  const { register: object, entry, known, choice, today, part } = props
  const { onSearch } = props
  const catalog = useCatalogIndex()
  const { message, title } = useTexts()
  const timezone = useTimeZone()
  const selectedScope = useSelectedScope()
  const titleId = useId()
  const reasonId = useId()
  const name = title(`catalog.${object}`, entry.title, entry.name)
  const titleOf = ({ name, attribute }: FieldColumn) =>
    title(`catalog.${object}.${name}`, attribute.title, name)

  const pinned = part?.pinned
  const read = (search: RegisterSearch) =>
    resolveRegister(entry, catalog, known, {
      ...{ search, timezone, today, selectedScope, pinned },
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
  const { input, inForce, address, order, date } = useMemo(
    () => read({ ...listed, at }),
    [entry, catalog, known, listed, at, timezone, today, selectedScope, pinned]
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

  const view = useResult(input)
  const contentKey = JSON.stringify(
    [object, input.query],
    (_, value: unknown) => (typeof value === "bigint" ? String(value) : value)
  )

  const scope = registerScope(entry, catalog, selectedScope)
  const root = useRef<HTMLDivElement | null>(null)
  const grid = useRef<HTMLDivElement | null>(null)
  const fit = useRef<(() => void) | null>(null)
  const onTableFocus = useTableFocus(grid)
  const records = useRegisterRecords({
    ...{ name: object, register: entry },
    place: {
      ...props.record,
      onOpen(record) {
        // «Додати» — не рядок: натиск рядка закриває налаштування сама таблиця.
        closeTableSettings(grid)
        props.record.onOpen(record)
      },
    },
    ...{ view, address, date, today, root },
    apart: part?.window,
  })
  const onFocus = (event: FocusEvent) => {
    onTableFocus(event)
    records.onFocus(event)
  }
  const isFiltered = address.filter.size > 0
  const table: RegisterTableProps = {
    register: entry,
    view,
    columns: props.columns,
    widths: props.widths,
    setWidths: props.setWidths,
    look: props.look,
    fit,
    grid,
    labelledBy: titleId,
    titleOf,
    order,
    onSort: change.onSort,
    size: part === undefined ? "page" : "content",
    contentKey,
    ...records.table,
    empty: createElement(NothingFound, {
      title: message(
        date === undefined ? "register.empty" : "register.emptyOnDate"
      ),
      text: undefined,
      isFiltered,
      onClearSearch: () => {},
      onResetFilter: () => change.onFilter(() => new Map()),
    }),
  }
  return createElement(
    "div",
    {
      ref: root,
      "data-region": "register",
      "data-object": object,
      "data-view-state": viewStateOf(view.status),
      className: `simetra-list simetra-list--${part === undefined ? "page" : "part"}`,
      onFocus,
    },
    createElement(
      ListBars,
      { untitled: part?.titled === false },
      createElement(
        "div",
        { className: "simetra-list__top" },
        createElement(
          part === undefined ? "h1" : "h2",
          {
            id: titleId,
            className:
              part?.titled === false
                ? "simetra-hidden-text"
                : "simetra-list__title",
          },
          name
        ),
        props.page ? createElement(PageTitle, null, name) : null,
        createElement(
          "div",
          { "data-region": "panel", className: "simetra-list__panel" },
          createElement(RegisterStatus, {
            ...{ view, hasFilter: true, note: records.note },
          })
        ),
        records.add
      ),
      createElement(ListBar, {
        known,
        available: known,
        shown: props.columns ?? [],
        titleOf,
        address,
        order,
        change,
        rowScope: scope ? { kind: scope.kind, value: scope.value } : null,
        store: choice?.store,
        edit: choice?.edit,
        look: props.look ?? LIST_LOOK,
        problem: choice?.problem,
        fields: props.fields,
        name,
        reasonId,
        onFitColumns: () => fit.current?.(),
        grid,
        // Зміна дати — власний запис історії: відбір вікна його не замінює.
        entry: date,
        search: hasSlice(entry)
          ? createElement(SliceSwitch, { date, onChange: onSlice })
          : undefined,
      })
    ),
    choice === undefined
      ? null
      : createElement(ChoiceNotice, {
          store: choice.store,
          problem: choice.problem,
          id: reasonId,
        }),
    // Лише в картці: на сторінці зріз був би на кожен ключ регістра.
    part === undefined || inForce === undefined
      ? createElement(RegisterTable, table)
      : createElement(MarkedTable, { ...table, inForce }),
    records.window
  )
}

/** {@link RegisterTable} that marks the records in force. */
function MarkedTable({
  inForce,
  ...props
}: RegisterTableProps & { inForce: UseResultInput["query"] }): ReactElement {
  const isInForce = useInForce(
    props.register,
    props.view,
    inForce,
    props.contentKey
  )
  return createElement(RegisterTable, { ...props, isInForce })
}
