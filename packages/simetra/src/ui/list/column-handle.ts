import {
  createElement,
  useEffect,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type RefObject,
  type SyntheticEvent,
} from "react"
import { COLUMN_WIDTH_MAX, COLUMN_WIDTH_MIN } from "simetra/model"
import { useTexts } from "../messages"
import { columnVariable } from "./column-width"

const STEP = 10
const BIG_STEP = 40
const DRAGGING_CLASS = "simetra-resizing"

export interface ColumnHandleProps {
  /** The name of the column as a person reads it. */
  title: string
  /** The logical name of the column: it names the CSS variable. */
  name: string
  /** The element that holds the width variables of the table. */
  holder: RefObject<HTMLElement | null>
  /** The width in px the person set; `undefined` — the usual one. */
  width: number | undefined
  /** The first move of a drag; what it gives is called when the drag ends, however it does. */
  onDrag?(): () => void
  /** A drag ended with another width: to be saved at once. */
  onRelease(width: number): void
  /** An arrow key changed the width: to be saved after a pause. */
  onStep(width: number): void
  /** `Enter` or a double click: fit the width to the content. */
  onFit(): void
}

interface Drag {
  readonly pointer: number
  readonly startX: number
  readonly startWidth: number
  /** Значення змінної до руху: токен, px чи порожньо. */
  readonly previous: string
  readonly previousNow: string | null
  readonly holder: HTMLElement
  x: number
  frame: number | undefined
  /** Перший рух: простий і подвійний натиск за `onDrag` не платять. */
  readonly start: () => void
  /** Знімає все, що рух поставив поза ручкою. */
  readonly end: () => void
}

const clamp = (width: number): number =>
  Math.min(COLUMN_WIDTH_MAX, Math.max(COLUMN_WIDTH_MIN, Math.round(width)))

const stop = (event: SyntheticEvent) => event.stopPropagation()

/**
 * The handle at the end of a header cell that changes the width of its column.
 * While the pointer moves it writes the CSS variable of the column on the
 * holder, at most once a frame, and React renders nothing.
 */
