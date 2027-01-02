import {
  createElement,
  useLayoutEffect,
  useRef,
  type ReactElement,
  type ReactNode,
} from "react"

// Відступ від поля й від країв смуги, px.
const OFFSET = 4
const EDGE = 8

/**
 * Words right under a field of the bar, over the table below: they take no place.
 * For the eye only, the field itself tells them to a screen reader.
 */
/*
 * Стоїть у самій смузі, а не в полі: рядок полів гортається вбік і обрізав би
 * їх. І не в порталі: вікно, відкрите над списком, лягає поверх слів, а відкрите
 * вікно Base UI ще й забирало б собі `Esc`.
 */
export function NoteOver(props: {
  /** The name of the field the words are about. */
  field: string
  children?: ReactNode
}): ReactElement {
  const { field, children } = props
  const note = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const node = note.current!
    const bar = node.parentElement!
    const place = () => {
      const over = [
        ...bar.querySelectorAll<HTMLElement>("[data-screen-field]"),
      ].find((one) => one.dataset.screenField === field)
      if (over === undefined) return
      const frame = bar.getBoundingClientRect()
      const { left, bottom } = over.getBoundingClientRect()
      const most = frame.width - node.offsetWidth - EDGE
      const at = Math.max(EDGE, Math.min(left - frame.left, most))
      node.style.left = `${at}px`
      node.style.top = `${bottom - frame.top + OFFSET}px`
    }
    place()
    // Прокрутка рядка полів до смуги не спливає.
    bar.addEventListener("scroll", place, true)
    window.addEventListener("resize", place)
    return () => {
      bar.removeEventListener("scroll", place, true)
      window.removeEventListener("resize", place)
    }
  })
  return createElement(
    "div",
    {
      ref: note,
      "aria-hidden": true,
      "data-note": field,
      className: "simetra-note-over",
    },
    children
  )
}
