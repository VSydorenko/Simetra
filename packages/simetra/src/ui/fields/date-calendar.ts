import { CalendarDays } from "lucide-react"
import {
  createElement,
  Fragment,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"
import type { CalendarModule, CalendarSource } from "../calendar-source"
import { useTimeZone } from "../catalog"
import { useTextOptions, useTexts } from "../messages"
import { AnchoredPopover } from "../primitives/anchored-popover"
import { Button } from "../primitives/button"
import { TextInput } from "../primitives/input"

export interface DateCalendarProps {
  source: CalendarSource
  /** The input of the field: it keeps the focus until the calendar is there. */
  input: RefObject<HTMLInputElement | null>
  /** The day of the typed text. */
  value: string | undefined
  /** The typed text: a change means the person has gone on typing. */
  typed: string
  disabled: boolean
  /**
   * The field has a time of day: the popup enters it too and stays open after a
   * day, until «Done», `Esc` or a press outside.
   */
  time?:
    | {
        /** The clock of the typed text. */
        readonly value: string
        onChange(this: void, clock: string): void
        /** The popup closes; `clock` — what stands in it. */
        onClose(this: void, clock: string): void
      }
    | undefined
  /** `clock` — what stands in the time input; only with `time`. */
  onPick(this: void, day: string, clock?: string): void
  /** The input itself: the button stands in it. */
  children: ReactNode
}

/**
 * The calendar button of a date field. A press or `Alt+Down` in the input loads
 * the calendar and then opens it; the field works meanwhile, and whoever has
 * typed or left is not interrupted. The button is out of the `Tab` order: a date
 * is one stop.
 */
export function DateCalendar(props: DateCalendarProps): ReactElement {
  const { source, input, value, typed, disabled, time, onPick, children } =
    props
  const { message } = useTexts()
  const { locale } = useTextOptions()
  const timezone = useTimeZone()
  const [module, setModule] = useState<CalendarModule>()
  const [state, setState] = useState<"closed" | "loading" | "failed" | "open">(
    "closed"
  )
  const [clock, setClock] = useState("")
  /** Останній натиск, який ще чекає свого календаря. */
  const wanted = useRef<object>(undefined)
  const cancel = () => {
    wanted.current = undefined
    setState((now) => (now === "loading" ? "closed" : now))
  }
  const box = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const close = () => {
    setState("closed")
    time?.onClose(clock)
  }
  const open = () => {
    if (state === "loading" || disabled) return
    // Другий натиск кнопки закриває те, що відкрив перший.
    if (state === "open") return close()
    setClock(time?.value ?? "")
    if (module !== undefined) return setState("open")
    const press = {}
    wanted.current = press
    setState("loading")
    source().then(
      (loaded) => {
        setModule(loaded)
        if (wanted.current === press) setState("open")
      },
      () => {
        if (wanted.current === press) setState("failed")
      }
    )
  }
  const latest = useRef({ open, cancel })
  useEffect(() => {
    latest.current = { open, cancel }
  })
  // Клавіша — подія самого поля: воно належить `DateInput`.
  useEffect(() => {
    const node = input.current
    if (node === null) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "ArrowDown" || !event.altKey) return
      // Рядки таблиці й перелік довкола своєї стрілки не дістають.
      event.preventDefault()
      event.stopPropagation()
      latest.current.open()
    }
    node.addEventListener("keydown", onKey)
    return () => node.removeEventListener("keydown", onKey)
  }, [input])
  // Людина взялася за інше: фокус чи натиск деінде. Не `blur` поля: мишею його
  // могли й не фокусувати.
  useEffect(() => {
    if (state !== "loading") return
    const onElsewhere = ({ target }: Event) => {
      if (box.current?.contains(target as Node) !== true)
        latest.current.cancel()
    }
    document.addEventListener("focusin", onElsewhere)
    document.addEventListener("pointerdown", onElsewhere)
    return () => {
      document.removeEventListener("focusin", onElsewhere)
      document.removeEventListener("pointerdown", onElsewhere)
    }
  }, [state])
  useEffect(() => latest.current.cancel(), [typed])
  // Розмонтоване поле календаря вже не чекає.
  useEffect(() => () => void (wanted.current = undefined), [])

  const label = message("calendar.open")
  return createElement(
    Fragment,
    null,
    createElement(
      "span",
      { ref: box, className: "simetra-date__box" },
      children,
      createElement(
        "button",
        {
          ref: button,
          type: "button",
          className: "simetra-date__button",
          "data-action": "calendar",
          "data-state": state,
          tabIndex: -1,
          disabled,
          "aria-label":
            state === "failed"
              ? `${message("calendar.failed")} ${message("action.retry")}`
              : label,
          "aria-haspopup": "dialog",
          "aria-expanded": state === "open",
          "aria-busy": state === "loading" || undefined,
          // Фокус лишається, де був: на телефоні поле відкрило б клавіатуру.
          onMouseDown: (event) => event.preventDefault(),
          onClick: open,
        },
        createElement(CalendarDays, { size: 16, "aria-hidden": true })
      )
    ),
    // Регіон стоїть завжди: диктор каже зміну наявного, а не новий.
    createElement(
      "span",
      { role: "status", className: "simetra-date__status" },
      state === "failed"
        ? `${message("calendar.failed")} ${message("action.retry")}?`
        : null
    ),
    state === "open" && module !== undefined
      ? createElement(AnchoredPopover, {
          label: message("calendar.label"),
          anchor: input,
          opener: button,
          onClose: close,
          children: createElement(
            Fragment,
            null,
            createElement(module.Calendar, {
              value,
              locale,
              timezone,
              label: message("calendar.label"),
              previous: message("calendar.previous"),
              next: message("calendar.next"),
              onPick: (day) => {
                if (time !== undefined) return onPick(day, clock)
                setState("closed")
                onPick(day)
              },
            }),
            time === undefined
              ? null
              : createElement(
                  "div",
                  {
                    className: "simetra-date__time",
                    // Портал передає подію предкам поля: їхні клавіші тут не
                    // діють. `Esc` лишається вікну, сполучення — картці.
                    onKeyDown: (event: ReactKeyboardEvent) => {
                      if (event.key === "Escape" || event.key === "Tab") return
                      if (event.ctrlKey || event.metaKey) return
                      event.stopPropagation()
                    },
                  },
                  createElement(TextInput, {
                    type: "text",
                    inputMode: "numeric",
                    autoComplete: "off",
                    "aria-label": message("calendar.time"),
                    placeholder: message("value.clockHint"),
                    value: clock,
                    onChange: ({ target }) => {
                      setClock(target.value)
                      time.onChange(target.value)
                    },
                    onKeyDown: (event) => {
                      if (event.key !== "Enter") return
                      event.preventDefault()
                      close()
                    },
                  }),
                  createElement(
                    Button,
                    { variant: "primary", onClick: close },
                    message("calendar.done")
                  )
                )
          ),
        })
      : null
  )
}
