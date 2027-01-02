import {
  createElement,
  Fragment,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import { pickableTarget, type CatalogEntry } from "simetra/model"
import { valueText, type MessageKey } from "simetra/ui/model"
import { useCatalogIndex } from "../catalog"
import { isObjectRef, type FieldColumn } from "../fields"
import { RecordWords } from "../fields/record-words"
import {
  RefMatches,
  Retry,
  Said,
  useTargetRight,
  type RefFound,
} from "../fields/ref-field"
import type { RowScope } from "../fields/ref-search"
import { useTextOptions, useTexts } from "../messages"
import { CheckList, type CheckLine } from "../primitives/check-list"
import { Mark } from "../primitives/mark"
import { hasWords, wordsOf } from "../word-match"

/** Довший перелік значень має рядок пошуку. */
const SEARCHED_FROM = 10

interface ConditionListProps {
  column: FieldColumn
  title: string
  rowScope: RowScope | null
  items: readonly unknown[]
  change(this: void, items: readonly unknown[]): void
  /** The list is seen: a closed one reads nothing. */
  isOpen: boolean
  /** The id of the words why the condition does not act. */
  reasonId: string | undefined
}

/**
 * The values of «one of» and «except» as a ready list of marks, over a table. The
 * marked ones stand first as they were when the list was opened: a row does not
 * move under the hand.
 */
export function ConditionList(props: ConditionListProps): ReactElement {
  const { attribute } = props.column
  const { isOpen, items } = props
  const catalog = useCatalogIndex()
  const [text, setText] = useState("")
  const [top, setTop] = useState(items)
  const [wasOpen, setWasOpen] = useState(isOpen)
  if (isOpen !== wasOpen) {
    setWasOpen(isOpen)
    if (isOpen) setTop(items)
  }
  const shared = { ...props, text, onType: setText, top }
  if (!isObjectRef(attribute)) return createElement(EnumList, shared)
  const entry = pickableTarget(attribute, catalog)
  // Види без цілі, яку вибирають, форма не пропонує, а адреса назвати може.
  return entry === undefined
    ? createElement(MarkedList, { ...shared, offered: [], isSettled: true })
    : createElement(RefList, { ...shared, entry })
}

interface SearchedProps extends ConditionListProps {
  text: string
  onType(this: void, text: string): void
  top: readonly unknown[]
}

function EnumList(props: SearchedProps): ReactElement {
  const { attribute } = props.column
  const options = useTextOptions()
  const values = attribute.enumValues ?? []
  const isSearched = values.length > SEARCHED_FROM
  const words = wordsOf(isSearched ? props.text : "")
  const offered = values.flatMap(({ name, tone }): CheckLine[] => {
    const shown = valueText(attribute, name, { ...options, timezone: "UTC" })
    const label = shown.type === "text" ? shown.text : name
    return hasWords(label, words)
      ? [
          {
            value: name,
            label:
              tone === undefined ? label : createElement(Mark, { tone }, label),
          },
        ]
      : []
  })
  return createElement(MarkedList, {
    ...props,
    ...{ offered, isSearched, isSettled: true },
    said: offered.length === 0 ? "ref.noMatches" : undefined,
  })
}

function RefList(props: SearchedProps & { entry: CatalogEntry }): ReactElement {
  const { entry, rowScope, text } = props
  const { attribute } = props.column
  const right = useTargetRight(entry, attribute, rowScope)
  return createElement(RefMatches, {
    ...{ attribute, entry, rowScope, text, right },
    // Сам рядок пошуку стоїть: закриття ще має забрати з нього фокус.
    isPaused: !props.isOpen,
    children: ({ rows, said, retry }: RefFound) =>
      createElement(MarkedList, {
        ...props,
        offered: rows.map(({ key, label, note }) => ({
          ...{ value: key, label, note },
        })),
        ...{ said, retry, isSearched: true },
        isSettled: props.isOpen && said !== "state.loading",
      }),
  })
}

/** Вибрані, за ними решта; набраний пошук лишає самі збіги. */
function MarkedList(
  props: SearchedProps & {
    offered: readonly CheckLine[]
    isSearched?: boolean
    /** The offered ones are all there is for the text. */
    isSettled: boolean
    said?: MessageKey | undefined
    retry?: (() => void) | undefined
  }
): ReactElement {
  const { column, title, rowScope, items, change, offered, top } = props
  const { text, said, retry, isSearched = false } = props
  const { message } = useTexts()
  const input = useRef<HTMLInputElement | null>(null)
  const byValue = new Map(offered.map((line) => [line.value, line]))
  const lineOf = (value: unknown): CheckLine =>
    byValue.get(String(value)) ?? {
      value: String(value),
      label: createElement(RecordWords, {
        ...{ attribute: column.attribute, value, rowScope },
      }),
    }
  const first =
    text.trim() === ""
      ? [
          ...top,
          // Вибрали деінде, поки перелік стоїть: без рядка його було б не зняти.
          ...(props.isSettled
            ? items.filter(
                (one) => !top.includes(one) && !byValue.has(String(one))
              )
            : []),
        ]
      : []
  const status: ReactNode =
    said === undefined || (said === "ref.noMatches" && first.length > 0)
      ? null
      : createElement(Said, { said })
  return createElement(
    Fragment,
    null,
    createElement(CheckList, {
      label: title,
      lines: [
        ...first.map(lineOf),
        ...offered.filter(({ value }) => !first.includes(value)),
      ],
      marked: items,
      onMark: (value, isMarked) =>
        change(
          isMarked ? [...items, value] : items.filter((one) => one !== value)
        ),
      search: isSearched
        ? { text, hint: message("filter.find"), onType: props.onType, input }
        : undefined,
      "aria-describedby": props.reasonId,
    }),
    createElement(
      "div",
      { role: "status", className: "simetra-check-list__status" },
      status,
      retry === undefined
        ? null
        : createElement(Retry, {
            retry() {
              // Кнопка зникає разом зі збоєм, і фокус упав би на `body`.
              input.current?.focus()
              retry()
            },
          })
    )
  )
}
