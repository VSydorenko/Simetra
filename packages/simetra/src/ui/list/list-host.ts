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
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type UIEvent,
} from "react"
import { useRows, type RowView, type UseRowsResult } from "simetra/data/react"
import { isUnknownValue, type DataRuntime } from "simetra/data"
import {
  fieldOrderable,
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
  HostFieldView,
  headerColumns,
  includedTarget,
  isNumeric,
  isObjectRef,
  refInclude,
  useLineTargets,
  useRefsReading,
  type FieldColumn,
} from "../fields"
import { fieldKind, type MessageKey } from "simetra/ui/model"
import { folderFlag, foldersFirst } from "../folder"
import { useTexts } from "../messages"
import { useNavigation } from "../navigation"
import { Button } from "../primitives/button"
import { EmptyState } from "../primitives/empty-state"
import { stateTone } from "../primitives/notice"
import { Skeleton } from "../primitives/skeleton"
import {
  DELETION_MARK,
  flagsOf,
  MarkText,
  type RecordFlag,
  type RecordMark,
} from "../record-flags"
import { useReturnFocus } from "../return-focus"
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
import {
  areaHeight,
  LIST_HEIGHT,
  PAGE_LIST_HEIGHT,
  PART_ROWS_EMPTY,
  PART_ROWS_MAX,
} from "./geometry"
import { viewMarkers } from "../view-markers"
import { CreateButton } from "./create-button"
import {
  readListAddress,
  searchText,
  writeListAddress,
  type ListAddress,
  type ListSearch,
  type ListSelection,
} from "./list-address"
import { columnWidth, rowWidth } from "./column-width"
import { ChoiceNotice, ColumnsButton } from "./columns-button"
import { FilterBar } from "./filter-bar"
import { useListChoice } from "./list-choice"
import { availableColumns, declaredOrder, usualColumns } from "./list-columns"
import { OrderLabel } from "./order-label"
import { SearchField } from "./search-field"
import { SelectionPanel } from "./selection-panel"
import { SortButton, ariaSort, directionOf, nextSort } from "./sort-button"
import { StateCell } from "./state-cell"
import { VirtualList } from "./virtual-list"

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
   * read apart by the list; with `include` given, it shows the key.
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

/** The title with «Create» and the filter: one row when no title is on the screen. */
function Bars(props: {
  untitled: boolean
  children?: ReactNode
}): ReactElement {
  return props.untitled
    ? createElement("div", { className: "simetra-list__bars" }, props.children)
    : createElement(Fragment, null, props.children)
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
  /** The order as a person knows it: without the folders before the items. */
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
    asRead: (one) => foldersFirst(entry, one),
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
      orderBy: foldersFirst(entry, order),
      ...(include.length === 0 ? {} : { include }),
    },
    address,
    order,
  }
}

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
  "rows" | "atStart" | "atEnd" | "setVisibleRange" | "loadBefore" | "loadAfter"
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
  /** The targets of the view are not read yet: see `useRefsReading`. */
  refsReading?: boolean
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

