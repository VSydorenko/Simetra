import {
  createElement,
  Fragment,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import type { UseResultResult } from "simetra/data/react"
import { isUnknownValue } from "simetra/data"
import type { CatalogEntryRegister } from "simetra/model"
import { momentPeriodText, numberText, type MessageKey } from "simetra/ui/model"
import { useSingularTitles } from "../card/record-heading"
import { useCatalogIndex, useTimeZone } from "../catalog"
import { isObjectRef, type FieldColumn } from "../fields"
import { ListTable, type ListTableProps } from "../list/list-table"
import { tableRow, useCellText, type OwnCell } from "../list/table-row"
import { useTextOptions, useTexts } from "../messages"
import { useNavigation } from "../navigation"
import { HostStatus } from "../primitives/host-status"
import { Mark } from "../primitives/mark"
import { useRecordTitles, type RecordTitle } from "../record-title"
import { closeTableSettings } from "../table-settings/open-settings"
import {
  recorderOf,
  registerLines,
  rowShape,
  standardColumn,
  stepOf,
} from "./register-columns"

type Row = UseResultResult["rows"][number]

const NO_ROWS: readonly Row[] = []

/**
 * Назви документів читаються порціями рядків, а не на кожен зсув прокрутки:
 * новий набір ключів — нове читання.
 */
const TITLES_STEP = 50

/** The rows a person may see now: a view that lost its right holds none. */
export const shownRows = (
  view: Pick<UseResultResult, "status" | "isStale" | "rows">
): readonly Row[] =>
  view.status === "purged" || view.isStale ? NO_ROWS : view.rows

/**
 * The state of the read, and how many rows are shown when no more can be.
 * `hasFilter` — a person can narrow the rows here.
 */
export function RegisterStatus({
  view,
  hasFilter,
  note,
}: {
  view: UseResultResult
  hasFilter: boolean
  /** What the host says of its own beside it. */
  note?: ReactNode
}): ReactElement {
  const { message } = useTexts()
  const options = useTextOptions()
  const count = shownRows(view).length
  return createElement(HostStatus, {
    // Ріст, що не вдався, «Повторити» просить знову, а не перечитує показане.
    view:
      view.error !== undefined && view.hasMore
        ? { ...view, refresh: view.loadMore }
        : view,
    note: createElement(
      Fragment,
      null,
      note,
      view.atLimit && count > 0
        ? createElement(
            "span",
            { "data-hint": "at-limit" },
            message(hasFilter ? "result.atLimit" : "result.atLimitAll", {
              count: numberText({ type: "Integer" }, count, options),
            })
          )
        : null
    ),
  })
}

export interface RegisterTableProps extends Pick<
  ListTableProps<Row>,
  | "grid"
  | "labelledBy"
  | "titleOf"
  | "widths"
  | "setWidths"
  | "look"
  | "fit"
  | "order"
  | "onSort"
  | "size"
  | "contentKey"
> {
  register: CatalogEntryRegister
  view: UseResultResult
  /** `undefined` — the choice of the person is still being read. */
  columns: readonly FieldColumn[] | undefined
  empty: ReactNode
  /** What a press of a record does; `undefined` — it opens nothing. */
  onOpenRecord?:
    ((this: void, row: Row) => (() => void) | undefined) | undefined
  /** The record is the one open beside the table: it is shown as selected. */
  isOpened?: ((this: void, row: Row) => boolean) | undefined
  /** The records to mark as in force; without it the rows have no place for it. */
  isInForce?: ((this: void, row: Row) => boolean) | undefined
}

/**
 * The rows of a register, for its screen and for the tab of a document alike. A
 * row opens the document that wrote it when the table shows that document; a
 * record opens what the host gives.
 */
export function RegisterTable(props: RegisterTableProps): ReactElement {
  const { register, view, columns, isInForce } = props
  const catalog = useCatalogIndex()
  const options = useTextOptions()
  const timezone = useTimeZone()
  const { message } = useTexts()
  const { openCard } = useNavigation()
  const singular = useSingularTitles()
  const rows = shownRows(view)
  const shown = columns ?? []
  const shape = rowShape(register, shown)
  const step = stepOf(register)
  const period = standardColumn(register, "period")?.name
  const recorder = shown.find(
    ({ name }) => name === standardColumn(register, "recorder")?.name
  )

  // Діапазон звітує ефект таблиці, тож вигляд читається з посилання: новий
  // знімок не має перезапускати дочитування.
  const latest = useRef(view)
  useLayoutEffect(() => {
    latest.current = view
  })
  const [seen, setSeen] = useState({ from: 0, to: TITLES_STEP })
  const onRange = useCallback((range: { first: number; last: number }) => {
    const from = Math.floor(range.first / TITLES_STEP) * TITLES_STEP
    const to = (Math.floor(range.last / TITLES_STEP) + 1) * TITLES_STEP
    setSeen((last) =>
      last.from === from && last.to === to ? last : { from, to }
    )
    const now = latest.current
    // Після збою просить людина: `loadMore` минає паузу збою, тож кожен рух
    // прокрутки слав би новий запит.
    if (
      now.hasMore &&
      now.error === undefined &&
      range.last >= now.rows.length - 1
    )
      now.loadMore()
  }, [])

  // Документи різних видів — по одному читанню на вид, і лише видимих рядків.
  const recorders = useMemo(() => {
    const keys = new Map<string, string[]>()
    if (recorder !== undefined)
      for (const { values } of rows.slice(seen.from, seen.to)) {
        const document = recorderOf(values[recorder.name])
        if (document !== undefined)
          keys.set(document.object, [
            ...(keys.get(document.object) ?? []),
            document.id,
          ])
      }
    return [...keys].map(([object, ids]) => ({ object, keys: ids }))
  }, [recorder, rows, seen])
  const readTitle = useRecordTitles(recorders)
  const asked = useMemo(
    () => new Map(recorders.map(({ object, keys }) => [object, new Set(keys)])),
    [recorders]
  )
  // Рядок поза прочитаною порцією (запас віртуалізатора, перший кадр після
  // прокрутки) ще ніхто не питав: «недоступний» було б неправдою.
  const titleOfRecord = (object: string, id: string): RecordTitle =>
    asked.get(object)?.has(id) === true
      ? readTitle(object, id)
      : { state: "reading" }

  const words = (key: MessageKey): OwnCell => ({
    text: message(key),
    isBlank: false,
    content: createElement(
      "span",
      { className: "simetra-list__words" },
      message(key)
    ),
  })
  const documentOf = ({ values }: Row) =>
    recorder && recorderOf(values[recorder.name])
  /** Документ, який рядок відкриває: недоступного відкривати нічого. */
  const opened = (row: Row) => {
    const document = documentOf(row)
    if (document === undefined || !catalog.byRef.has(document.object))
      return undefined
    const { state } = titleOfRecord(document.object, document.id)
    return state === "denied" || state === "unavailable" ? undefined : document
  }
  const cellOf =
    (row: Row) =>
    ({ name, attribute }: FieldColumn): OwnCell | undefined => {
      const { values, refs } = row
      const value = values[name]
      if (isUnknownValue(values, name)) return undefined
      if (name === recorder?.name) {
        const document = documentOf(row)
        const entry = document && catalog.byRef.get(document.object)
        if (document === undefined || entry === undefined)
          return words("value.hiddenRef")
        const title = titleOfRecord(document.object, document.id)
        if (title.state === "denied" || title.state === "unavailable")
          return words("value.hiddenRef")
        const text =
          title.state === "named"
            ? `${singular(entry)} ${title.text}`
            : singular(entry)
        return {
          text,
          isBlank: false,
          // Обрізане дає підказка.
          content: createElement("span", { title: text }, text),
        }
      }
      if (name === period && step !== undefined && typeof value === "string") {
        const text = momentPeriodText(value, step, { ...options, timezone })
        return { text, isBlank: false, content: text }
      }
      // Цілі приходять разом із рядками: `null` — людина їх не бачить, а ключ
      // їй нічого не каже.
      const target = refs[name]
      return isObjectRef(attribute) &&
        typeof value === "string" &&
        (target === null || target?.state === "hidden")
        ? words("value.hiddenRef")
        : undefined
    }

  const cellText = useCellText({ catalog })

  return createElement(ListTable<Row>, {
    grid: props.grid,
    labelledBy: props.labelledBy,
    columns,
    lead: shape.lead,
    hasEnd: isInForce !== undefined,
    hasLines: shape.value !== undefined,
    titleOf: props.titleOf,
    widths: props.widths,
    setWidths: props.setWidths,
    look: props.look,
    textOf: (row, column) => cellText(row, column, cellOf(row)(column)),
    fit: props.fit,
    order: props.order,
    onSort: props.onSort,
    // Несумісний клієнт нічого не прочитав: «порожньо» було б неправдою.
    status: view.isStale ? "error" : view.status,
    contentKey: props.contentKey,
    empty: props.empty,
    size: props.size,
    // Без права на документи рядки нічого не відкривають, а гортати клавішами
    // треба й тоді.
    focusable: !rows
      .slice(seen.from, seen.to)
      .some(
        (row) =>
          opened(row) !== undefined || props.onOpenRecord?.(row) !== undefined
      ),
    rows,
    atEnd: !(view.hasMore && rows.length > 0),
    setVisibleRange: onRange,
    renderRow: (row, index) => {
      const cell = cellOf(row)
      const document = opened(row)
      const openRecord = props.onOpenRecord?.(row)
      const open =
        openRecord ??
        (document &&
          ((_: string, page: boolean) =>
            page
              ? openCard(document.object, document.id, { page })
              : openCard(document.object, document.id)))
      return tableRow({
        row,
        index,
        columns: shown,
        lead: shape.lead,
        lines: registerLines(row.values, shown, shape, cell),
        catalog,
        cell,
        end:
          isInForce &&
          createElement(
            "span",
            {
              role: "gridcell",
              className: "simetra-list__state",
              "data-line": 2,
            },
            isInForce(row)
              ? createElement(
                  Mark,
                  { tone: "success" },
                  message("register.acts")
                )
              : null
          ),
        selected: props.isOpened?.(row) || undefined,
        onOpen:
          open &&
          ((key, page) => {
            // Вікно запису, яке вже стоїть, змінилось би під налаштуваннями невидимо.
            closeTableSettings(props.grid)
            open(key, page)
          }),
      })
    },
  })
}
