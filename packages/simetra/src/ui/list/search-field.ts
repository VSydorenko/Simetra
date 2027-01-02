import { Search, X } from "lucide-react"
import {
  createElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
} from "react"
import { TYPING_PAUSE_MS } from "../fields/ref-field"
import { useTexts } from "../messages"
import { TextInput } from "../primitives/input"
import { useAskedAddress } from "./asked-address"

/**
 * The search line of a list. It keeps what is typed itself, and `text` follows:
 * the rows may be on their way while the person types on. A `text` it has not
 * asked for («Back», a link) replaces the typed one.
 */
export function SearchField(props: {
  /** The text in force: that of the page address. */
  text: string
  /** The titles of the searched fields. */
  hint: string
  /**
   * Asks for the rows of a text. The promise gives the text in force once the
   * address has settled: another one when a later navigation won.
   */
  onSearch(text: string): Promise<string> | void
  /** Holds what stands in the field now, ahead of `text`. */
  typedNow?: RefObject<string>
}): ReactElement {
  const { text, hint, onSearch, typedNow } = props
  const { message } = useTexts()
  const [typed, setTyped] = useState(text)
  const asked = useAskedAddress(text, {
    onOther: setTyped,
    // Набране відтоді лишається: його пошле пауза.
    onOvertaken: (wanted, settled) =>
      setTyped((now) => (now.trim() === wanted ? settled : now)),
  })
  useLayoutEffect(() => {
    if (typedNow !== undefined) typedNow.current = typed
  }, [typedNow, typed])
  const input = useRef<HTMLInputElement>(null)
  const next = typed.trim()
  const ask = (wanted: string) => asked.ask(wanted, () => onSearch(wanted))
  // Пауза відлічується від літери, а не від рендеру хоста.
  const latest = useRef(ask)
  useEffect(() => {
    latest.current = ask
  })
  useEffect(() => {
    const timer = setTimeout(() => latest.current(next), TYPING_PAUSE_MS)
    return () => clearTimeout(timer)
  }, [next])
  const clear = () => {
    setTyped("")
    ask("")
  }
  return createElement(
    "div",
    {
      role: "search",
      className: "simetra-search",
      // Рядки на екрані — відповідь на інший текст: список це показує.
      "data-searching": next === text ? undefined : "",
    },
    createElement(Search, {
      className: "simetra-search__glyph",
      size: "1em",
      "aria-hidden": true,
    }),
    createElement(TextInput, {
      ref: input,
      "aria-label": message("search.label"),
      placeholder: hint,
      title: hint,
      enterKeyHint: "search",
      autoComplete: "off",
      value: typed,
      onChange: ({ target }: ChangeEvent<HTMLInputElement>) =>
        setTyped(target.value),
      onKeyDown: (event: KeyboardEvent) => {
        // Enter, що завершує набір IME, — ще не пошук.
        if (event.nativeEvent.isComposing) return
        if (event.key === "Enter") ask(next)
        else if (event.key === "Escape" && typed !== "") {
          // Лише стирає: діалог довкола списку лишається відкритим.
          event.stopPropagation()
          clear()
        }
      },
    }),
    typed === ""
      ? null
      : createElement(
          "button",
          {
            type: "button",
            className: "simetra-search__clear",
            "aria-label": message("action.clearSearch"),
            onClick: () => {
              // Кнопка зникає разом із текстом, і фокус упав би на `body`.
              input.current?.focus()
              clear()
            },
          },
          createElement(X, { size: "1em", "aria-hidden": true })
        )
  )
}
