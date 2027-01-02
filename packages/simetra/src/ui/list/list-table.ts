import {
  createElement,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
  type UIEvent,
} from "react"
import type { OrderBy } from "simetra/model"
import { isNumeric, type FieldColumn } from "../fields"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { EmptyState } from "../primitives/empty-state"
import { Skeleton } from "../primitives/skeleton"
import { useReturnFocus } from "../return-focus"
import { fitColumnWidths, textMeasure } from "./column-fit"
import { ColumnHandle } from "./column-handle"
import { columnVariables, columnWidth, rowWidth } from "./column-width"
import {
  areaHeight,
  LIST_HEIGHT,
  PAGE_LIST_HEIGHT,
  PART_ROWS_EMPTY,
  PART_ROWS_MAX,
} from "./geometry"
import { ownSortable } from "./list-address"
import {
  useScreenWidths,
  type ColumnWidths,
  type ListChoice,
  type SaveTime,
} from "./list-choice"
import {
  LIST_LOOK,
  LIST_EDGE,
  PINNED,
  firstWidth,
  lookAttributes,
  markMoved,
  type TableLook,
} from "./table-look"
import { SortButton, ariaSort, directionOf } from "./sort-button"
import { cellProps } from "./table-row"
import {
  VirtualList,
  type VirtualListProps,
  type VirtualListRow,
} from "./virtual-list"

