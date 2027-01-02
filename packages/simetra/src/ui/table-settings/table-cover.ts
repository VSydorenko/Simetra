import { useLayoutEffect, useRef, useState, type RefObject } from "react"
import { PINNED_FROM } from "../list/table-look"

/** How much room the table leaves after its columns, px. */
const COVER = "--spacing-table-cover"

const panelOf = (inside: RefObject<HTMLElement | null>) =>
  inside.current?.closest<HTMLElement>(".simetra-dialog") ?? null

/**
 * Чиї межі питає `@container simetra-table`: відступ на ньому меншає сам
 * контейнер, а вміст прокрутки бере з нього своє порожнє місце.
 */
const coveredBy = (area: HTMLElement | null) => area?.parentElement ?? null

/**
 * Runs `again` whenever the table or the window changes its size: the menu of
 * the application folds beside an open panel too.
 */
export function useTableSize(
  area: () => HTMLElement | null,
  again: () => void
): void {
  const latest = useRef({ area, again })
  useLayoutEffect(() => {
    latest.current = { area, again }
  })
  useLayoutEffect(() => {
    const run = () => latest.current.again()
    window.addEventListener("resize", run)
    const table = coveredBy(latest.current.area())
    const observer =
      table === null || typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(run)
    // Межі разом із відступом: його міняємо ми самі.
    if (table !== null) observer?.observe(table, { box: "border-box" })
    return () => {
      window.removeEventListener("resize", run)
      observer?.disconnect()
    }
  }, [])
}

/** Частина області таблиці, яку видно з-під панелі; `undefined` — жодної. */
function seenPart(area: HTMLElement | null, panel: HTMLElement | null) {
  if (area === null || panel === null) return undefined
  const { left, right } = area.getBoundingClientRect()
  const edge = panel.getBoundingClientRect().left
  return edge <= left ? undefined : { left, right, end: Math.min(right, edge) }
}

/** Скільки області ліворуч закриває закріплена колонка: те саме, що для фокуса. */
const pinnedWidth = (area: HTMLElement): number =>
  Number.parseFloat(
    getComputedStyle(area).getPropertyValue("scroll-padding-left")
  ) || 0

const isMotionless = () =>
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches

/**
 * Lets the last columns come out from under the panel: while it stands, the
 * scroll area of the table has an empty end as wide as what the panel covers. A
 * table the panel covers whole, as on a phone, gets none. Returns what brings a
 * column into the part that is seen.
 */
export function useTableCover(
  area: () => HTMLElement | null,
  /** An element inside the panel. */
  inside: RefObject<HTMLElement | null>,
  /** The columns scroll sideways here. */
  hasColumns: boolean
): (name: string) => void {
  const held = useRef<HTMLElement | null>(null)
  const cover = () => {
    const node = coveredBy(area())
    if (held.current !== node) held.current?.style.removeProperty(COVER)
    held.current = node
    const seen = hasColumns ? seenPart(area(), panelOf(inside)) : undefined
    const width = seen === undefined ? 0 : Math.ceil(seen.right - seen.end)
    if (width > 0) node?.style.setProperty(COVER, `${width}px`)
    else node?.style.removeProperty(COVER)
  }
  // На кожен кадр: таблиця могла змонтувати свою область наново.
  useLayoutEffect(cover)
  useTableSize(area, cover)
  // Прокрутки не чіпаємо: зайве відріже сам браузер.
  useLayoutEffect(
    () => () => void held.current?.style.removeProperty(COVER),
    []
  )
  return (name) => {
    const node = area()
    const seen = hasColumns ? seenPart(node, panelOf(inside)) : undefined
    const cells = [
      ...(node?.querySelectorAll<HTMLElement>("[data-column]") ?? []),
    ]
    const cell = cells.find((one) => one.dataset.column === name)
    if (node === null || seen === undefined || cell === undefined) return
    const { left, right } = cell.getBoundingClientRect()
    // Закріплену видно завжди; решту — лише праворуч від неї.
    const start = seen.left + (cell === cells[0] ? 0 : pinnedWidth(node))
    const by =
      right > seen.end
        ? // Ширша за видиме стає своїм початком.
          Math.min(right - seen.end, left - start)
        : Math.min(left - start, 0)
    if (by === 0) return
    node.scrollTo?.({
      left: node.scrollLeft + by,
      behavior: isMotionless() ? "instant" : "smooth",
    })
  }
}

/**
 * What the pinned column does now: `acts`, `waits` until the window over the
 * table is closed, or `none` — the table itself is too narrow for it.
 */
export type Pinning = "acts" | "waits" | "none"

/** {@link Pinning} of a table under the panel; it acts by the style sheet. */
export function usePinning(
  area: () => HTMLElement | null,
  /** An element inside the panel. */
  inside: RefObject<HTMLElement | null>
): Pinning {
  const [pinning, setPinning] = useState<Pinning>("none")
  const judge = () => {
    const node = area()
    const width = node?.getBoundingClientRect().width ?? 0
    const seen = seenPart(node, panelOf(inside))
    setPinning(
      width < PINNED_FROM
        ? "none"
        : seen === undefined || seen.end - seen.left < PINNED_FROM
          ? "waits"
          : "acts"
    )
  }
  useLayoutEffect(judge)
  useTableSize(area, judge)
  return pinning
}
