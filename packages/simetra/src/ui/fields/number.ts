import {
  createElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentProps,
  type ReactElement,
} from "react"
import {
  numberText,
  parseNumber,
  withoutGroups,
  type ValueAttribute,
} from "simetra/ui/model"
import { useTextOptions } from "../messages"
import { TextInput } from "../primitives/input"
import { isEnter } from "./enter-key"

/** What a person typed and the value it gave. */
interface Typed {
  readonly text: string
  readonly value: unknown
}

/** How many characters two texts share from the start; `fromEnd` — from the end. */
function shared(a: string, b: string, most: number, fromEnd = false): number {
  const at = (text: string, i: number) =>
    text[fromEnd ? text.length - 1 - i : i]
  let count = 0
  while (count < Math.min(most, b.length) && at(a, count) === at(b, count))
    count += 1
  return count
}

/**
 * The editor of a number: the text of the interface language. The focus changes
 * nothing; the first edit takes away the digit groups the field itself has
 * drawn. `onChange` gets the digits with a decimal point, or the typed text
 * when it is not a number: the codec refuses it.
 */
export function NumberInput({
  attribute,
  value,
  onChange,
  onLeave,
  onCommit,
  ...input
}: Omit<
  ComponentProps<typeof TextInput>,
  | "type"
  | "numeric"
  | "value"
  | "onChange"
  | "onBlur"
  | "onKeyDown"
  | "onDoubleClick"
> & {
  attribute: ValueAttribute
  value: unknown
  onChange(text: string): void
  /** The person typed a value and went on. */
  onLeave?(): void
  /** After {@link onLeave}: the person left the input or pressed `Enter`. */
  onCommit?: ((this: void) => void) | undefined
}): ReactElement {
  const options = useTextOptions()
  const [typed, setTyped] = useState<Typed>()
  const element = useRef<HTMLInputElement>(null)
  /** Виділене перед правкою: лише поза ним розряди ставило саме поле. */
  const replaced = useRef<readonly [number, number] | undefined>(undefined)
  // Рідна подія: `onBeforeInput` React не каже про стирання.
  useEffect(() => {
    const node = element.current!
    const keep = () => {
      replaced.current = [node.selectionStart ?? 0, node.selectionEnd ?? 0]
    }
    node.addEventListener("beforeinput", keep)
    return () => node.removeEventListener("beforeinput", keep)
  }, [])
  // Значення замінили ззовні: набране вже не про нього. Порівнюється запис:
  // хост віддає ціле числом, а поле дало цифри.
  const own =
    typed !== undefined && String(value ?? "") === typed.value
      ? typed.text
      : undefined
  const shown =
    own ??
    (value === null || value === undefined
      ? ""
      : numberText(attribute, value, options))

  // Число прийшло, поки людина стоїть у полі й ще не набирала: наступна цифра
  // замінює його, як після `Tab`. Браузер ставить курсор у кінець, і набране
  // дописалося б до чужого числа.
  const untouched = typed === undefined
  // Значення, а не текст: поле саме повертає розряди, коли вікно втратило фокус.
  const now = String(value ?? "")
  const before = useRef(now)
  useLayoutEffect(() => {
    if (before.current === now) return
    before.current = now
    const node = element.current!
    if (untouched && node.ownerDocument.activeElement === node) node.select()
  }, [now, untouched])

  /** Прибирає розряди поля з того, чого правка не торкнулась, і лишає курсор. */
  const edited = (node: HTMLInputElement): string => {
    const text = node.value
    const range = replaced.current
    replaced.current = undefined
    // Текст вставлено цілим чи набрано людиною: його судить `parseNumber`.
    if (own !== undefined || range === undefined) return text
    const before = shared(shown, text, range[0])
    const after = Math.min(
      shared(shown, text, shown.length - range[1], true),
      text.length - before
    )
    const end = text.length - after
    const plain = (from: number, to: number) =>
      withoutGroups(text.slice(from, to), options)
    const next =
      plain(0, before) + text.slice(before, end) + plain(end, text.length)
    if (next === text) return text
    const caret = node.selectionStart ?? text.length
    const place =
      plain(0, Math.min(caret, before)).length +
      Math.max(0, Math.min(caret, end) - before) +
      plain(end, Math.max(caret, end)).length
    // Одразу, а не рендером: рендер поставив би курсор у кінець.
    node.value = next
    node.setSelectionRange(place, place)
    return next
  }

  const leave = () => {
    // Межі судять віддане, а не кожну цифру: «0» на шляху до «0,5» — ще ні.
    // І до завершення: значення за межею завершеним не буває.
    if (typed !== undefined) onLeave?.()
    onCommit?.()
  }

  return createElement(TextInput, {
    ...input,
    ref: element,
    type: "text",
    numeric: true,
    inputMode: "decimal",
    // `maxLength` перевіряє кодек: атрибут input обрізав би вставку мовчки.
    value: shown,
    onBlur: () => {
      leave()
      setTyped(undefined)
    },
    onKeyDown: (event) => {
      if (isEnter(event)) leave()
    },
    // Пробіл між розрядами ділив би число на «слова».
    onDoubleClick: ({ currentTarget }) => currentTarget.select(),
    onChange: ({ target }: ChangeEvent<HTMLInputElement>) => {
      const text = edited(target)
      const read = parseNumber(text, options) ?? text
      setTyped({ text, value: read })
      onChange(read)
    },
  })
}
