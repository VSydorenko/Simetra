import {
  createElement,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentProps,
  type ReactElement,
} from "react"
import { numberText, parseNumber, type ValueAttribute } from "simetra/ui/model"
import { useTextOptions } from "../messages"
import { TextInput } from "../primitives/input"

/** What a person typed and the value it gave. */
interface Typed {
  readonly text: string
  readonly value: unknown
}

/** The place in `plain` of a place in `shown`, the same number with groups. */
function placeIn(plain: string, shown: string, place: number): number {
  let at = 0
  for (const char of shown.slice(0, place)) if (plain[at] === char) at += 1
  return at
}

/**
 * The editor of a number: the text of the interface language at rest, without
 * digit groups while it is edited. `onChange` gets the digits with a decimal
 * point, or the typed text when it is not a number: the codec refuses it.
 */
export function NumberInput({
  attribute,
  value,
  onChange,
  ...input
}: Omit<
  ComponentProps<typeof TextInput>,
  "type" | "numeric" | "value" | "onChange" | "onFocus" | "onBlur" | "onKeyDown"
> & {
  attribute: ValueAttribute
  value: unknown
  onChange(text: string): void
}): ReactElement {
  const options = useTextOptions()
  const [editing, setEditing] = useState(false)
  const [typed, setTyped] = useState<Typed>()
  const element = useRef<HTMLInputElement | null>(null)
  const pressed = useRef(false)
  /** Курсор чи виділення в тексті без розрядів: нове значення їх зняло б. */
  const selection = useRef<readonly [number, number] | undefined>(undefined)
  useLayoutEffect(() => {
    if (editing && selection.current !== undefined)
      element.current?.setSelectionRange(...selection.current)
    selection.current = undefined
  }, [editing])
  const textOf = (editing: boolean) =>
    value === null || value === undefined
      ? ""
      : numberText(attribute, value, options, { editing })
  const begin = (input: HTMLInputElement) => {
    pressed.current = false
    if (editing) return
    const place = (at: number | null) =>
      placeIn(textOf(true), input.value, at ?? input.value.length)
    selection.current = [place(input.selectionStart), place(input.selectionEnd)]
    setEditing(true)
  }
  // Значення замінили ззовні: набране вже не про нього. Порівнюється запис:
  // хост віддає ціле числом, а поле дало цифри.
  const own =
    editing && typed !== undefined && String(value ?? "") === typed.value
      ? typed.text
      : undefined
  return createElement(TextInput, {
    ...input,
    ref: element,
    type: "text",
    numeric: true,
    inputMode: "decimal",
    // `maxLength` перевіряє кодек: атрибут input обрізав би вставку мовчки.
    value: own ?? textOf(editing),
    // Натиск спершу ставить курсор у тексті, який видно, і лише тоді розряди
    // зникають: інакше WebKit рахує місце вже за новим текстом, на цифру ліворуч.
    onMouseDown: () => {
      pressed.current = !editing
    },
    onFocus: ({ currentTarget }) => {
      if (!pressed.current) begin(currentTarget)
    },
    onMouseUp: ({ currentTarget }) => begin(currentTarget),
    // Кнопку відпущено поза полем.
    onKeyDown: ({ currentTarget }) => begin(currentTarget),
    onBlur: () => {
      pressed.current = false
      setEditing(false)
      setTyped(undefined)
    },
    onChange: ({ target }: ChangeEvent<HTMLInputElement>) => {
      const text = parseNumber(target.value, options) ?? target.value
      setEditing(true)
      setTyped({ text: target.value, value: text })
      onChange(text)
    },
  })
}
