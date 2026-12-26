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
  /** Тексти, які поле віддало, а адреса ще не показала: найдавніший перший. */
  const [asked, setAsked] = useState<readonly string[]>([])
  const [known, setKnown] = useState(text)
  if (text !== known) {
    setKnown(text)
    const at = asked.indexOf(text)
    // Свій текст прийшов: набране відтоді лишається. Маршрутизатор може
    // пропустити проміжний, тож разом із ним ідуть і давніші.
    setAsked(at === -1 ? [] : asked.slice(at + 1))
    if (at === -1) setTyped(text)
  }
  useLayoutEffect(() => {
    if (typedNow !== undefined) typedNow.current = typed
  }, [typedNow, typed])
  const input = useRef<HTMLInputElement>(null)
  const turns = useRef(0)
  const next = typed.trim()
  const last = asked.at(-1) ?? text
  const ask = (wanted: string) => {
    if (wanted === last) return
    setAsked([...asked, wanted])
    const turn = (turns.current += 1)
    void onSearch(wanted)?.then((settled) => {
      // Адреса стала інша, ніж просили: «Назад» чи меню випередили рядки. Самої
      // зміни `text` може й не бути, тож інакше поле чекало б без кінця.
      if (settled === wanted || turn !== turns.current) return
      setAsked([])
      // Набране відтоді лишається: його пошле пауза.
      setTyped((now) => (now.trim() === wanted ? settled : now))
    })
  }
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
