import { ChevronDown, ChevronRight } from "lucide-react"
import {
  createElement,
  useCallback,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactElement,
  type ReactNode,
} from "react"
import { useTexts } from "../messages"
import { areaHeight } from "../list/geometry"
import { VirtualList } from "../list/virtual-list"
import { Button } from "../primitives/button"
import { EmptyState } from "../primitives/empty-state"
import { NoticeBand } from "../primitives/notice"
import { Skeleton } from "../primitives/skeleton"
import { useReturnFocus } from "../return-focus"
import { CellContent, clearOfPinned, useCellText } from "./result-cell"
import type {
  ResultColumn,
  ResultPaging,
  ResultTableProps,
  ResultTableRow,
  ResultTableState,
} from "./types"

/*
 * Одна таблиця результату для звіту, регістра й рухів. Сама нічого не читає, не
 * сортує й не сумує. Рядків не запам'ятовує ніде: хост, що втратив право,
 * прибирає їх тим самим рендером, тож пам'ять за ключем показала б приховане.
 */

const levelOf = (row: ResultTableRow) => row.groups.length

/** Рядки поза згорнутими групами. */
function shownRows(
  rows: readonly ResultTableRow[],
  isOpen: (row: ResultTableRow) => boolean
): ResultTableRow[] {
  const shown: ResultTableRow[] = []
  // Рівень згорнутого рядка: усе глибше за нього — його нащадки.
  let closed: number | undefined
  for (const row of rows) {
    if (closed !== undefined && levelOf(row) > closed) continue
    closed = isOpen(row) ? undefined : levelOf(row)
    shown.push(row)
  }
  return shown
}

/**
 * Повторений ключ — помилка хоста, але дорога: React лишив би на екрані рядок,
 * який хост уже прибрав, разом із його значеннями.
 */
function refuseRepeatedKeys(rows: readonly ResultTableRow[]): void {
  const seen = new Set<string>()
  rows.forEach(({ key }, i) => {
    if (seen.has(key))
      throw new Error(
        `Row ${i} of a result table repeats the key of an earlier row. Every row has its own key: a repeated one would leave withdrawn values on the screen. Build \`key\` from the whole chain of groups, or from the key of the record. [result-table.repeated-key]`
      )
    seen.add(key)
  })
}

/** Ключі рядків, за якими стоять глибші: лише їх є сенс згортати. */
function parentKeys(rows: readonly ResultTableRow[]): ReadonlySet<string> {
  const parents = new Set<string>()
  rows.forEach((row, i) => {
    const next = rows[i + 1]
    // Загальний підсумок не згортається: під ним уся таблиця.
    if (levelOf(row) > 0 && next !== undefined && levelOf(next) > levelOf(row))
      parents.add(row.key)
  })
  return parents
}

/**
 * Кнопку, прикриту шапкою чи закріпленою колонкою лише частково, браузер на
 * `Tab` вважає видимою й не докручує. Лише для клавіатури: зсув під указівником
 * забрав би натиск.
 */
function showFocused({ target }: FocusEvent) {
  if (target instanceof HTMLButtonElement && target.matches(":focus-visible"))
    target.scrollIntoView({ block: "nearest", inline: "nearest" })
}

const pinnedAt = (index: number) => ({
  insetInlineStart: `calc(${index} * var(--spacing-result-group))`,
})

type Narrow = ResultTableProps["narrow"]

/** Місце клітинки у вузькому рядку; порожня другу лінію лише роздвоювала б. */
const narrowPlace = (narrow: Narrow, id: string, isEmpty = false) =>
  narrow === undefined
    ? undefined
    : id === narrow.lead
      ? "lead"
      : id === narrow.value
        ? "value"
        : isEmpty
          ? "none"
          : "rest"

function HeaderRow(props: {
  groupColumns: readonly ResultColumn[]
  columns: readonly ResultColumn[]
  narrow: Narrow
}) {
  const cell = (column: ResultColumn, group?: number) =>
    createElement(
      "span",
      {
        key: group === undefined ? column.id : `group:${column.id}`,
        role: "columnheader",
        className: "simetra-result__cell",
        "data-align": column.align,
        "data-group": group === undefined ? undefined : "",
        "data-narrow":
          group === undefined
            ? narrowPlace(props.narrow, column.id)
            : undefined,
        style: group === undefined ? undefined : pinnedAt(group),
      },
      createElement(
        "span",
        { className: "simetra-result__title", title: column.title },
        column.title
      )
    )
  return createElement(
    "div",
    { role: "row", "aria-rowindex": 1, className: "simetra-result__head" },
    props.groupColumns.map((column, i) => cell(column, i)),
    props.columns.map((column) => cell(column))
  )
}

