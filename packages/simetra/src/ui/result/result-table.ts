import {
  createElement,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactElement,
} from "react"
import { numberText } from "simetra/ui/model"
import { useTextOptions, useTexts } from "../messages"
import { areaHeight } from "../list/geometry"
import { VirtualList } from "../list/virtual-list"
import { Button } from "../primitives/button"
import { EmptyState } from "../primitives/empty-state"
import { NoticeBand } from "../primitives/notice"
import { Skeleton } from "../primitives/skeleton"
import { useReturnFocus } from "../return-focus"
import { CellContent } from "./result-cell"
import type {
  ResultColumn,
  ResultPaging,
  ResultTableProps,
  ResultTableRow,
  ResultTableState,
} from "./types"

/*
 * Таблиця пласких рядків для регістра й рухів. Сама нічого не читає, не
 * сортує й не сумує. Рядків не запам'ятовує ніде: хост, що втратив право,
 * прибирає їх тим самим рендером, тож пам'ять за ключем показала б приховане.
 */

/**
 * Повторений ключ — помилка хоста, але дорога: React лишив би на екрані рядок,
 * який хост уже прибрав, разом із його значеннями.
 */
function refuseRepeatedKeys(rows: readonly ResultTableRow[]): void {
  const seen = new Set<string>()
  rows.forEach(({ key }, i) => {
    if (seen.has(key))
      throw new Error(
        `Row ${i} of a result table repeats the key of an earlier row. Every row has its own key: a repeated one would leave withdrawn values on the screen. Build \`key\` from the key of the record. [result-table.repeated-key]`
      )
    seen.add(key)
  })
}

/**
 * Кнопку, прикриту шапкою лише частково, браузер на
 * `Tab` вважає видимою й не докручує. Лише для клавіатури: зсув під указівником
 * забрав би натиск.
 */
function showFocused({ target }: FocusEvent) {
  if (target instanceof HTMLButtonElement && target.matches(":focus-visible"))
    target.scrollIntoView({ block: "nearest", inline: "nearest" })
}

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
  columns: readonly ResultColumn[]
  narrow: Narrow
}) {
  return createElement(
    "div",
    { role: "row", "aria-rowindex": 1, className: "simetra-result__head" },
    props.columns.map(({ id, title, align }) =>
      createElement(
        "span",
        {
          key: id,
          role: "columnheader",
          className: "simetra-result__cell",
          "data-align": align,
          "data-narrow": narrowPlace(props.narrow, id),
        },
        createElement(
          "span",
          { className: "simetra-result__title", title },
          title
        )
      )
    )
  )
}

function ResultRow(props: {
  row: ResultTableRow
  index: number
  columns: readonly ResultColumn[]
  narrow: Narrow
}) {
  const { row, columns } = props
  return createElement(
    "div",
    {
      role: "row",
      "aria-rowindex": props.index + 2,
      className: "simetra-result__row",
    },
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
        cell === undefined ? null : createElement(CellContent, { cell })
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
      : state.type === "failed"
        ? state.message
        : null
  return createElement(
    "div",
    { className: "simetra-result__state", "data-state": state.type },
    createElement(
      NoticeBand,
      {
        tone: state.type === "failed" ? "danger" : undefined,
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

function Pages({ paging, count }: { paging: ResultPaging; count: number }) {
  const { message } = useTexts()
  const options = useTextOptions()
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
      paging.atLimit
        ? message("result.atLimit", {
            count: numberText({ type: "Integer" }, count, options),
          })
        : null
    )
  )
}

/**
 * A table of ready cells: a page of a register as flat rows. It reads, sorts and
 * sums nothing, and shows only the rows it is given now. The header stays in
 * place while the rest scrolls. The result of a report is shown by
 * `ReportSheet`. Needs `simetra/ui/styles.css`, and a `NavigationProvider` when
 * a cell opens a record.
 */
export function ResultTable(props: ResultTableProps): ReactElement {
  const { columns, rows, state, paging, narrow } = props
  const { message } = useTexts()
  useMemo(() => refuseRepeatedKeys(rows), [rows])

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

  const header = createElement(HeaderRow, { columns, narrow })
  const body =
    rows.length > 0
      ? createElement(VirtualList<ResultTableRow>, {
          rows,
          height: props.height,
          maxHeight: areaHeight(rows.length),
          header,
          contentWidth: `calc(${columns.length} * var(--spacing-result-cell))`,
          focusable: true,
          chain: page.chain,
          target: "start",
          renderRow: (row, index) =>
            createElement(ResultRow, { row, index, columns, narrow }),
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
        role: "grid",
        "aria-label": props.label,
        "data-narrow": narrow === undefined ? undefined : "",
        "aria-busy": state.type === "reading" || undefined,
        // У DOM лише вікно рядків, тож число каже сітка.
        "aria-rowcount": rows.length === 0 ? undefined : rows.length + 1,
        // Остання ціль фокусу, коли рядків не лишилось.
        tabIndex: -1,
        className: "simetra-result__grid",
        onFocus: showFocused,
      },
      body
    ),
    paging === undefined
      ? null
      : createElement(Pages, { paging, count: rows.length })
  )
}
