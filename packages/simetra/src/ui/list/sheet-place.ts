import { useEffect, useLayoutEffect, useRef } from "react"

/** Прокрутка аркуша, px. */
export interface SheetScroll {
  readonly top: number
  readonly left: number
}

/** Спроб, за які рядки дають області висоту. */
const TRIES = 10

/**
 * Brings the scroll of a sheet back once and tells every later one. The rows give
 * the area its height a few frames after it is there, so it tries on every render
 * and on every new height of a table until the place is reached; a person who
 * scrolled in the meantime matters more. `onScroll` renders nothing: it is called
 * on every scroll.
 */
export function useSheetScroll(
  area: HTMLElement | null,
  start: SheetScroll | undefined,
  onScroll: (scroll: SheetScroll) => void
): void {
  const back = useRef(start)
  const tries = useRef(TRIES)
  useLayoutEffect(() => {
    if (area === null) return
    const bring = () => {
      const to = back.current
      if (to === undefined) return
      area.scrollTop = to.top
      area.scrollLeft = to.left
      // Нижчому екрану такого місця може й не бути: далі не тягнемо.
      if (Math.abs(area.scrollTop - to.top) <= 1 || --tries.current <= 0)
        back.current = undefined
    }
    bring()
    if (back.current === undefined || typeof ResizeObserver === "undefined")
      return
    // Рядок, виміряний для пальця, вищий за очікуваний: таблиця росте своїм
    // рендером, і цей ефект про нього не знає.
    const grown = new ResizeObserver(() => {
      bring()
      if (back.current === undefined) grown.disconnect()
    })
    for (const part of area.children) grown.observe(part)
    return () => grown.disconnect()
  })
  const tell = useRef(onScroll)
  useLayoutEffect(() => {
    tell.current = onScroll
  })
  useEffect(() => {
    if (area === null) return
    const own = () => void (back.current = undefined)
    const scrolled = () => {
      if (back.current === undefined)
        tell.current({ top: area.scrollTop, left: area.scrollLeft })
    }
    const by = ["wheel", "pointerdown", "keydown"] as const
    for (const event of by) area.addEventListener(event, own, { passive: true })
    area.addEventListener("scroll", scrolled, { passive: true })
    return () => {
      for (const event of by) area.removeEventListener(event, own)
      area.removeEventListener("scroll", scrolled)
    }
  }, [area])
}