function ResultRow(props: {
  row: ResultTableRow
  index: number
  groupColumns: readonly ResultColumn[]
  columns: readonly ResultColumn[]
  narrow: Narrow
  /** `undefined` — за рядком немає глибших. */
  open: boolean | undefined
  onToggle(): void
}) {
  const { row, groupColumns, columns, open } = props
  const { message } = useTexts()
  const cellText = useCellText()
  const level = levelOf(row)
  const own = level - 1
  const toggle = () =>
    createElement(
      "button",
      {
        type: "button",
        className: "simetra-result__toggle",
        style: clearOfPinned(own),
        "aria-expanded": open,
        // Платформа тексту з місцями не має: назва групи стоїть поруч.
        "aria-label": `${message(open === true ? "result.collapse" : "result.expand")}: ${cellText(row.groups[own]!)}`,
        onClick: props.onToggle,
      },
      createElement(open === true ? ChevronDown : ChevronRight, {
        size: "1em",
        "aria-hidden": true,
      })
    )
  const group = (i: number): ReactNode => {
    if (level === 0) return i === 0 ? message("result.total") : null
    const cell = row.groups[i]
    if (cell === undefined) return null
    return createElement(
      "span",
      { className: "simetra-result__group" },
      i === own && open !== undefined ? toggle() : null,
      createElement(CellContent, { cell, pinned: i, plain: i !== own })
    )
  }
  return createElement(
    "div",
    {
      role: "row",
      "aria-rowindex": props.index + 2,
      ...(groupColumns.length === 0
        ? {}
        : { "aria-level": Math.max(1, level), "aria-expanded": open }),
      className: "simetra-result__row",
      "data-level": groupColumns.length === 0 ? undefined : level,
    },
    groupColumns.map((column, i) =>
      createElement(
        "span",
        {
          key: `group:${column.id}`,
          role: "gridcell",
          className: "simetra-result__cell",
          "data-align": column.align,
          "data-group": "",
          "data-parent": i < own ? "" : undefined,
          style: pinnedAt(i),
        },
        group(i)
      )
    ),
    columns.map((column, i) => {
      const cell = row.cells[i]
      return createElement(
        "span",
        {
          key: column.id,
          role: "gridcell",
          className: "simetra-result__cell",
          "data-align": column.align,
          "data-narrow": narrowPlace(
            props.narrow,
            column.id,
            cell === undefined || cell.type === "empty"
          ),
        },
        cell === undefined
          ? null
          : createElement(CellContent, { cell, pinned: groupColumns.length })
      )
    })
  )
}

/** Стан словами: живий регіон стоїть завжди, інакше диктор зміни не скаже. */
function StateBand(props: { state: ResultTableState; hasRows: boolean }) {
  const { state, hasRows } = props
  const { message } = useTexts()
  const text =
    state.type === "reading"
      ? message(hasRows ? "state.refreshing" : "state.loading")
      : state.type === "previous"
        ? message("result.previous")
        : state.type === "failed"
          ? state.message
          : null
  return createElement(
    "div",
    { className: "simetra-result__state", "data-state": state.type },
    createElement(
      NoticeBand,
      {
        tone:
          state.type === "failed"
            ? "danger"
            : state.type === "previous"
              ? "warning"
              : undefined,
        actions:
          state.type === "failed" && state.retry !== undefined
            ? createElement(
                Button,
                { onClick: () => state.retry?.() },
                message("action.retry")
              )
            : null,
      },
      createElement("span", { role: "status" }, text)
    )
  )
}

function Pages({ paging }: { paging: ResultPaging }) {
  const { message } = useTexts()
  return createElement(
    "div",
    { className: "simetra-result__pages" },
    createElement(
      Button,
      { disabled: !paging.hasPrevious, onClick: () => paging.onPrevious() },
      message("result.back")
    ),
    createElement(
      Button,
      { disabled: !paging.hasNext, onClick: () => paging.onNext() },
      message("result.next")
    ),
    createElement(
      "span",
      { role: "status", className: "simetra-result__limit" },
      paging.atLimit ? message("result.atLimit") : null
    )
  )
}

/**
 * A table of ready cells: a report as a tree of groups, or a page of a register
 * as flat rows. It reads, sorts and sums nothing, and shows only the rows it is
 * given now. The group columns and the header stay in place while the rest
 * scrolls; a group collapses on the client. Needs `simetra/ui/styles.css`, and a
 * `NavigationProvider` when a cell opens a record.
 */
