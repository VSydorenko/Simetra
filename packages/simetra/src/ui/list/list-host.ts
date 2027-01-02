import { Folder } from "lucide-react"
import {
  createElement,
  Fragment,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react"
import { useRows, type RowView, type UseRowsResult } from "simetra/data/react"
import { isUnknownValue, type DataRuntime } from "simetra/data"
import {
  isFormField,
  standardAttribute,
  type CatalogEntry,
  type CatalogIndex,
  type Filter,
  type OrderBy,
} from "simetra/model"
import { useBlockedInput } from "../block-input"
import {
  PageTitle,
  useTimeZone,
  useCatalogEntry,
  useCatalogIndex,
} from "../catalog"
import {
  EnumText,
  headerColumns,
  refInclude,
  useLineTargets,
  useRefsRead,
  type FieldColumn,
} from "../fields"
import type { MessageKey } from "simetra/ui/model"
import { folderFlag } from "../folder"
import { useTexts } from "../messages"
import { useNavigation } from "../navigation"
import { Button } from "../primitives/button"
import { stateTone } from "../primitives/notice"
import {
  DELETION_MARK,
  flagsOf,
  MarkText,
  type RecordFlag,
  type RecordMark,
} from "../record-flags"
import { preloadChoice } from "../settings/preload-choice"
import {
  ChosenDocument,
  type ChosenDocumentChoice,
} from "../settings/chosen-document"
import {
  selectedScopeFilter,
  useSelectedScope,
  type SelectedScope,
} from "../selected-scope"
import { ChoiceNotice } from "../table-settings/choice-notice"
import {
  closeTableSettings,
  openTableSettings,
} from "../table-settings/open-settings"
import { SettingsPlace } from "../table-settings/settings-place"
import { viewMarkers } from "../view-markers"
import { CreateButton } from "./create-button"
import {
  readListAddress,
  searchText,
  type ListAddress,
  type ListSearch,
} from "./list-address"
import { TONE_DOT } from "./column-fit"
import { ListBar, ListBars, useListAddress } from "./list-bar"
import { useListChoice } from "./list-choice"
import {
  availableColumns,
  declaredOrder,
  readOrder,
  sortableIn,
  usualColumns,
} from "./list-columns"
import { ListTable, NothingFound, useTableFocus } from "./list-table"
import { SearchField } from "./search-field"
import { isTooWide, SelectionPanel } from "./selection-panel"
import { StateCell } from "./state-cell"
import {
  narrowLines,
  rowIndexOf,
  tableRow,
  useCellText,
  type OwnCell,
  type TableRowData,
} from "./table-row"

export interface ListHostProps {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  /** The host is the page: it names the browser tab too (`PageTitle`). An embedded host leaves the tab alone. */
  page?: boolean
  /**
   * The condition of the application: the list shows only the rows that match
   * it, and the user cannot remove it. It narrows what is shown and protects
   * nothing: access is held by the policies of the server. A route that
   * preloads the list gives the same condition to {@link listQuery}.
   */
  where?: Filter
  /** Sort order; by default the declared one (`list.sort`), then by the key. */
  orderBy?: OrderBy
  /**
   * The filter and the sort of the page address, for a list that is the page.
   * Without `onSearch` the list keeps them itself. `onSearch` gets a change of
   * the latest address, which may be ahead of `search` while the rows are read;
   * its promise gives the address once it has settled.
   */
  search?: ListSearch
  /** `replace` — in the place of the current history entry. */
  onSearch?(
    change: (latest: ListSearch) => ListSearch,
    options: { replace: boolean }
  ): Promise<ListSearch> | void
  /**
   * `Ref` attributes whose targets come with the rows; by default the
   * single-target ones among the fields a person fills and the declared
   * columns (`list.columns`). Another shown reference, such as the author, is
   * read apart by the list; with `include` given nothing is read apart, and
   * the cell says that the name could not be read.
   */
  include?: readonly string[]
  /** The key of the row whose record is open beside the list: it is shown as selected. */
  current?: string | undefined
}

/**
 * The list picks a row instead of opening its card; internal. A press or
 * `Enter`, with `Ctrl` or without, gives the key.
 */
export interface ListPick {
  /** The key of the row picked now: it is shown as selected. */
  current: string | null
  onPick(this: void, key: string): void
  /**
   * Why the row cannot be picked, a text for the user; `undefined` — it can.
   * Judged at the press, and again while the text is shown.
   */
  refusal(this: void, row: RowView): string | undefined
}

/** «Create» that does not open the route of a new record; internal. */
export interface ListCreate {
  /** Gets the text that stands in the search now. */
  onCreate(this: void, text: string): void
  /** The scope the record would get, over the selected one. */
  scope?: string | undefined
  /** It makes a folder. */
  folder?: boolean | undefined
}

/** The list stands inside a card, not on a page of its own; internal. */
export interface ListPart {
  /** The title is on the screen; a tab with nothing else says it already. */
  titled: boolean
  /** The key of the record just created here: the list says what became of it. */
  created?: string | undefined
}

/** Порядок списку без сортування людини: маршрут, оголошення, ключ. */
const usualOrder = (
  entry: CatalogEntry,
  catalog: CatalogIndex,
  own: OrderBy | undefined
): OrderBy =>
  own ??
  declaredOrder(entry, catalog.presentationById.get(entry.id)) ?? [
    { attribute: entry.keyName, direction: "asc" },
  ]

/** What {@link listQuery} and the host build the read from. */
export type ListQueryOptions = Pick<
  ListHostProps,
  "where" | "orderBy" | "include"
> & {
  /** The value the application gives to `SelectedScopeProvider`. */
  selectedScope?: SelectedScope
  /** The filter and the sort of the page address; `timezone` — of the catalog. */
  address?: { search: ListSearch; timezone: string }
}

/**
 * Посилання, цілі яких несе запит списку: оголошені колонки, далі поля, які
 * заповнює людина. Від вибору людини набір не залежить: інший `include` — інший
 * вигляд ядра, і завантажувач грів би не те, що показує хост. Оголошені —
 * перші, щоб межа `include` не відрізала показане заради непоказаного.
 */
function includedColumns(
  entry: CatalogEntry,
  catalog: CatalogIndex
): readonly FieldColumn[] {
  const declared = new Set(
    catalog.presentationById.get(entry.id)?.list?.columns
  )
  const isDeclared = ({ attribute: { id } }: FieldColumn) =>
    id !== undefined && declared.has(id)
  const columns = headerColumns(entry)
  return [
    ...columns.filter(isDeclared),
    ...columns.filter((c) => !isDeclared(c) && isFormField(c.attribute)),
  ]
}

/** Запит списку й те, що з адреси діє: хост показує друге, читає перше. */
export function resolveList(
  entry: CatalogEntry,
  catalog: CatalogIndex,
  options: ListQueryOptions
): {
  query: { where?: Filter; orderBy: OrderBy; include?: readonly string[] }
  address: ListAddress
  /**
   * The order as a person knows it: by columns, without the folders before the
   * items.
   */
  order: OrderBy
} {
  const columns = headerColumns(entry)
  const include =
    options.include ?? refInclude(includedColumns(entry, catalog), catalog)
  const fixed = [
    selectedScopeFilter(entry, options.selectedScope ?? {}),
    options.where,
  ].filter((condition) => condition !== undefined)
  const usual = usualOrder(entry, catalog, options.orderBy)
  const address = readListAddress(columns, options.address?.search ?? {}, {
    // Без адреси поясу ніхто не читає.
    timezone: options.address?.timezone ?? "UTC",
    fixed,
    usual,
    sortable: sortableIn(entry, catalog),
    asRead: (one) => readOrder(entry, catalog, one),
    keyName: entry.keyName,
    fields: entry.search,
  })
  const order = address.orderBy ?? usual
  const [first, ...rest] = [...fixed, ...address.conditions]
  return {
    query: {
      ...(first === undefined
        ? {}
        : { where: rest.length === 0 ? first : { and: [first, ...rest] } }),
      orderBy: readOrder(entry, catalog, order),
      ...(include.length === 0 ? {} : { include }),
    },
    address,
    order,
  }
}

/** Чи місце вже визначило значення цього реквізиту в кожному рядку. */
const isNarrowed = (where: Filter | undefined, name: string): boolean =>
  where !== undefined &&
  ("and" in where
    ? where.and.some((one) => isNarrowed(one, name))
    : "attribute" in where && where.attribute === name && where.op === "eq")

/** The one folder the conditions narrow the list to. */
function folderOf(
  entry: CatalogEntry,
  conditions: readonly (Filter | undefined)[]
): string | undefined {
  const parent = standardAttribute(entry, "parent")
  for (const one of conditions) {
    if (one === undefined || !("attribute" in one)) continue
    if (one.attribute !== parent?.name) continue
    const { op, value } = one
    const only =
      op === "in" && Array.isArray(value) && value.length === 1
        ? (value[0] as unknown)
        : value
    if ((op === "eq" || op === "in") && typeof only === "string") return only
  }
  return undefined
}

/**
 * The read of a list: the selected scope, the condition of the application and
 * the filter of the page address together, sort order and `include`. One
 * function for the host and the route loader (P4-D spec §6), so the view a
 * loader preloads is the view the host subscribes to.
 */
export function listQuery(
  entry: CatalogEntry,
  catalog: CatalogIndex,
  options: ListQueryOptions = {}
): { where?: Filter; orderBy: OrderBy; include?: readonly string[] } {
  return resolveList(entry, catalog, options).query
}

/**
 * Reads the columns the person chose for the list, for a route loader: beside
 * the read of {@link listQuery}, so the list opens with them at once. It never
 * rejects: without the choice the list opens all the same.
 */
export const preloadListColumns = (
  runtime: DataRuntime,
  entry: CatalogEntry,
  catalog: CatalogIndex
): Promise<void> => preloadChoice(runtime, catalog, "listVariant", entry.id)

/** What {@link edgeLoader} reads from `useRows`. */
export type EdgeView = Pick<
  UseRowsResult,
  | "rows"
  | "status"
  | "error"
  | "atStart"
  | "atEnd"
  | "setVisibleRange"
  | "loadBefore"
  | "loadAfter"
>

/**
 * The `setVisibleRange` of a list host: `VirtualList` only shows the edge
 * slots, so the host reads the next page when a not-reached edge is reached by
 * the visible range. Exported for the host tests only.
 */
export function edgeLoader(
  view: () => EdgeView
): (range: { first: number; last: number }) => void {
  return (range) => {
    const v = view()
    v.setVisibleRange(range)
    // Та сама сторінка знову не вклалась би в межу часу: просить її людина.
    if (isTooWide(v)) return
    if (v.atEnd === false && range.last >= v.rows.length - 1) v.loadAfter()
    if (v.atStart === false && range.first <= 0) v.loadBefore()
  }
}

/** Props of one list row; exported for the host tests only. */
export interface ListRowProps {
  row: RowView
  /** Position in the rows of the view, not in the rendered window. */
  index: number
  columns: readonly FieldColumn[]
  /** The column that names the row. */
  lead?: FieldColumn | undefined
  /** The name of the deletion mark, if the object has one. */
  mark?: string | undefined
  /** The name of the flag of a folder, if the object has one. */
  folder?: string | undefined
  /** The state flags of the object. */
  flags?: readonly RecordFlag[]
  catalog: CatalogIndex
  /** How far the targets of the view are read: see `useRefsRead`. */
  refsRead?: ReturnType<typeof useRefsRead>
  /** The target of a column the view does not include: see `useLineTargets`. */
  targetOf?: ReturnType<typeof useLineTargets>
  /** `page` — the gesture asks for the page: `Ctrl` or `Cmd` was held. */
  onOpen(key: string, page: boolean): void
  /** «Remove» of a `removed` row. */
  onRemove(): void
  /** Of a list that picks: whether this is the row picked now. */
  selected?: boolean | undefined
  /** The client is incompatible (`isStale` of the view): the panel says so. */
  outdated?: boolean
}

/** Ознаки стану об'єкта: колонки, які кажуть слово, а не «Так» чи «Ні». */
type StateFlags = Pick<ListRowProps, "mark" | "flags">

const isFlag = ({ mark, flags }: StateFlags, name: string): boolean =>
  name === mark || flags?.some((one) => one.name === name) === true

/** Слово ознаки в записі; `undefined` — її звичайний стан. */
function lookOf(
  { mark, flags }: StateFlags,
  values: TableRowData["values"],
  name: string
): RecordMark | undefined {
  const is = values[name] === true
  if (name === mark) return is ? DELETION_MARK : undefined
  const flag = flags?.find((one) => one.name === name)
  return is ? flag : flag?.without
}

/** Клітинка ознаки; `undefined` — колонка каже своє значення. */
function flagCell(
  flags: StateFlags,
  values: TableRowData["values"],
  name: string,
  message: (key: MessageKey) => string
): OwnCell | undefined {
  if (!isFlag(flags, name) || typeof values[name] !== "boolean")
    return undefined
  const look = lookOf(flags, values, name)
  // Звичайний стан місця для ока не займає: «Ні» чує лише диктор.
  return look === undefined
    ? {
        text: "",
        isBlank: true,
        content: createElement(
          "span",
          { className: "simetra-hidden-text" },
          message("value.no")
        ),
      }
    : {
        text: message(look.word),
        isBlank: false,
        content: createElement(MarkText, look),
      }
}

/** Знак групи з відступом (`.simetra-list__folder`). */
const FOLDER_SIGN = 24

/** One row of {@link ListHost}; not part of the public API. */
export function ListRow(props: ListRowProps): ReactElement {
  const { row } = props
  const { message } = useTexts()
  const state = row.state
  // `removed` і `hidden` — той самий слот без жодного значення: `hidden` —
  // сховування правами, тож значення рядка не потрапляють навіть у DOM, а
  // комірка стану не дістає й коду відмови.
  if (row.state === "removed" || row.state === "hidden") {
    const cancelRemoved =
      row.state === "removed" &&
      row.mutation !== undefined &&
      "cancel" in row.mutation
        ? row.mutation.cancel
        : undefined
    const action = (key: MessageKey, run: () => void) =>
      createElement(
        Button,
        {
          onClick: run,
        },
        message(key)
      )
    return createElement(
      "div",
      {
        role: "row",
        "aria-rowindex": rowIndexOf(props.index),
        // Поза порядком Tab, але фокус приймає: сусідній рядок може зникнути, і
        // фокус вертається сюди.
        tabIndex: -1,
        className: "simetra-list__row simetra-list__row--closed",
      },
      row.state === "removed"
        ? createElement(
            "span",
            {
              role: "gridcell",
              "aria-colindex": 1,
              className: "simetra-list__actions",
            },
            action("action.remove", props.onRemove),
            // «Скасувати» на `removed` — дія мутації рядка (`docs/architecture/client-data.md` «Стани рядка й правило стабільності»): без неї
            // невідправлена правка зникла б разом зі слотом.
            cancelRemoved === undefined
              ? null
              : action("action.cancel", cancelRemoved)
          )
        : null,
      // Комірок між ними немає, тож колонку стану диктору каже номер.
      createElement(StateCell, {
        state,
        colIndex: props.columns.length + 1,
        // Рядки сховав несумісний клієнт, а не зміна доступу: причину каже
        // панель, а назва стану тут була б хибною.
        named: !(state === "hidden" && props.outdated === true),
      })
    )
  }
  const flags = props.flags ?? []
  const is = (flag: string | undefined) =>
    flag !== undefined && row.values[flag] === true
  const marked = is(props.mark)
  const cell = ({ name }: FieldColumn) =>
    flagCell(props, row.values, name, message)
  const lines = narrowLines(row.values, props.columns, {
    lead: props.lead,
    hasEnd: true,
    // Слово ознаки праворуч видно краще, ніж у кінці лінії.
    isAside: ({ name }) => isFlag(props, name),
    cell,
  })
  const { visible, toned } = lines
  // Стан, якого не каже жодна з показаних колонок, стоїть праворуч.
  // Позначений запис проведеним не буває, тож «Не проведено» там зайве.
  const marks = [
    ...(props.mark === undefined ? [] : [props.mark]),
    ...flags
      .filter(({ name }) => is(name) || (row.values[name] === false && !marked))
      .map(({ name }) => name),
  ].flatMap((name) => {
    const look = lookOf(props, row.values, name)
    return look === undefined || visible.some((one) => one.name === name)
      ? []
      : [{ name, look }]
  })
  const tonedValue = toned && row.values[toned.name]
  const tonedUnknown =
    toned !== undefined && isUnknownValue(row.values, toned.name)
  const states = [
    ...marks.map(({ name, look }) =>
      createElement(MarkText, { key: name, ...look })
    ),
    ...(toned === undefined ||
    (!tonedUnknown && (tonedValue === null || tonedValue === undefined))
      ? []
      : [
          createElement(
            "span",
            { key: "value" },
            createElement(EnumText, {
              attribute: toned.attribute,
              value: tonedValue,
              unknown: tonedUnknown,
            })
          ),
        ]),
  ]
  const hidden = (key: MessageKey) =>
    createElement(
      "span",
      { className: "simetra-hidden-text" },
      `${message(key)}: `
    )
  return tableRow({
    row,
    index: props.index,
    columns: props.columns,
    lead: props.lead,
    lines,
    catalog: props.catalog,
    refsRead: props.refsRead,
    targetOf: props.targetOf,
    selected: props.selected,
    isStruck: marked,
    signs: createElement(
      Fragment,
      null,
      marked ? hidden("state.deletionMarked") : null,
      is(props.folder)
        ? createElement(
            Fragment,
            null,
            createElement(Folder, {
              size: 16,
              "aria-hidden": true,
              className: "simetra-list__folder",
            }),
            hidden("record.folder")
          )
        : null
    ),
    cell,
    end: createElement(StateCell, {
      state,
      errorCode: row.state === "failed" ? row.mutation.error.code : undefined,
      failed: row.state === "failed" ? row.mutation : undefined,
      stale: row.stale,
      marks:
        states.length === 0
          ? null
          : createElement("span", { className: "simetra-list__marks" }, states),
    }),
    onOpen: props.onOpen,
  })
}

/** The column that names a row: the presentation, else the first one. */
const leadColumn = (
  entry: CatalogEntry,
  columns: readonly FieldColumn[]
): FieldColumn | undefined =>
  columns.find(({ name }) => name === entry.presentation?.attribute) ??
  columns[0]

const NO_ROWS: readonly RowView[] = []
const NO_COLUMNS: readonly FieldColumn[] = []

/**
 * The rows and the order a list shows, by value: another one is another list,
 * and its scroll place is its own. `include` changes neither.
 */
function listKey(object: string, query: ReturnType<typeof listQuery>): string {
  // `bigint` у JSON не входить, а операндом умови буває.
  return JSON.stringify(
    [object, query.where ?? null, query.orderBy],
    (_, v: unknown) => (typeof v === "bigint" ? String(v) : v)
  )
}

const isProblem = (row: RowView) => stateTone(row.state) !== undefined

/**
 * The standard list of an object (P4-D spec §5.1): the title of the object, the
 * selection panel, the eager header columns of the catalog and a state cell
 * that ends each row. A click or `Enter` on a row opens its card; `removed` and
 * `hidden` rows open nothing. In a narrow container a row has two lines of text
 * and the height of the theme for that. A `SelectedScopeProvider` above narrows
 * the list to the selected scope.
 * Needs `CatalogProvider`, `NavigationProvider`, `DataRuntimeProvider` and the
 * stylesheet `simetra/ui/styles.css`, the only owner of the sizes.
 */
export const ListHost: (props: ListHostProps) => ReactElement = HostList

/** {@link ListHost} that picks a row and takes the free height of a window. */
export const PickList: (
  props: Pick<ListScreenProps, "object" | "where" | "text" | "create"> & {
    pick: ListPick
  }
) => ReactElement = HostList

/** {@link ListHost} inside a card: as high as its rows, up to a limit. */
export const PartList: (
  props: Pick<ListScreenProps, "object" | "where" | "create"> &
    Required<Pick<ListHostProps, "search" | "onSearch">> & { part: ListPart }
) => ReactElement = HostList

type ListScreenProps = Omit<ListHostProps, "where"> & {
  where?: Filter | undefined
  pick?: ListPick | undefined
  part?: ListPart | undefined
  /** `null` — no «Create»; by default it opens the route of a new record. */
  create?: ListCreate | null | undefined
  /** The text the search of a list without an address opens with. */
  text?: string | undefined
}

function HostList(props: ListScreenProps): ReactElement {
  const { id } = useCatalogEntry(props.object)
  // Рядки читаються вже зараз, поруч із вибором: запит від нього не залежить.
  return createElement(
    SettingsPlace,
    null,
    createElement(ChosenDocument<"listVariant">, {
      kind: "listVariant",
      target: id,
      anew: false,
      children: (choice) => createElement(ListScreen, { ...props, choice }),
    })
  )
}

function ListScreen(
  props: ListScreenProps & { choice: ChosenDocumentChoice<"listVariant"> }
): ReactElement {
  const { object, choice, pick, part, create } = props
  const entry = useCatalogEntry(object)
  const catalog = useCatalogIndex()
  const navigation = useNavigation()
  const { message, title } = useTexts()
  const objectTitle = title(`catalog.${object}`, entry.title, entry.name)
  const titleId = useId()
  const presentation = catalog.presentationById.get(entry.id)
  const known = useMemo(() => headerColumns(entry), [entry])
  const offered = useMemo(
    () => ({
      available: availableColumns(entry, presentation),
      usual: usualColumns(entry, presentation),
    }),
    [entry, presentation]
  )
  const sortable = useMemo(() => sortableIn(entry, catalog), [entry, catalog])
  const chosen = useListChoice(offered, choice)
  const reasonId = useId()
  // Доки вибір читається, колонок не показуємо: вони перескочили б.
  const columns = chosen.columns ?? NO_COLUMNS
  const selectedScope = useSelectedScope()
  const timezone = useTimeZone()
  const usual = useMemo(
    () => usualOrder(entry, catalog, props.orderBy),
    [entry, catalog, props.orderBy]
  )
  /** Рядок, який натиснули, а вибрати його не можна; `at` — котрий натиск. */
  const [refused, setRefused] = useState<{ key: string; at: number }>()
  const { search, ...change } = useListAddress({
    search: props.search,
    onSearch: props.onSearch,
    initial: () =>
      // Без пошуку в об'єкта текст був би відкинутою частиною адреси.
      props.text === undefined || entry.search === undefined
        ? {}
        : { q: props.text },
    read: (latest) =>
      resolveList(entry, catalog, {
        where: props.where,
        orderBy: props.orderBy,
        selectedScope,
        address: { search: latest, timezone },
      }).address,
    usual,
    onChange: () => setRefused(undefined),
  })
  const { query, address, order } = useMemo(
    () =>
      resolveList(entry, catalog, {
        where: props.where,
        orderBy: props.orderBy,
        include: props.include,
        selectedScope,
        address: { search: search ?? {}, timezone },
      }),
    [
      entry,
      catalog,
      props.where,
      props.orderBy,
      props.include,
      selectedScope,
      search,
      timezone,
    ]
  )
  const view = useRows({ object, ...query })
  // Хост той самий для іншої умови чи `include`: це інше читання.
  const refsRead = useRefsRead(
    view.status,
    listKey(object, query) + String(query.include)
  )

  // Колбек сталий, а вигляд читається з посилання: інакше кожен новий знімок
  // перезапускав би ефект діапазону й дочитування.
  const latest = useRef<UseRowsResult>(view)
  // У фазі коміту: незакомічений кадр не судить прокрутки показаного. Саме
  // `useLayoutEffect`: діапазон `VirtualList` звітує ефектом, а ефект дитини йде
  // раніше за ефект хоста, тож мав би вигляд попереднього кадру.
  useLayoutEffect(() => {
    latest.current = view
  })
  const onRange = useMemo(() => edgeLoader(() => latest.current), [])

  const typedNow = useRef("")
  // Заміна запису: «Назад» не проходить літеру за літерою.
  const onSearchText = (text: string) =>
    change
      .go((latest) => ({ ...latest, text }), { replace: true })
      ?.then(({ q }) => searchText(q))
  // Одна назва колонки для заголовка, мітки, форми й відкинутого з адреси.
  const titleOf = ({ name, attribute }: FieldColumn) =>
    title(`catalog.${object}.${name}`, attribute.title, name)
  const scopeKind = entry.scopeKindName
  const scopeValue =
    scopeKind !== undefined && Object.hasOwn(selectedScope, scopeKind)
      ? selectedScope[scopeKind]
      : undefined
  const rowScope = useMemo(
    () =>
      scopeKind === undefined || scopeValue === undefined
        ? null
        : { kind: scopeKind, value: scopeValue },
    [scopeKind, scopeValue]
  )

  const grid = useRef<HTMLDivElement | null>(null)
  const openCard = useCallback(
    (key: string, page: boolean) => {
      // Вікно запису, яке вже стоїть, змінилось би під налаштуваннями невидимо.
      closeTableSettings(grid)
      if (page) navigation.openCard(object, key, { page })
      else navigation.openCard(object, key)
    },
    [navigation, object]
  )
  // Вибране тепер зникло б разом із документом і без питання.
  const leaving = navigation.useLeaving() && pick !== undefined
  const root = useRef<HTMLDivElement | null>(null)
  useBlockedInput(root, leaving)
  const pickRow = (key: string) => {
    // Рядок міг мати фокус: до наступного кадру клавіша ще дійде.
    if (leaving) return
    // Рядок показаного вигляду: його людина й натиснула.
    const row = latest.current.rows.find((one) => one.key === key)
    if (pick === undefined || row === undefined) return
    if (pick.refusal(row) === undefined) pick.onPick(key)
    else setRefused((last) => ({ key, at: (last?.at ?? 0) + 1 }))
  }
  // Виняток безпеки закриває рядки сам, а не лише покладається на порожній
  // знімок ядра.
  const rows = view.status === "purged" ? NO_ROWS : view.rows
  // Показані посилання, яких запит не несе (автори): нема таких колонок — нема
  // й читання. Застосунок, що дав свій `include`, вирішив про цілі сам.
  const apart = useMemo(() => {
    if (props.include !== undefined) return NO_COLUMNS
    const own = new Set(includedColumns(entry, catalog).map((c) => c.name))
    return columns.filter(({ name }) => !own.has(name))
  }, [props.include, entry, catalog, columns])
  // Схований і видалений рядок значень не має: читати за ним нічого.
  const targetOf = useLineTargets(
    apart,
    rows.flatMap((row) => ("values" in row ? [row] : []))
  )

  const refusedRow = rows.find(({ key }) => key === refused?.key)
  const refusal = refusedRow && pick?.refusal(refusedRow)
  // Відбір чи пошук новий запис ховає: без цих слів людина створила б його вдруге.
  const created =
    part?.created === undefined
      ? null
      : createElement(
          "span",
          { "data-hint": "created" },
          message(
            rows.some(({ key }) => key === part.created)
              ? "list.created"
              : "list.createdNotShown"
          )
        )

  const fit = useRef<(() => void) | null>(null)
  const onFocus = useTableFocus(grid)
  const lead = leadColumn(entry, columns)

  // Вікно, як і сторінка, віддає списку всю свою висоту: прокрутка одна.
  const fillsHeight = props.page === true || pick !== undefined
  const mark = standardAttribute(entry, "deletionMark")?.name
  const flags = flagsOf(entry)
  const folder = folderFlag(entry)?.name
  const stateFlags = { mark, flags }
  const cellText = useCellText({ catalog, refsRead, targetOf })
  const textOf = (row: RowView, column: FieldColumn) =>
    "values" in row
      ? cellText(
          row,
          column,
          flagCell(stateFlags, row.values, column.name, message)
        )
      : ""
  /** Крапка ознаки або знак групи перед назвою рядка. */
  const signsOf = (column: FieldColumn) => {
    if (isFlag(stateFlags, column.name)) return TONE_DOT
    const { bearer } = narrowLines({}, columns, {
      ...{ lead, hasEnd: true },
      isAside: ({ name }) => isFlag(stateFlags, name),
    })
    return column === bearer &&
      folder !== undefined &&
      rows.some((row) => "values" in row && row.values[folder] === true)
      ? FOLDER_SIGN
      : 0
  }

  return createElement(
    "div",
    {
      ref: root,
      "data-region": "list",
      "data-object": object,
      className: fillsHeight
        ? "simetra-list simetra-list--page"
        : part !== undefined
          ? "simetra-list simetra-list--part"
          : "simetra-list",
      onFocus,
      ...viewMarkers(view.status, rows),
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
          objectTitle
        ),
        props.page ? createElement(PageTitle, null, objectTitle) : null,
        createElement(SelectionPanel, {
          view,
          problemRows: rows.filter(isProblem).length,
          isSearched: address.text !== undefined,
          onNarrow: () => openTableSettings(grid, { section: "filter" }),
          // Новий ключ — новий вузол живого регіону: диктор каже причину й
          // удруге, коли натиснуто інший рядок із тією самою.
          note:
            refusal === undefined
              ? created
              : createElement(
                  "span",
                  { key: refused?.at, "data-hint": "not-pickable" },
                  refusal
                ),
        }),
        create === null
          ? null
          : createElement(CreateButton, {
              object,
              entry,
              scope: create?.scope,
              folder: create?.folder,
              parent: folderOf(entry, [props.where, ...address.conditions]),
              onCreate:
                create && (() => create.onCreate(typedNow.current.trim())),
            })
      ),
      createElement(ListBar, {
        known,
        available: offered.available,
        shown: columns,
        sortable,
        titleOf,
        address,
        order,
        change,
        rowScope,
        store: choice.available ? choice.object : undefined,
        edit: chosen.edit,
        look: chosen.look,
        problem: chosen.problem,
        fields: chosen.fields,
        // Поле, яке вже звузило місце списку, лише суперечило б йому.
        isFixed: ({ name }) => isNarrowed(props.where, name),
        name: objectTitle,
        reasonId,
        onFitColumns: () => fit.current?.(),
        grid,
        search:
          entry.search === undefined
            ? undefined
            : createElement(SearchField, {
                text: searchText(search?.q),
                hint: entry.search.fields
                  .flatMap((name) => {
                    const column = known.find((one) => one.name === name)
                    return column === undefined ? [] : [titleOf(column)]
                  })
                  .join(", "),
                onSearch: onSearchText,
                typedNow,
              }),
      })
    ),
    choice.available
      ? createElement(ChoiceNotice, {
          store: choice.object,
          problem: chosen.problem,
          id: reasonId,
        })
      : null,
    createElement(ListTable<RowView>, {
      grid,
      labelledBy: titleId,
      columns: chosen.columns,
      lead,
      hasEnd: true,
      titleOf,
      widths: chosen.widths,
      setWidths: chosen.setWidths,
      look: chosen.look,
      textOf,
      signsOf,
      fit,
      order,
      sortable,
      onSort: change.onSort,
      status: view.status,
      contentKey: listKey(object, query),
      empty: createElement(NothingFound, {
        title: message("state.emptyList"),
        text: address.text,
        isFiltered: address.filter.size > 0,
        onClearSearch: () => void onSearchText(""),
        onResetFilter: () => change.onFilter(() => new Map()),
      }),
      size: fillsHeight ? "page" : part === undefined ? "fixed" : "content",
      rows,
      atStart: view.atStart,
      atEnd: view.atEnd,
      chain: view.chain,
      target: view.target,
      setVisibleRange: onRange,
      rowState: (row) => row.state,
      renderRow: (row, index) =>
        createElement(ListRow, {
          row,
          index,
          columns,
          lead,
          mark,
          folder,
          flags,
          catalog,
          refsRead,
          targetOf,
          onOpen: pick === undefined ? openCard : pickRow,
          selected:
            pick === undefined
              ? row.key === props.current || undefined
              : row.key === pick.current,
          onRemove: view.refresh,
          outdated: view.isStale,
        }),
    })
  )
}
