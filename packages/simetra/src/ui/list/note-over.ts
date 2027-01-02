import {
  createElement,
  useLayoutEffect,
  useRef,
  type ReactElement,
  type ReactNode,
} from "react"

// Відступ від поля й від краю вікна браузера, px.
const OFFSET = 4
const EDGE = 8

/**
 * Words right under the element they stand in, over everything below: they take
 * no place and no scroll area cuts them. For the eye only: the host tells them to
 * a screen reader itself.
 */
/*
 * Верхній шар браузера, а не вікно Base UI: відкрите вікно — ще один ярус, і
 * `Esc` довкола спинявся б на ньому, а слова дії не мають.
 */
export function NoteOver(props: { children: ReactNode }): ReactElement {
  const note = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const node = note.current!
    // jsdom і старий браузер шару не мають: слова тоді стоять звичайним блоком.
    node.showPopover?.()
    const place = () => {
      const { left, bottom } = node.parentElement!.getBoundingClientRect()
      const most = window.innerWidth - node.offsetWidth - EDGE
      node.style.left = `${Math.max(EDGE, Math.min(left, most))}px`
      node.style.top = `${bottom + OFFSET}px`
    }
    place()
    // Прокрутка самого рядка полів до `window` не спливає.
    document.addEventListener("scroll", place, true)
    window.addEventListener("resize", place)
    return () => {
      document.removeEventListener("scroll", place, true)
      window.removeEventListener("resize", place)
    }
  })
  return createElement(
    "div",
    {
      ref: note,
      popover: "manual",
      "aria-hidden": true,
      className: "simetra-note-over",
    },
    props.children
  )
}