export function ResultTable(props: ResultTableProps): ReactElement {
  const { groupColumns, columns, rows, state, openLevels, paging } = props
  const { narrow } = props
  const { message } = useTexts()
  // Лише те, що змінила людина; решту дає `openLevels`.
  const [changed, setChanged] = useState<ReadonlyMap<string, boolean>>(
    () => new Map()
  )
  const isOpen = useCallback(
    (row: ResultTableRow) =>
      levelOf(row) === 0 ||
      (changed.get(row.key) ??
        (openLevels === undefined || levelOf(row) < openLevels)),
    [changed, openLevels]
  )
  const parents = useMemo(() => {
    refuseRepeatedKeys(rows)
    return parentKeys(rows)
  }, [rows])
  const shown = useMemo(() => shownRows(rows, isOpen), [rows, isOpen])

  // Інша сторінка починається згори: жоден її рядок не з попередньої. Лише
  // ключі: самих рядків таблиця не тримає.
  const keys = useMemo(() => new Set(rows.map((row) => row.key)), [rows])
  const [page, setPage] = useState({ keys, chain: 0 })
  if (page.keys !== keys) {
    const kept = [...keys].some((key) => page.keys.has(key))
    setPage({ keys, chain: kept ? page.chain : page.chain + 1 })
  }

  const region = useRef<HTMLDivElement | null>(null)
  // Кнопка зникла разом із рядком чи правом на нього: фокус лишається на тому
  // самому рядку, на сусідньому або на таблиці.
  const onFocus = useReturnFocus((focused) => {
    const slots = () => [
      ...(region.current?.querySelectorAll<HTMLElement>("[data-row-key]") ??
        []),
    ]
    // Сусіди — з екрана: рядки цього рендеру вже нові, а сторінка ще стара.
    const before = slots()
    const at = before.indexOf(focused.closest<HTMLElement>("[data-row-key]")!)
    const near =
      at < 0 ? [] : [...before.slice(at), ...before.slice(0, at).reverse()]
    const keys = near.map((slot) => slot.dataset.rowKey)
    return () => {
      const now = new Map(slots().map((slot) => [slot.dataset.rowKey, slot]))
      return [
        ...keys.map((key) => now.get(key)?.querySelector("button")),
        region.current?.querySelector<HTMLElement>("[data-scroll]"),
        region.current,
      ]
    }
  })

  const header = createElement(HeaderRow, { groupColumns, columns, narrow })
  const body =
    rows.length > 0
      ? createElement(VirtualList<ResultTableRow>, {
          rows: shown,
          height: props.height,
          maxHeight: areaHeight(shown.length),
          header,
          contentWidth: `calc(${groupColumns.length} * var(--spacing-result-group) + ${columns.length} * var(--spacing-result-cell))`,
          focusable: true,
          chain: page.chain,
          target: "start",
          renderRow: (row, index) =>
            createElement(ResultRow, {
              ...{ row, index, groupColumns, columns, narrow },
              open: parents.has(row.key) ? isOpen(row) : undefined,
              onToggle: () =>
                setChanged((map) => new Map(map).set(row.key, !isOpen(row))),
            }),
        })
      : createElement(
          "div",
          {
            className: "simetra-result__still",
            style: { height: props.height },
          },
          header,
          state.type === "reading"
            ? createElement(
                "div",
                { className: "simetra-result__loading" },
                createElement(Skeleton, { lines: 8 })
              )
            : state.type === "ready"
              ? createElement(
                  "div",
                  { role: "row" },
                  createElement(
                    "div",
                    { role: "gridcell" },
                    createElement(EmptyState, {
                      title: props.emptyText ?? message("result.empty"),
                    })
                  )
                )
              : null
        )
  return createElement(
    "div",
    { className: "simetra-result", "data-region": "result", onFocus },
    createElement(StateBand, { state, hasRows: rows.length > 0 }),
    createElement(
      "div",
      {
        ref: region,
        role: groupColumns.length === 0 ? "grid" : "treegrid",
        "aria-label": props.label,
        "data-groups": groupColumns.length,
        "data-narrow": narrow === undefined ? undefined : "",
        "aria-busy": state.type === "reading" || undefined,
        // У DOM лише вікно рядків, тож число каже сітка.
        "aria-rowcount": rows.length === 0 ? undefined : shown.length + 1,
        // Остання ціль фокусу, коли рядків не лишилось.
        tabIndex: -1,
        className: "simetra-result__grid",
        onFocus: showFocused,
      },
      body
    ),
    paging === undefined ? null : createElement(Pages, { paging })
  )
}
