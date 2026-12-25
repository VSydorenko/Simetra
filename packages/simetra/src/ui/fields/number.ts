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
  "type" | "numeric" | "value" | "onChange" | "onFocus" | "onBlur"
> & {
  attribute: ValueAttribute
  value: unknown
  onChange(text: string): void
}): ReactElement {
  const options = useTextOptions()
  const [editing, setEditing] = useState(false)
  const [typed, setTyped] = useState<Typed>()
  const element = useRef<HTMLInputElement | null>(null)
  /** Поле виділено цілком (`Tab`): нове значення `input` виділення зняло б. */
  const selected = useRef(false)
  useLayoutEffect(() => {
    if (editing && selected.current) element.current?.select()
    selected.current = false
  }, [editing])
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
    value:
      own ??
      (value === null || value === undefined
        ? ""
        : numberText(attribute, value, options, { editing })),
    onFocus: ({ currentTarget }) => {
      const { selectionStart, selectionEnd, value: text } = currentTarget
      selected.current =
        text !== "" && selectionStart === 0 && selectionEnd === text.length
      setEditing(true)
    },
    onBlur: () => {
      setEditing(false)
      setTyped(undefined)
    },
    onChange: ({ target }: ChangeEvent<HTMLInputElement>) => {
      const text = parseNumber(target.value, options) ?? target.value
      setTyped({ text: target.value, value: text })
      onChange(text)
    },
  })
}
