import { X } from "lucide-react"
import {
  createElement,
  Fragment,
  useId,
  useLayoutEffect,
  useRef,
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
      title: item.fullTitle ?? text,
      "aria-label": item.fullTitle,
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

const never = () => () => {}

/** Чи дійшов перелік пристрою: першому кадру, як і серверу, він невідомий. */
const useListKnown = () =>
  useSyncExternalStore(
    never,
    () => true,
    () => false
  )

/**
 * Перелік прокручено до показаної сторінки: нова стає останньою, і за власною
 * прокруткою її не було б видно. Рухається лише він: `scrollIntoView` потягнув би
 * й документ.
 */
function useActiveInView(
  region: { readonly current: HTMLElement | null },
  active: string | undefined
) {
  // Не на кожну зміну переліку: закривши рядок, людина лишається, де була.
  const known = useListKnown()
  useLayoutEffect(() => {
    const list = region.current
    const row = list?.querySelector("a[aria-current]")?.closest("li")
    if (!list || !row) return
    const top = row.offsetTop
    const bottom = top + row.offsetHeight
    if (top < list.scrollTop) list.scrollTop = top
    else if (bottom > list.scrollTop + list.clientHeight)
      list.scrollTop = bottom - list.clientHeight
  }, [region, active, known])
}

/** Розділ «Відкриті» внизу меню; без відкритих сторінок його немає. */
export function OpenPages(props: {
  frame: Frame
  /** Рядок натиснуто: висувне меню закривається, також на показаній сторінці. */
  onPick?: (() => void) | undefined
}): ReactElement | null {
  const { frame, onPick } = props
  const pages = useOpenPages(frame)
  const { root, rowProps } = useKeptFocus(pages)
  const { message } = useTexts()
  const textOf = useTitleText()
  const id = useId()
  const region = useRef<HTMLElement>(null)
  const active = pages.find((page) => page.active)
  useActiveInView(region, active && `${active.object} ${active.key}`)
  if (pages.length === 0) return null
  const row = (item: OpenPageItem, at: number) => {
    const text = textOf(item.title)
    return createElement(
      "li",
      {
        key: `${item.object} ${item.key}`,
        className: "simetra-frame-open__item",
        ...rowProps(at),
      },
      createElement(RecordLink, {
        item,
        text,
        current: item.active ? "page" : undefined,
        unsaved: item.unsaved ? message("frame.unsaved") : undefined,
      }),
      createElement(RemoveButton, {
        label: `${message("action.close")}: ${item.fullTitle ?? text}`,
        onClick: item.remove,
      })
    )
  }
  return createElement(
    "nav",
    {
      ref: region,
      className: "simetra-frame-open",
      "aria-labelledby": id,
      "data-region": "frame-open",
      onClick: (event: MouseEvent) => {
        if ((event.target as Element).closest("a") !== null) onPick?.()
      },
    },
    createElement(
      "p",
      { id, className: "simetra-frame-section__title" },
      message("frame.open")
    ),
    createElement(
      "ul",
      { ref: root, className: "simetra-frame-section__items" },
      pages.map(row)
    )
  )
}

/**
 * Фокус рядка, що зник, переходить на сусідній, а без нього — на поточний пункт
 * меню: на `body` людина з клавіатурою почала б сторінку спочатку.
 */
function useKeptFocus(items: readonly RecordItem[]) {
  const root = useRef<HTMLUListElement>(null)
  const had = useRef<{ id: string; at: number }>(undefined)
  const ids = items.map(({ object, key }) => `${object} ${key}`)
  useLayoutEffect(() => {
    const last = had.current
    if (last === undefined || ids.includes(last.id)) return
    had.current = undefined
    if (document.activeElement !== document.body) return
    const links = root.current?.querySelectorAll<HTMLElement>("li > a") ?? []
    const next =
      links[Math.min(last.at, links.length - 1)] ??
      document.querySelector<HTMLElement>(
        ".simetra-frame-menu__sections a[aria-current], .simetra-frame-menu__sections a"
      )
    next?.focus({ preventScroll: true })
  })
  const rowProps = (at: number) => ({
    onFocus: () => void (had.current = { id: ids[at]!, at }),
    onBlur: () => void (had.current = undefined),
  })
  return { root, rowProps }
}

/**
 * The records the user opened last, for the home page, by {@link useRecentRecords}.
 * The place is there from the first frame, so nothing moves when the list comes.
 */
export function RecentRecords({ frame }: { frame: Frame }): ReactElement {
  const records = useRecentRecords(frame)
  const { root, rowProps } = useKeptFocus(records)
  const { message } = useTexts()
  const textOf = useTitleText()
  const id = useId()
  // До переліку «записів немає» було б неправдою.
  const known = useListKnown()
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
          { ref: root, className: "simetra-frame-recent__items" },
          records.map((item, at) => {
            const text = textOf(item.title)
            return createElement(
              "li",
              { key: `${item.object} ${item.key}`, ...rowProps(at) },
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
