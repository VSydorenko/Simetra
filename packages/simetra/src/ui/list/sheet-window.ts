import { useVirtualizer } from "@tanstack/react-virtual"
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react"
import { slotHeight } from "./row-height"

/** Висота рядка аркуша до першого заміру, px: `--spacing-sheet-row` теми. */
export const SHEET_ROW_HEIGHT = 27
const OVERSCAN = 12
/** Область до першого заміру: сервер звіту не малює, тож число лише для jsdom. */
const INITIAL = { width: 1000, height: 720 }

export interface SheetWindow {
  readonly head: RefObject<HTMLTableSectionElement | null>
  readonly body: RefObject<HTMLTableSectionElement | null>
  /** The places of the rows to draw, one after another. */
  readonly items: readonly number[]
  /** The room of the rows before and after them, px. */
  readonly before: number
  readonly after: number
  /** Brings a row into view under the sticky header; it is drawn at once. */
  scrollTo(index: number): void
}

/** Скільки згори області закривають липкі шапка таблиці й смуга над нею, px. */
function coverOf(area: HTMLElement, head: HTMLElement | null): number {
  const band = area.querySelector("[data-band]")?.getBoundingClientRect()
  return Math.max(
    head?.offsetHeight ?? 0,
    band === undefined
      ? 0
      : Math.ceil(band.bottom - area.getBoundingClientRect().top)
  )
}

/**
 * The rows of one table of a sheet to draw. The tables stand one under another
 * in one scroll area, so each has a window of its own that starts where the
 * tables before it end.
 */
export function useSheetWindow(
  area: HTMLElement | null,
  rows: readonly { readonly key: string }[]
): SheetWindow {
  const head = useRef<HTMLTableSectionElement | null>(null)
  const body = useRef<HTMLTableSectionElement | null>(null)
  const [height, setHeight] = useState(SHEET_ROW_HEIGHT)
  // Скільки в прокрутці стоїть над рядками: шапка й таблиці вище.
  const [margin, setMargin] = useState(0)
  // Нова висота — нова функція ключа: `estimateSize` не входить у залежності
  // розкладки віртуалізатора, а `getItemKey` входить.
  const keyAt = useCallback((i: number) => rows[i]!.key, [rows, height])
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => area,
    estimateSize: () => height,
    getItemKey: keyAt,
    overscan: OVERSCAN,
    scrollMargin: margin,
    initialRect: INITIAL,
    // Рендер після прокрутки синхронний: асинхронний дав би порожню смугу.
    useFlushSync: true,
  })
  // На кожен кадр: таблиця вище могла згорнутись.
  useLayoutEffect(() => {
    const node = area
    const from = body.current
    if (node === null || from === null) return
    setMargin(
      Math.round(
        from.getBoundingClientRect().top -
          node.getBoundingClientRect().top +
          node.scrollTop
      )
    )
    // Скільки місця закривають липкі шапка й назви: клітинка з фокусом під них
    // не стає. Стилем, бо докручує її браузер.
    const top = head.current
    const table = from.parentElement
    if (top !== null && table !== null) {
      const name = top.querySelector<HTMLElement>("[data-pinned]")
      table.style.setProperty("--sheet-head", `${coverOf(node, top)}px`)
      table.style.setProperty("--sheet-pinned", `${name?.offsetWidth ?? 0}px`)
    }
    const row = from.querySelector("[data-row-key]")
    const real = row === null ? undefined : slotHeight(row)
    if (real !== undefined) setHeight(real)
  })
  const items = virtualizer.getVirtualItems().map(({ index }) => index)
  const first = items[0] ?? 0
  return {
    head,
    body,
    items,
    before: first * height,
    after: Math.max(0, rows.length - first - items.length) * height,
    scrollTo(index) {
      const node = area
      if (node === null) return
      const top = margin + index * height
      const cover = coverOf(node, head.current)
      if (top - cover < node.scrollTop) node.scrollTop = top - cover
      else if (top + height > node.scrollTop + node.clientHeight)
        node.scrollTop = top + height - node.clientHeight
      // Своя подія прокрутки прийде лише наступним кадром.
      node.dispatchEvent(new Event("scroll"))
    },
  }
}
