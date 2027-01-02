import { Check } from "lucide-react"
import {
  createElement,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"
import { TextInput } from "./input"

/** A row of a {@link CheckList}. */
export interface CheckLine {
  readonly value: string
  readonly label: ReactNode
  /** Why the row is here, when the label does not say it. */
  readonly note?: string | undefined
}

/**
 * An open list whose rows are marked and unmarked. The focus stays in the search
 * line, or in the list when there is none: the arrows walk the rows, `Enter` and
 * `Space` mark the one they stand on. It filters nothing.
 */
/*
 * Не Combobox Base UI: підсвітку той тримає на місці, а не на рядку, і дочитані
 * збіги віддали б її сусідові. Тут стрілки стоять на значенні.
 */
export function CheckList(props: {
  /** The accessible name of the list. */
  label: string
  lines: readonly CheckLine[]
  marked: readonly unknown[]
  onMark(this: void, value: string, isMarked: boolean): void
  /** The search line; absent — there is nothing to search among. */
  search?:
    | {
        readonly text: string
        readonly hint: string
        onType(this: void, text: string): void
        /** The input itself. */
        readonly input?: RefObject<HTMLInputElement | null>
      }
    | undefined
  /** The id of the words why the choice does not act. */
  "aria-describedby"?: string | undefined
}): ReactElement {
  const { label, lines, marked, onMark, search } = props
  const id = useId()
  const list = useRef<HTMLUListElement | null>(null)
  const [active, setActive] = useState<string>()
  // Рядка вже немає — клавіша нічого не позначить.
  const at = lines.findIndex(({ value }) => value === active)
  useLayoutEffect(() => {
    if (at !== -1) list.current?.children[at]?.scrollIntoView?.(NEAREST)
  }, [at])
  const toggle = (value: string) => onMark(value, !marked.includes(value))
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
    if (step !== undefined) {
      event.preventDefault()
      const next =
        at === -1 && step === -1
          ? lines.length - 1
          : (at + step + lines.length) % lines.length
      setActive(lines[next]?.value)
      return
    }
    // Без рядка під стрілкою пробіл — ще набір: шукають і за двома словами.
    if ((event.key !== "Enter" && event.key !== " ") || at === -1) return
    event.preventDefault()
    toggle(lines[at]!.value)
  }
  const rowId = (at: number) => `${id}-${at}`
  const keyboard = {
    onKeyDown,
    "aria-activedescendant": at === -1 ? undefined : rowId(at),
    "aria-describedby": props["aria-describedby"],
  }
  return createElement(
    "div",
    { className: "simetra-check-list" },
    search === undefined
      ? null
      : createElement(TextInput, {
          ...keyboard,
          ref: search.input,
          type: "text",
          role: "combobox",
          "aria-label": `${search.hint}: ${label}`,
          "aria-expanded": true,
          "aria-controls": id,
          "aria-autocomplete": "list",
          autoComplete: "off",
          placeholder: search.hint,
          value: search.text,
          onChange: ({ target }) => {
            setActive(undefined)
            search.onType(target.value)
          },
        }),
    createElement(
      "ul",
      {
        ...{
          ref: list,
          id,
          role: "listbox",
          className: "simetra-check-list__rows",
        },
        "aria-label": label,
        "aria-multiselectable": true,
        ...(search === undefined && { ...keyboard, tabIndex: 0 }),
      },
      lines.map(({ value, label, note }, i) =>
        createElement(
          "li",
          {
            ...{ key: value, id: rowId(i), role: "option" },
            "aria-selected": marked.includes(value),
            "data-value": value,
            "data-active": i === at ? "" : undefined,
            className: "simetra-check-list__row",
            // Фокус лишається в рядку пошуку: далі шукають наступне.
            onMouseDown: (event) => event.preventDefault(),
            onClick: () => {
              setActive(value)
              toggle(value)
            },
          },
          createElement(
            "span",
            { "aria-hidden": true, className: "simetra-check-list__mark" },
            createElement(Check, { size: "1em", strokeWidth: 3 })
          ),
          createElement(
            "span",
            { className: "simetra-check-list__label" },
            label
          ),
          note === undefined
            ? null
            : createElement("span", { className: "simetra-select__note" }, note)
        )
      )
    )
  )
}

const NEAREST = { block: "nearest" } as const
