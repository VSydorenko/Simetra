import {
  createElement,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactElement,
} from "react"
import type { FieldControl } from "../primitives/field"
import { TextArea, TextInput } from "../primitives/input"
import { isEnter } from "./enter-key"

const BREAK = /\r\n|\r|\n/

/** Самотній `\r` перед `\n` злився б із ним в один перенос. */
const joined = (a: string, b: string): string =>
  a.endsWith("\r") && b.startsWith("\n") ? `${a}\n${b}` : a + b

/**
 * Набране поверх значення. `<textarea>` віддає кожен перенос як `\n`, тож
 * правка однієї літери мовчки змінила б решту переносів тексту з Windows.
 * Незмінений початок і кінець лишаються, якими були, новий перенос — `eol`.
 */
export function withBreaksOf(
  before: string,
  typed: string,
  eol: string
): string {
  let from = 0
  let start = 0
  while (from < before.length && start < typed.length) {
    const isPair = before[from] === "\r" && before[from + 1] === "\n"
    const char = before[from] === "\r" ? "\n" : before[from]
    if (char !== typed[start]) break
    from += isPair ? 2 : 1
    start++
  }
  let to = before.length
  let end = typed.length
  while (to > from && end > start) {
    const isPair = before[to - 1] === "\n" && before[to - 2] === "\r"
    const char = before[to - 1] === "\r" ? "\n" : before[to - 1]
    if (char !== typed[end - 1]) break
    to -= isPair ? 2 : 1
    end--
  }
  const added = typed.slice(start, end).replaceAll("\n", eol)
  return joined(joined(before.slice(0, from), added), before.slice(to))
}

export interface TextEditorProps extends FieldControl {
  name: string
  "data-field": string
  disabled?: boolean | undefined
  placeholder?: string | undefined
  value: string
  /** `long` — always many lines; `line` — always one. */
  form: "long" | "line" | "byValue"
  onText(this: void, text: string): void
  /** The person left the input, or pressed `Enter` in one line. */
  onCommit?: ((this: void) => void) | undefined
}

/**
 * The input of a text. A one-line input throws the line breaks of its value
 * away, so a value that has one is edited in many lines.
 */
export function TextEditor(props: TextEditorProps): ReactElement {
  const { value, form, onText, onCommit, ...control } = props
  // Стертий перенос поля не вертає: заміна посеред набору забрала б фокус.
  const [hadBreak, setHadBreak] = useState(false)
  if (!hadBreak && BREAK.test(value)) setHadBreak(true)
  // Клітинка росте від першого фокуса й такою лишається: згорнувшись, вона
  // зсунула б кнопку під таблицею з-під натиску, який забрав у неї фокус.
  const [isEntered, setEntered] = useState(false)
  // Переживає стертий увесь текст: його ще можуть вернути скасуванням.
  const eol = useRef("\n")
  if (form === "line" || (form === "byValue" && !hadBreak))
    return createElement(TextInput, {
      ...control,
      type: "text",
      // `maxLength` перевіряє кодек: атрибут input обрізав би вставку мовчки.
      value,
      onChange: (e: ChangeEvent<HTMLInputElement>) => onText(e.target.value),
      onBlur: onCommit,
      onKeyDown: (e: KeyboardEvent) => {
        if (isEnter(e)) onCommit?.()
      },
    })
  return createElement(TextArea, {
    ...control,
    inRow: form === "byValue" && !isEntered,
    onFocus: () => setEntered(true),
    // Enter тут — новий рядок тексту, а не кінець правки.
    onBlur: onCommit,
    value: value.replace(/\r\n?/g, "\n"),
    onChange: (e: ChangeEvent<HTMLTextAreaElement>) => {
      eol.current = BREAK.exec(value)?.[0] ?? eol.current
      onText(withBreaksOf(value, e.target.value, eol.current))
    },
  })
}