export function ColumnHandle(props: ColumnHandleProps): ReactElement {
  const { title, name, holder, width } = props
  const { message } = useTexts()
  const node = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | undefined>(undefined)
  const variable = columnVariable(name)

  /** Показана ширина: токен і межу закріпленої колонки в px знає лише розмітка. */
  const measured = () => node.current?.parentElement?.offsetWidth ?? 0
  const say = (value: number | string | null) => {
    if (value === null) node.current?.removeAttribute("aria-valuenow")
    else node.current?.setAttribute("aria-valuenow", String(value))
  }
  /** Пише змінну й каже, що з неї показано: закріплена колонка має межу. */
  const write = (target: HTMLElement, next: number): number => {
    target.style.setProperty(variable, `${next}px`)
    const shown = measured()
    say(shown)
    return shown
  }
  const put = (target: HTMLElement, previous: string) => {
    if (previous === "") target.style.removeProperty(variable)
    else target.style.setProperty(variable, previous)
  }
  const finish = (): Drag | undefined => {
    const current = drag.current
    if (current === undefined) return undefined
    drag.current = undefined
    if (current.frame !== undefined) cancelAnimationFrame(current.frame)
    current.end()
    return current
  }
  const restore = ({ holder: target, previous, previousNow }: Drag) => {
    put(target, previous)
    say(previousNow)
  }
  const abort = () => {
    const current = finish()
    if (current !== undefined) restore(current)
  }
  const widthAt = ({ startWidth, startX }: Drag, x: number) =>
    clamp(startWidth + x - startX)

  // Схована шапка вузького вигляду ширини не має, і нуль був би неправдою.
  useLayoutEffect(() => say(measured() || (width ?? null)), [width])

  // Зникнення посеред руху — теж обрив: слухач вікна, кадр і клас body пережили б ручку.
  const leave = useRef(abort)
  leave.current = abort
  useEffect(() => () => leave.current(), [])

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.stopPropagation()
    const target = holder.current
    if (
      event.button !== 0 ||
      !event.isPrimary ||
      drag.current !== undefined ||
      target === null
    )
      return
    // Без цього рух виділяв би текст сторінки.
    event.preventDefault()
    const handle = event.currentTarget
    handle.focus({ preventScroll: true })
    handle.setPointerCapture?.(event.pointerId)
    // На `window` і в захопленні: вікно навколо таблиці слухає `Esc` на документі
    // й закрилося б разом зі скасуванням руху.
    const onEscape = (key: globalThis.KeyboardEvent) => {
      if (key.key !== "Escape") return
      key.preventDefault()
      key.stopImmediatePropagation()
      leave.current()
    }
    window.addEventListener("keydown", onEscape, true)
    document.body.classList.add(DRAGGING_CLASS)
    handle.setAttribute("data-dragging", "")
    let after: (() => void) | undefined
    drag.current = {
      pointer: event.pointerId,
      startX: event.clientX,
      startWidth: clamp(measured()),
      previous: target.style.getPropertyValue(variable),
      previousNow: handle.getAttribute("aria-valuenow"),
      holder: target,
      x: event.clientX,
      frame: undefined,
      start() {
        after ??= props.onDrag?.()
      },
      end() {
        window.removeEventListener("keydown", onEscape, true)
        document.body.classList.remove(DRAGGING_CLASS)
        handle.removeAttribute("data-dragging")
        after?.()
      },
    }
  }

  const onPointerMove = (event: PointerEvent) => {
    const current = drag.current
    if (current?.pointer !== event.pointerId) return
    current.x = event.clientX
    current.start()
    current.frame ??= requestAnimationFrame(() => {
      current.frame = undefined
      write(current.holder, widthAt(current, current.x))
    })
  }

  const onPointerUp = (event: PointerEvent) => {
    if (drag.current?.pointer !== event.pointerId) return
    const current = finish()!
    const shown = write(current.holder, widthAt(current, event.clientX))
    // Нічого не зрушило: токен лишається токеном, а ширина, більша за межу, —
    // собою. Писати нема чого.
    if (shown === current.startWidth) return restore(current)
    write(current.holder, shown)
    props.onRelease(shown)
  }

  const onAbort = (event: PointerEvent) => {
    if (drag.current?.pointer === event.pointerId) abort()
  }

  const onKeyDown = (event: KeyboardEvent) => {
    const { key } = event
    // `Tab` веде фокус далі, `Esc` поза рухом і сполучення з модифікаторами —
    // справа вікна й браузера.
    if (
      key === "Tab" ||
      key === "Escape" ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    )
      return
    event.stopPropagation()
    if (key === "Enter") {
      event.preventDefault()
      if (drag.current === undefined) props.onFit()
      return
    }
    if (key !== "ArrowLeft" && key !== "ArrowRight") return
    event.preventDefault()
    const target = holder.current
    if (target === null || drag.current !== undefined) return
    // З розмітки, а не з пропса: натиски бувають швидші за перемальовування. Не
    // зі змінної: за межею закріпленої колонки перші натиски були б порожні.
    const current = measured()
    const step = event.shiftKey ? BIG_STEP : STEP
    const next = clamp(current + (key === "ArrowLeft" ? -step : step))
    if (next === current) return
    const previous = target.style.getPropertyValue(variable)
    const shown = write(target, next)
    // Не зрушило — ширина для більшого екрана лишається.
    if (shown === current) return put(target, previous)
    write(target, shown)
    props.onStep(shown)
  }

  return createElement("div", {
    ref: node,
    role: "separator",
    className: "simetra-column-handle",
    tabIndex: 0,
    "aria-orientation": "vertical",
    "aria-label": message("columns.width", { name: title }),
    "aria-valuemin": COLUMN_WIDTH_MIN,
    "aria-valuemax": COLUMN_WIDTH_MAX,
    "aria-valuenow": width,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: onAbort,
    onLostPointerCapture: onAbort,
    onKeyDown,
    // Межу міняють і без ручки: вікно, меню, перемикач закріплення.
    onFocus: () => say(measured() || (width ?? null)),
    onClick: stop,
    onDoubleClick(event: SyntheticEvent) {
      event.stopPropagation()
      props.onFit()
    },
  })
}