/** Чому таблиця порожня і що з цим зробити. */
export function NothingFound(props: {
  /** Said when nothing narrows the rows. */
  title: string
  text: string | undefined
  isFiltered: boolean
  onClearSearch(): void
  onResetFilter(): void
}): ReactElement {
  const { text, isFiltered } = props
  const { message } = useTexts()
  if (text === undefined && !isFiltered)
    return createElement(EmptyState, { title: props.title })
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

/**
 * Where the focus goes when its element is gone from the host of a table. The
 * host puts it on its root: a button beside the table gives its focus to the
 * table too.
 */
export function useTableFocus(
  grid: RefObject<HTMLElement | null>
): ReturnType<typeof useReturnFocus> {
  // Елемент із фокусом зник: свій рядок (зникла лише його кнопка), далі
  // наступні, далі попередні, далі сітка. Поза рядками — одразу сітка. Порядок
  // запам'ятовується ключами: перечитування може змонтувати рядки наново.
  return useReturnFocus((focused) => {
    const slots = () => [
      ...(grid.current?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []),
    ]
    const keys = slots().map((slot) => slot.dataset.rowKey)
    const at = keys.indexOf(
      focused.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey
    )
    const near =
      at === -1 ? [] : [...keys.slice(at), ...keys.slice(0, at).reverse()]
    // Інший порядок — інші рядки, і шапка монтується з ними: фокус лишається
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
}

export interface ListTableProps<Row extends VirtualListRow> extends Pick<
  VirtualListProps<Row>,
  | "rows"
  | "atStart"
  | "atEnd"
  | "chain"
  | "target"
  | "setVisibleRange"
  | "rowState"
  | "renderRow"
> {
  /** The element of the table: the host reads it, see {@link useTableFocus}. */
  grid: RefObject<HTMLDivElement | null>
  /** The id of the element that names the table. */
  labelledBy: string
  /** `undefined` — not known yet: the table shows that it is being read. */
  columns: readonly FieldColumn[] | undefined
  /** The column that names a row. */
  lead: FieldColumn | undefined
  /** The rows end with a cell of the host after the columns. */
  hasEnd: boolean
  titleOf(this: void, column: FieldColumn): string
  /**
   * The widths a person set, and what changes them; without both the table keeps
   * them itself as long as it is shown.
   */
  widths?: ColumnWidths | undefined
  setWidths?: ListChoice["setWidths"] | undefined
  /** The look of the table; without it — the usual one of a list. */
  look?: TableLook | undefined
  /** What a cell shows, as text; `""` — nothing, or the row shows no values. */
  textOf(this: void, row: Row, column: FieldColumn): string
  /** What stands before the text in the cells of a column, px. */
  signsOf?: ((this: void, column: FieldColumn) => number) | undefined
  /** Fits every shown column to what the loaded rows say. */
  fit?: Ref<() => void> | undefined
  /** The order as a person knows it. */
  order: OrderBy
  /** Whether the rows may be sorted by a column; by default by its own value. */
  sortable?: ((this: void, column: FieldColumn) => boolean) | undefined
  /** Without it the header only names the columns. */
  onSort?: ((this: void, name: string) => void) | undefined
  /**
   * A narrow row has two lines instead of a header; `false` — the lines would
   * not tell which value is which, so the header stays and the rows scroll
   * sideways.
   */
  hasLines?: boolean
  /** The scroll area is a Tab stop: the rows have nothing to focus. */
  focusable?: boolean
  status: "loading" | "ready" | "refreshing" | "error" | "purged"
  /**
   * The rows and their order by value: another one is another content, and its
   * scroll place is its own. The place sideways and the focus stay.
   */
  contentKey: string
  /** Shown when the read is done and there are no rows. */
  empty: ReactNode
  /** `page` — takes the free height; `content` — as high as its rows, up to a limit. */
  size: "page" | "content" | "fixed"
}

/**
 * The table of a list: the header with the order, the scroll both ways, the
 * loading and the empty state. It knows the columns and the keys of the rows;
 * what a row says is the matter of `renderRow`.
 */
export function ListTable<Row extends VirtualListRow>(
  props: ListTableProps<Row>
): ReactElement {
  const { grid, columns, lead, titleOf, order, rows, status, size } = props
  const { onSort, sortable = ownSortable, look = LIST_LOOK } = props
  const own = useScreenWidths()
  const { widths = own.widths, setWidths = own.setWidths } = props

  // Місце вбік: колонка, за якою впорядкували, лишається на екрані.
  const left = useRef(0)
  const scroller = useRef<Element | null>(null)
  useLayoutEffect(() => {
    const now =
      grid.current?.querySelector("[data-scroll], .simetra-list__still") ?? null
    if (now === scroller.current) return
    scroller.current = now
    if (now === null) return
    now.scrollLeft = left.current
    markMoved(now)
  })

  const fitted = (column: FieldColumn): ColumnWidths | undefined => {
    const at = columns?.indexOf(column) ?? -1
    const head = grid.current?.querySelectorAll("[data-column]")[at]
    if (head === undefined) return undefined
    // Кожна колонка — своїм шрифтом: назва рядка жирніша за решту.
    const cell = grid.current?.querySelector(
      `.simetra-list__row > .simetra-list__cell:nth-child(${at + 1})`
    )
    const title = head.querySelector<HTMLElement>(".simetra-sort__title")
    const button = title?.parentElement
    return fitColumnWidths({
      rows,
      columns: [column],
      textOf: (row) => {
        const text = props.textOf(row, column)
        // Цифри чисел у таблиці однакової ширини, а полотно цього не знає.
        return isNumeric(column.attribute) ? text.replace(/\d/g, "0") : text
      },
      titleOf,
      measureCell: textMeasure(cell ?? head),
      measureTitle: textMeasure(head),
      extraOf: () => ({
        cell: props.signsOf?.(column) ?? 0,
        // Місце стрілки; зайвий піксель — бо обидві ширини округлені.
        title: title && button ? button.offsetWidth - title.offsetWidth + 1 : 0,
      }),
    })
  }
  const fit = (some: readonly FieldColumn[], when: SaveTime) => {
    const next: ColumnWidths = Object.assign({}, ...some.map(fitted))
    // Затиснутий `Enter` підбирає те саме: писати нема чого.
    if (Object.entries(next).some(([id, width]) => widths[id] !== width))
      setWidths(next, when)
  }
  useImperativeHandle(props.fit, () => () => fit(columns ?? [], "after-pause"))

  const contentWidth = rowWidth(columns ?? [], props.hasEnd, lead)
  const header =
    columns === undefined
      ? null
      : createElement(
          "div",
          { role: "row", "aria-rowindex": 1, className: "simetra-list__head" },
          ...columns.map((column) => {
            const direction = directionOf(order, column.name)
            const title = titleOf(column)
            const { id } = column.attribute
            return createElement(
              "span",
              {
                key: column.name,
                role: "columnheader",
                "data-column": column.name,
                ...cellProps(column, column === lead, column === columns[0]),
                "aria-sort": ariaSort(direction),
                // Інакше назва клітинки зібрала б і підпис ручки.
                "aria-label": title,
              },
              onSort !== undefined && sortable(column)
                ? createElement(SortButton, {
                    title,
                    direction,
                    onSort: () => onSort(column.name),
                  })
                : createElement(
                    "span",
                    { className: "simetra-list__column-title" },
                    title
                  ),
              // Ширину тримають за id: без нього її нікуди записати.
              id === undefined
                ? null
                : createElement(ColumnHandle, {
                    title,
                    name: column.name,
                    holder: grid,
                    width: widths[id],
                    onRelease: (width) => setWidths({ [id]: width }, "now"),
                    onStep: (width) =>
                      setWidths({ [id]: width }, "after-pause"),
                    onFit: () => fit([column], "now"),
                  })
            )
          }),
          props.hasEnd
            ? createElement("span", {
                role: "columnheader",
                className: "simetra-list__state",
              })
            : null
        )
  // Разом із шапкою — та сама висота, що в області рядків. За вмістом —
  // нижча: порожнє поле відсунуло б решту картки.
  const stillHeight: CSSProperties =
    size === "content"
      ? { minHeight: areaHeight(PART_ROWS_EMPTY) }
      : { height: LIST_HEIGHT }
  /** Шапка над вмістом без рядків: вбік вони їдуть разом, як і рядки. */
  const still = (content: ReactElement) =>
    createElement(
      "div",
      { className: "simetra-list__still", style: stillHeight },
      createElement(
        "div",
        { className: "simetra-list__wide", style: { minWidth: contentWidth } },
        header
      ),
      content
    )

  // Порожньо — лише коли вибірку прочитано й рядків у ній немає. Судить стан
  // читання, а не `data-view-state`: той зводить помилку й виняток безпеки до
  // `ready`.
  const isEmpty =
    (status === "ready" || status === "refreshing") &&
    rows.length === 0 &&
    props.atStart !== false &&
    props.atEnd !== false
  const body =
    columns === undefined || (status === "loading" && rows.length === 0)
      ? still(
          createElement(
            "div",
            { "data-loading": "list", className: "simetra-list__loading" },
            createElement(Skeleton, {
              lines: size === "content" ? PART_ROWS_EMPTY : 8,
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
              createElement("div", { role: "gridcell" }, props.empty)
            )
          )
        : createElement(VirtualList<Row>, {
            // `chain` свій у кожного вигляду й збігається в різних: без ключа
            // вигляд, що вже в пам'яті, відкрився б на місці попереднього.
            key: props.contentKey,
            rows,
            atStart: props.atStart,
            atEnd: props.atEnd,
            chain: props.chain,
            target: props.target,
            setVisibleRange: props.setVisibleRange,
            rowState: props.rowState,
            height: LIST_HEIGHT,
            drawnHeight: size === "page" ? PAGE_LIST_HEIGHT : undefined,
            maxHeight:
              size === "content"
                ? areaHeight(Math.min(rows.length, PART_ROWS_MAX))
                : undefined,
            header,
            contentWidth,
            focusable: props.focusable,
            renderRow: props.renderRow,
          })
  return createElement(
    "div",
    {
      ref: grid,
      role: "grid",
      // Прокрутка не спливає, тож ловимо її на шляху вниз.
      onScrollCapture: (event: UIEvent) => {
        if (event.target !== scroller.current) return
        left.current = scroller.current.scrollLeft
        markMoved(scroller.current)
      },
      "aria-labelledby": props.labelledBy,
      // У DOM лише вікно рядків, тож число каже сітка: `-1`, доки край не
      // досягнуто. Порожній стан увесь у DOM — рахує браузер.
      "aria-rowcount": isEmpty
        ? undefined
        : status === "loading" ||
            props.atStart === false ||
            props.atEnd === false
          ? -1
          : rows.length + 1,
      // Остання ціль фокусу, коли рядків не лишилось.
      tabIndex: -1,
      className: "simetra-list__grid",
      style: {
        ...columnVariables(columns ?? [], widths, lead),
        // За місцем, а не за ознакою головної: першою людина ставить будь-яку.
        [PINNED]:
          columns?.[0] &&
          firstWidth(
            columnWidth(columns[0], columns[0] === lead),
            LIST_EDGE,
            "always"
          ),
      } as CSSProperties,
      ...lookAttributes(look),
      "data-density":
        look.dense === undefined
          ? undefined
          : look.dense
            ? "compact"
            : "comfortable",
      "data-wide": props.hasLines === false ? "" : undefined,
    },
    body
  )
}