/** One row of {@link ListHost}; not part of the public API. */
export function ListRow(props: ListRowProps): ReactElement {
  const { row } = props
  const { message } = useTexts()
  const state = row.state
  // Перший рядок сітки — заголовок, а нумерація — з одиниці.
  const rowIndex = props.index + 2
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
        "aria-rowindex": rowIndex,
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
  const open = (event: { ctrlKey: boolean; metaKey: boolean }) =>
    props.onOpen(row.key, event.ctrlKey || event.metaKey)
  const flags = props.flags ?? []
  const is = (flag: string | undefined) =>
    flag !== undefined && row.values[flag] === true
  const marked = is(props.mark)
  const folder = is(props.folder)
  // Вузький рядок показує три перші колонки. Перелік із тонами — стан запису,
  // тож стоїть праворуч серед ознак; єдина колонка лишається: рядок без назви
  // нічого не каже. Закреслення несе назва рядка, а коли її серед трьох немає —
  // перша: інакше його не було б видно.
  const toned =
    props.columns.length < 2 ? undefined : props.columns.find(hasTones)
  const isFlag = (name: string) =>
    name === props.mark || flags.some((one) => one.name === name)
  const [first, second, ...others] = props.columns.filter(
    (column) => column !== toned
  )
  // Третьою ознака не стає: її слово праворуч видно краще, ніж у кінці лінії.
  const third = others.find(({ name }) => !isFlag(name))
  const visible = [first, second, third].filter((one) => one !== undefined)
  const bearer = visible.find((column) => column === props.lead) ?? visible[0]
  const lookOf = (name: string): RecordMark | undefined => {
    if (name === props.mark) return is(name) ? DELETION_MARK : undefined
    const flag = flags.find((one) => one.name === name)
    return is(name) ? flag : flag?.without
  }
  // Стан, якого не каже жодна з показаних колонок, стоїть праворуч.
  // Позначений запис проведеним не буває, тож «Не проведено» там зайве.
  const marks = [
    ...(props.mark === undefined ? [] : [props.mark]),
    ...flags
      .filter(({ name }) => is(name) || (row.values[name] === false && !marked))
      .map(({ name }) => name),
  ].flatMap((name) => {
    const look = lookOf(name)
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
  // Звичайний стан місця для ока не займає: «Ні» чує лише диктор.
  const flagText = (name: string) => {
    const look = lookOf(name)
    return look === undefined
      ? createElement(
          "span",
          { className: "simetra-hidden-text" },
          message("value.no")
        )
      : createElement(MarkText, look)
  }
  const isShown = ({ name, attribute }: FieldColumn) =>
    isUnknownValue(row.values, name) ||
    // Про такий тип словами каже й порожнє значення.
    fieldKind(attribute) === "unsupported" ||
    (isFlag(name) && row.values[name] === false
      ? lookOf(name) !== undefined
      : (row.values[name] ?? "") !== "")
  return createElement(
    "div",
    {
      role: "row",
      "aria-rowindex": rowIndex,
      "aria-selected": props.selected,
      tabIndex: 0,
      className: "simetra-list__row",
      "data-marked": marked ? "" : undefined,
      onClick: open,
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key === "Enter") open(event)
      },
    },
    ...props.columns.map((column) => {
      const ref = column.attribute.ref
      // Колонка поза `include` цілі в рядку не має: її дає окреме читання
      // списку, а без нього — ключ.
      const known = row.refs?.[column.name]
      const target =
        known === undefined
          ? props.targetOf?.(column, row.values)
          : includedTarget(known, props.refsReading === true)
      const entry =
        ref !== undefined && isObjectRef(column.attribute)
          ? props.catalog.byId.get(ref.object)
          : undefined
      return createElement(
        "span",
        {
          key: column.name,
          role: "gridcell",
          ...cellProps(column, column === props.lead),
          "data-bearer": column === bearer ? "" : undefined,
          // Лінія вузького рядка; решту колонок він ховає.
          "data-line": visible.includes(column)
            ? column === first
              ? 1
              : 2
            : undefined,
          // Без сусіда крапка між значеннями нічого не ділила б.
          "data-after":
            column === third &&
            second !== undefined &&
            isShown(second) &&
            isShown(third)
              ? ""
              : undefined,
        },
        marked && column === bearer
          ? createElement(
              "span",
              { className: "simetra-hidden-text" },
              `${message("state.deletionMarked")}: `
            )
          : null,
        folder && column === bearer
          ? createElement(
              Fragment,
              null,
              createElement(Folder, {
                size: 16,
                "aria-hidden": true,
                className: "simetra-list__folder",
              }),
              createElement(
                "span",
                { className: "simetra-hidden-text" },
                `${message("record.folder")}: `
              )
            )
          : null,
        isFlag(column.name) && typeof row.values[column.name] === "boolean"
          ? flagText(column.name)
          : createElement(HostFieldView, {
              attribute: column.attribute,
              value: row.values[column.name],
              unknown: isUnknownValue(row.values, column.name),
              target:
                entry === undefined || target === undefined
                  ? undefined
                  : { row: target, entry },
            })
      )
    }),
    createElement(StateCell, {
      state,
      errorCode: row.state === "failed" ? row.mutation.error.code : undefined,
      stale: row.stale,
      marks:
        states.length === 0
          ? null
          : createElement("span", { className: "simetra-list__marks" }, states),
    })
  )
}

