import { X } from "lucide-react"
import {
  createElement,
  Fragment,
  useId,
  useSyncExternalStore,
  type MouseEvent,
  type ReactElement,
} from "react"
import { Button, useTexts, type RecordTitle } from "simetra/ui"
import type { MessageKey } from "simetra/ui/model"
import type { Frame } from "./define"
import {
  useOpenPages,
  useRecentRecords,
  type OpenPageItem,
  type RecordItem,
} from "./records"

const STATES: Readonly<
  Record<Exclude<RecordTitle["state"], "named">, MessageKey>
> = {
  reading: "state.loading",
  denied: "record.denied",
  unavailable: "record.unavailable",
  unreadable: "record.unreadable",
}

const useTitleText = () => {
  const { message } = useTexts()
  return (title: RecordTitle) =>
    title.state === "named" ? title.text : message(STATES[title.state])
}

/** Посилання на картку: натиск веде рамка, а нова вкладка бере саму адресу. */
function RecordLink(props: {
  item: RecordItem
  text: string
  current?: "page" | undefined
  /** Назва об'єкта в однині, поруч із назвою запису. */
  over?: string
  /** Чим є крапка незбереженого; без неї — нічого. */
  unsaved?: string | undefined
}) {
  const { item, text, current, over, unsaved } = props
  return createElement(
    "a",
    {
      href: item.href,
      className: "simetra-frame-item",
      "aria-current": current,
      title: text,
      "data-object": item.object,
      "data-key": item.key,
      "data-title": item.title.state,
      onClick: (event: MouseEvent) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return
        event.preventDefault()
        item.open()
      },
    },
    item.icon === undefined
      ? null
      : createElement(item.icon, { size: 16, "aria-hidden": true }),
    createElement("span", { className: "simetra-frame-item__text" }, text),
    unsaved === undefined
      ? null
      : createElement(
          "span",
          { className: "simetra-frame-item__unsaved", "data-unsaved": "" },
          createElement("span", { className: "simetra-hidden-text" }, unsaved)
        ),
    over === undefined
      ? null
      : createElement("span", { className: "simetra-frame-item__over" }, over)
  )
}

function RemoveButton(props: { label: string; onClick: () => void }) {
  return createElement(
    "span",
    { className: "simetra-frame-item__remove" },
    createElement(
      Button,
      {
        variant: "ghost",
        "data-action": "remove-record",
        onClick: props.onClick,
      },
      createElement(X, { size: 14, "aria-hidden": true }),
      createElement("span", { className: "simetra-hidden-text" }, props.label)
    )
  )
}

/** Розділ «Відкриті» внизу меню; без відкритих сторінок його немає. */
export function OpenPages({ frame }: { frame: Frame }): ReactElement | null {
  const pages = useOpenPages(frame)
  const { message } = useTexts()
  const textOf = useTitleText()
  const id = useId()
  if (pages.length === 0) return null
  const row = (item: OpenPageItem) => {
    const text = textOf(item.title)
    return createElement(
      "li",
      {
        key: `${item.object} ${item.key}`,
        className: "simetra-frame-open__item",
      },
      createElement(RecordLink, {
        item,
        text,
        current: item.active ? "page" : undefined,
        unsaved: item.unsaved ? message("frame.unsaved") : undefined,
      }),
      createElement(RemoveButton, {
        label: `${message("action.close")}: ${text}`,
        onClick: item.remove,
      })
    )
  }
  return createElement(
    "nav",
    {
      className: "simetra-frame-open",
      "aria-labelledby": id,
      "data-region": "frame-open",
    },
    createElement(
      "p",
      { id, className: "simetra-frame-section__title" },
      message("frame.open")
    ),
    createElement(
      "ul",
      { className: "simetra-frame-section__items" },
      pages.map(row)
    )
  )
}

const never = () => () => {}

/**
 * The records the user opened last, for the home page, by {@link useRecentRecords}.
 * The place is there from the first frame, so nothing moves when the list comes.
 */
export function RecentRecords({ frame }: { frame: Frame }): ReactElement {
  const records = useRecentRecords(frame)
  const { message } = useTexts()
  const textOf = useTitleText()
  const id = useId()
  // Перелік знає лише браузер: до нього «записів немає» було б неправдою.
  const known = useSyncExternalStore(
    never,
    () => true,
    () => false
  )
  return createElement(
    "section",
    {
      className: "simetra-frame-recent",
      "aria-labelledby": id,
      "data-region": "recent",
    },
    createElement(
      "h2",
      { id, className: "simetra-frame-section__title" },
      message("frame.recent")
    ),
    records.length === 0
      ? createElement(
          "p",
          { className: "simetra-frame-recent__empty" },
          known ? message("frame.noRecent") : null
        )
      : createElement(
          "ul",
          { className: "simetra-frame-recent__items" },
          records.map((item) => {
            const text = textOf(item.title)
            return createElement(
              "li",
              { key: `${item.object} ${item.key}` },
              createElement(RecordLink, { item, text, over: item.objectTitle }),
              item.title.state === "unreadable"
                ? createElement(RemoveButton, {
                    label: message("action.removeFromList"),
                    onClick: item.remove,
                  })
                : createElement(Fragment)
            )
          })
        )
  )
}
