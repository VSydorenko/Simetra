import { useLayoutEffect, useRef, type RefObject } from "react"

/** How much room the table leaves after its columns, px. */
const COVER = "--spacing-table-cover"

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
  const panelOf = () =>
    inside.current?.closest<HTMLElement>(".simetra-dialog") ?? null
  const cover = () => {
    const node = area()
    if (held.current !== node) held.current?.style.removeProperty(COVER)
    held.current = node
    const seen = hasColumns ? seenPart(node, panelOf()) : undefined
    const width = seen === undefined ? 0 : Math.ceil(seen.right - seen.end)
    if (width > 0) node?.style.setProperty(COVER, `${width}px`)
    else node?.style.removeProperty(COVER)
  }
  const latest = useRef(cover)
  // На кожен кадр: таблиця могла змонтувати свою область наново.
  useLayoutEffect(() => {
    latest.current = cover
    cover()
  })
  useLayoutEffect(() => {
    const again = () => latest.current()
    window.addEventListener("resize", again)
    return () => {
      window.removeEventListener("resize", again)
      // Прокрутки не чіпаємо: зайве відріже сам браузер.
      held.current?.style.removeProperty(COVER)
    }
  }, [])
  return (name) => {
    const node = area()
    const seen = hasColumns ? seenPart(node, panelOf()) : undefined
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