/** Ширина й вигляд клітинки: одні для шапки й рядка. */
const cellProps = (column: FieldColumn, lead: boolean) => ({
  className: "simetra-list__cell",
  "data-numeric": isNumeric(column.attribute) ? "" : undefined,
  "data-lead": lead ? "" : undefined,
  style: { flexBasis: columnWidth(column) },
})

/** The enumeration of the column gives a tone to a value of its own. */
const hasTones = ({ attribute }: FieldColumn): boolean =>
  attribute.array !== true &&
  attribute.enumValues?.some(({ tone }) => tone !== undefined) === true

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

/** Чому список порожній і що з цим зробити. */
function NothingFound(props: {
  text: string | undefined
  isFiltered: boolean
  onClearSearch(): void
  onResetFilter(): void
}): ReactElement {
  const { text, isFiltered } = props
  const { message } = useTexts()
  if (text === undefined && !isFiltered)
    return createElement(EmptyState, { title: message("state.emptyList") })
  return createElement(EmptyState, {
    title:
      text === undefined
        ? message("state.emptyFiltered")
        : `${message(isFiltered ? "state.emptySearchFiltered" : "state.emptySearch")}: «${text}»`,
    action: createElement(
      "div",
      { className: "simetra-empty__actions" },
      text === undefined
        ? null
        : createElement(
            Button,
            { onClick: props.onClearSearch },
            message("action.clearSearch")
          ),
      isFiltered
        ? createElement(
            Button,
            { onClick: props.onResetFilter },
            message("action.resetFilter")
          )
        : null
    ),
  })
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
  return createElement(ChosenDocument<"listVariant">, {
    kind: "listVariant",
    target: id,
    anew: false,
    children: (choice) => createElement(ListScreen, { ...props, choice }),
  }) as ReactElement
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
  const chosen = useListChoice(offered, choice)
  const reasonId = useId()
  // Доки вибір читається, колонок не показуємо: вони перескочили б.
  const columns = chosen.columns ?? NO_COLUMNS
  const selectedScope = useSelectedScope()
  const timezone = useTimeZone()
  // Вбудований список адреси не має: відбір живе разом із ним.
  const [ownSearch, setOwnSearch] = useState<ListSearch>(() =>
    // Без пошуку в об'єкта текст був би відкинутою частиною адреси.
    props.text === undefined || entry.search === undefined
      ? {}
      : { q: props.text }
  )
  const search = props.onSearch === undefined ? ownSearch : props.search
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
  const refsReading = useRefsReading(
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

  /** Рядок, який натиснули, а вибрати його не можна; `at` — котрий натиск. */
  const [refused, setRefused] = useState<{ key: string; at: number }>()
  const typedNow = useRef("")

  // Наступний відбір — від останньої адреси, а не від показаної: доки рядки
  // їдуть, екран ще тримає попередню, і друга дія скасувала б першу.
  const go = (
    change: (latest: ListSelection) => ListSelection,
    options: { replace: boolean }
  ) => {
    const update = (latest: ListSearch) =>
      writeListAddress(
        change(
          resolveList(entry, catalog, {
            where: props.where,
            orderBy: props.orderBy,
            selectedScope,
            address: { search: latest, timezone },
          }).address
        )
      )
    setRefused(undefined)
    if (props.onSearch !== undefined) return props.onSearch(update, options)
    setOwnSearch(update)
  }
  // Новий запис історії: «Назад» скасовує відбір. Сортування — заміна: три
  // натиски на заголовок не коштують трьох «Назад».
  const onFilter = (
    change: (filter: ListSelection["filter"]) => ListSelection["filter"]
  ) =>
    go((latest) => ({ ...latest, filter: change(latest.filter) }), {
      replace: false,
    })
  const onSort = (name: string) =>
    go(
      (latest) => ({
        ...latest,
        sort: nextSort(
          name,
          latest.sort,
          usualOrder(entry, catalog, props.orderBy)
        ),
      }),
      { replace: true }
    )
  // Заміна запису: «Назад» не проходить літеру за літерою.
  const onSearchText = (text: string) =>
    go((latest) => ({ ...latest, text }), { replace: true })?.then(({ q }) =>
      searchText(q)
    )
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

  const openCard = useCallback(
    (key: string, page: boolean) =>
      page
        ? navigation.openCard(object, key, { page })
        : navigation.openCard(object, key),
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

  // Елемент із фокусом зник: свій рядок (зникла лише його кнопка), далі
  // наступні, далі попередні, далі сітка. Поза рядками — одразу сітка. Порядок
  // запам'ятовується ключами: перечитування може змонтувати список наново.
  const grid = useRef<HTMLDivElement | null>(null)
  const onFocus = useReturnFocus((focused) => {
    const slots = () => [
      ...(grid.current?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []),
    ]
    const keys = slots().map((slot) => slot.dataset.rowKey)
    const at = keys.indexOf(
      focused.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey
    )
    const near =
      at === -1 ? [] : [...keys.slice(at), ...keys.slice(0, at).reverse()]
    // Інший порядок — інший список, і шапка монтується з ним: фокус лишається
    // на кнопці тієї самої колонки, щоб її можна було натиснути ще раз.
    const column = focused.closest<HTMLElement>("[data-column]")?.dataset.column
    return () => {
      const byKey = new Map(slots().map((slot) => [slot.dataset.rowKey, slot]))
      return [
        [
          ...(grid.current?.querySelectorAll<HTMLElement>("[data-column]") ??
            []),
        ]
          .find((header) => header.dataset.column === column)
          ?.querySelector<HTMLElement>("button"),
        ...near.map((key) =>
          byKey.get(key)?.querySelector<HTMLElement>('[role="row"]')
        ),
        grid.current,
      ]
    }
  })

  // Так само місце вбік: колонка, за якою впорядкували, лишається на екрані.
  const left = useRef(0)
  const scroller = useRef<Element | null>(null)
  useLayoutEffect(() => {
    const now =
      grid.current?.querySelector("[data-scroll], .simetra-list__still") ?? null
    if (now === scroller.current) return
    scroller.current = now
    if (now !== null) now.scrollLeft = left.current
  })

  const ordered = known.find(({ name }) => name === order[0]?.attribute)
  const sortable = columns.filter(({ attribute }) => fieldOrderable(attribute))
  const lead = leadColumn(entry, columns)
  const contentWidth = rowWidth(columns)
  const header = createElement(
    "div",
    { role: "row", "aria-rowindex": 1, className: "simetra-list__head" },
    ...columns.map((column) => {
      const direction = directionOf(order, column.name)
      return createElement(
        "span",
        {
          key: column.name,
          role: "columnheader",
          "data-column": column.name,
          ...cellProps(column, column === lead),
          "aria-sort": ariaSort(direction),
        },
        sortable.includes(column)
          ? createElement(SortButton, {
              title: titleOf(column),
              direction,
              onSort: () => onSort(column.name),
            })
          : titleOf(column)
      )
    }),
    createElement("span", {
      role: "columnheader",
      className: "simetra-list__state",
    })
  )
  /** Шапка над вмістом без рядків: вбік вони їдуть разом, як і рядки. */
  const still = (content: ReactElement) =>
    createElement(
      "div",
      // Разом із шапкою — та сама висота, що в області рядків.
      {
        className: "simetra-list__still",
        // У картці — за вмістом: порожнє поле відсунуло б решту картки.
        style:
          part === undefined
            ? { height: LIST_HEIGHT }
            : { minHeight: areaHeight(PART_ROWS_EMPTY) },
      },
      createElement(
        "div",
        {
          className: "simetra-list__wide",
          style: { minWidth: contentWidth },
        },
        chosen.columns === undefined ? null : header
      ),
      content
    )

  // Вікно, як і сторінка, віддає списку всю свою висоту: прокрутка одна.
  const fillsHeight = props.page === true || pick !== undefined
  const mark = standardAttribute(entry, "deletionMark")?.name
  const flags = flagsOf(entry)

  // Порожньо — лише коли вибірку прочитано й рядків у ній немає. Судить стан
  // хука, а не `data-view-state`: той зводить помилку й виняток безпеки до
  // `ready`.
  const isEmpty =
    (view.status === "ready" || view.status === "refreshing") &&
    rows.length === 0 &&
    view.atStart !== false &&
    view.atEnd !== false
  const body =
    chosen.columns === undefined ||
    (view.status === "loading" && rows.length === 0)
      ? still(
          createElement(
            "div",
            {
              "data-loading": "list",
              className: "simetra-list__loading",
            },
            createElement(Skeleton, {
              lines: part === undefined ? 8 : PART_ROWS_EMPTY,
            })
          )
        )
      : isEmpty
        ? // Сітка має лише рядки, тож і порожній стан — рядок з однією
          // коміркою.
          still(
            createElement(
              "div",
              { role: "row" },
              createElement(
                "div",
                { role: "gridcell" },
                createElement(NothingFound, {
                  text: address.text,
                  isFiltered: address.filter.size > 0,
                  onClearSearch: () => void onSearchText(""),
                  onResetFilter: () => onFilter(() => new Map()),
                })
              )
            )
          )
        : createElement(VirtualList, {
            // `chain` свій у кожного вигляду й збігається в різних: без ключа
            // вигляд, що вже в пам'яті, відкрився б на місці попереднього.
            key: listKey(object, query),
            rows,
            atStart: view.atStart,
            atEnd: view.atEnd,
            chain: view.chain,
            target: view.target,
            setVisibleRange: onRange,
            rowState: (row: RowView) => row.state,
            height: LIST_HEIGHT,
            drawnHeight: fillsHeight ? PAGE_LIST_HEIGHT : undefined,
            maxHeight: part && areaHeight(Math.min(rows.length, PART_ROWS_MAX)),
            header,
            contentWidth,
            renderRow: (row: RowView, index: number) =>
              createElement(ListRow, {
                row,
                index,
                columns,
                lead,
                mark,
                folder: folderFlag(entry)?.name,
                flags,
                catalog,
                refsReading,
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
      Bars,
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
      createElement(FilterBar, {
        columns: offered.available,
        known,
        titleOf,
        filter: address.filter,
        rowScope,
        onFilter,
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
        columnsButton: choice.available
          ? createElement(ColumnsButton, {
              store: choice.object,
              available: offered.available,
              shown: columns,
              titleOf,
              edit: chosen.edit,
              reasonId,
              // Вузький список шапки не має: інших ознак ширини тут не треба.
              isNarrow: () => {
                const head = grid.current?.querySelector(".simetra-list__head")
                return head != null && getComputedStyle(head).display === "none"
              },
            })
          : null,
        order: createElement(OrderLabel, {
          shown: ordered && {
            title: titleOf(ordered),
            direction: directionOf(order, ordered.name)!,
          },
          needed:
            ordered !== undefined &&
            !columns.some(({ name }) => name === ordered.name),
          columns: sortable.map((column) => ({
            name: column.name,
            title: titleOf(column),
            direction: directionOf(order, column.name),
          })),
          onSort,
          onClear:
            address.sort === undefined
              ? undefined
              : () =>
                  go((latest) => ({ ...latest, sort: undefined }), {
                    replace: true,
                  }),
        }),
        dropped: address.dropped,
        onForget: () => go((latest) => latest, { replace: true }),
      })
    ),
    choice.available
      ? createElement(ChoiceNotice, {
          store: choice.object,
          problem: chosen.problem,
          id: reasonId,
        })
      : null,
    createElement(
      "div",
      {
        ref: grid,
        role: "grid",
        // Прокрутка не спливає, тож ловимо її на шляху вниз.
        onScrollCapture: (event: UIEvent) => {
          if (event.target === scroller.current)
            left.current = scroller.current.scrollLeft
        },
        "aria-labelledby": titleId,
        // У DOM лише вікно рядків, тож число каже сітка: `-1`, доки край не
        // досягнуто. Порожній стан увесь у DOM — рахує браузер.
        "aria-rowcount": isEmpty
          ? undefined
          : view.status === "loading" ||
              view.atStart === false ||
              view.atEnd === false
            ? -1
            : rows.length + 1,
        // Остання ціль фокусу, коли рядків не лишилось.
        tabIndex: -1,
        className: "simetra-list__grid",
      },
      body
    )
  )
}
