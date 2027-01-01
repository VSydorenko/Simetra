import {
  defaultRangeExtractor,
  observeElementOffset,
  useVirtualizer,
  type Range,
  type Virtualizer,
} from "@tanstack/react-virtual"
import {
  createElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import type { RowView } from "simetra/data/react"
import { useReturnFocus } from "../return-focus"
import { createRowHeight, slotHeight } from "./row-height"
import { stripeBase } from "./row-stripe"

/** What the list needs of a row: a key that stays with it. */
export interface VirtualListRow {
  readonly key: string
}

export interface VirtualListProps<Row extends VirtualListRow = RowView> {
  /** `rows` of `useRows`, or any rows with a stable key. */
  rows: readonly Row[]
  /** Window only (`useRows`): the edges not reached show a loading slot. */
  atStart?: boolean
  atEnd?: boolean
  /** Window only (`useRows`): a new chain remounts the list. */
  chain?: number
  /** Window only (`useRows`): where a new chain is positioned. */
  target?: "start" | "end" | "keep"
  /**
   * `setVisibleRange` of `useRows`: indices into `rows`, inclusive. Rows that
   * are all here need none.
   */
  setVisibleRange?(range: { first: number; last: number }): void
  /** The content of a row slot; `removed` and `hidden` rows come too. */
  renderRow(row: Row, index: number): ReactNode
  /**
   * A header inside the scroll area: it keeps the top and scrolls sideways with
   * the rows. `height` includes it.
   */
  header?: ReactNode
  /**
   * The least width of the header and the rows, a CSS length; past the width of
   * the scroll area they scroll sideways. Without it they are as wide as it is.
   */
  contentWidth?: string
  /**
   * The scroll area is a Tab stop, so the arrow keys scroll rows that have
   * nothing to focus.
   */
  focusable?: boolean
  /** The `data-state` of a row slot (P4-D spec §5.5: on the `[data-row-key]` element). */
  rowState?(row: Row): string
  /**
   * Height of the scroll area, px, and the server-side viewport. CSS of the
   * host may stretch the area: the visible range reads the real height.
   */
  height: number
  /**
   * The least height the rows are drawn for, px. A host whose CSS stretches the
   * area gives it, so a tall window has its rows in the first frame.
   */
  drawnHeight?: number
  /** A CSS length the scroll area is never taller than: few rows leave no gap. */
  maxHeight?: string
}

const OVERSCAN = 6

const ROW = "var(--spacing-row)"
// Постійна висота слота: `removed` і `hidden` не рухають сусідів.
const SLOT = "simetra-virtual__slot"

const noopSubscribe = () => () => {}

/**
 * A virtualized list over the rows of `useRows` (`docs/architecture/page-hosts.md` «Віртуалізатор списку», spike 4 §6).
 *
 * An application sets the row height with the CSS variable `--spacing-row` on a
 * wrapper of its list (the theme gives 40px) and the look with that wrapper;
 * there is no property for either. Needs `simetra/ui/styles.css`: the slots have
 * no height without it.
 * All rows of one list have the same height. The list reads the height from the
 * page itself, so a change of the variable needs no render, and the first
 * visible row keeps its place (exactly so for a whole number of pixels).
 *
 * Every second slot has `data-stripe` for the look of the host. The stripe stays
 * with its row: rows that come or go above it do not move it.
 *
 * Slots are keyed by the row key and stand under one `translateY`. Rows added
 * or trimmed at the edges leave the first visible row in place, except while the
 * loading slot of the start edge is in view: then that slot keeps its place, and
 * the new rows push the others down. A new `chain` remounts the list at its
 * `target`. When scrolling takes the focused row out of the page, the focus moves
 * to the scroll area, so the scroll keys go on working.
 */
export function VirtualList<Row extends VirtualListRow = RowView>(
  props: VirtualListProps<Row>
): ReactNode {
  // Новий ланцюжок (перехід, нове сортування) монтує список наново з
  // `initialOffset` цілі: склад і прокрутка змінюються одним commit.
  // `keep` (оновлення) — без перемонтування, місце тримає `anchorTo`.
  const reset = useRef<{ chain: number; target: string } | null>(null)
  if (
    reset.current === null ||
    (props.chain !== undefined &&
      props.chain !== reset.current.chain &&
      props.target !== "keep")
  )
    reset.current = {
      chain: props.chain ?? 0,
      target: props.target ?? "start",
    }
  return createElement(Scroller<Row>, {
    ...props,
    key: reset.current.chain,
    startAt: reset.current.target,
  })
}

function Scroller<Row extends VirtualListRow>(
  props: VirtualListProps<Row> & { startAt: string }
) {
  const { rows, height, setVisibleRange } = props
  const before = props.atStart === false ? 1 : 0
  const after = props.atEnd === false ? 1 : 0
  const count = before + rows.length + after
  // Список, що гідратує серверний HTML, застосовує висоту рядка й звітує
  // діапазон лише після першої прокрутки (або одразу, коли гортати нічого): інакше число чи дочитування наступної
  // сторінки змінили б DOM без дії користувача. Клієнтський монтаж робить це
  // одразу. Серверний знімок `useSyncExternalStore` читається лише під час
  // гідратації, тож `hydrating` визначає екземпляр, а не сторінку; значення
  // фіксується початковим станом, бо після гідратації знімок стає клієнтським.
  const hydrating = useSyncExternalStore(
    noopSubscribe,
    () => false,
    () => true
  )
  const [rowHeights] = useState(() => createRowHeight(!hydrating))
  const applied = useSyncExternalStore(
    rowHeights.subscribe,
    rowHeights.read,
    rowHeights.read
  )
  const active = applied.active
  const rowHeight = applied.height
  // Нова висота — нова функція ключа: `estimateSize` не входить у залежності
  // розкладки віртуалізатора, а `getItemKey` входить, і лише він перераховує
  // розкладку в тому самому рендері.
  const keyAt = useCallback(
    (i: number) =>
      i < before
        ? "@before"
        : i < before + rows.length
          ? String(rows[i - before]!.key)
          : "@after",
    [rows, before, rowHeight]
  )
  // Рядки й основу пам'ятаємо лише з кадру, який став на екран: покинутий
  // рендер залишив би основу рядків, яких людина не бачила.
  const striped = useRef({ rows, base: 0 })
  const base = stripeBase(striped.current.rows, rows, striped.current.base)
  useLayoutEffect(() => {
    striped.current = { rows, base }
  }, [rows, base])
  const el = useRef<HTMLDivElement | null>(null)
  // Звіряє число зі справжньою висотою слота. Слоти однакові, тож годиться
  // будь-який.
  const see = useCallback(
    (list: Virtualizer<HTMLDivElement, Element>) => {
      const node = el.current
      const slot = node?.querySelector("[data-index]")
      const next = slot ? slotHeight(slot) : undefined
      if (!node || next === undefined) return
      const before = rowHeights.see(next)
      if (before === undefined) return
      // Розкладка вже нова, а прокрутка стара: перший видимий рядок вертається
      // на своє місце. Рядок, від якого видно менше пікселя, першим не є.
      const offset = list.scrollOffset ?? 0
      const row = Math.floor((offset + 1) / before)
      const hidden = Math.min(offset - row * before, next - 1)
      node.scrollTop = row * next + hidden
      // Подія прокрутки прийде лише наступним кадром, а діапазон рахується
      // зараз.
      list.scrollOffset = node.scrollTop
    },
    [rowHeights]
  )
  // Найменший діапазон — один для сервера, гідратації й клієнтського монтажу:
  // замір нижчої області рядків не прибирає, і повернення до списку показує той
  // самий склад, що й перший вхід.
  const drawnHeight = props.drawnHeight ?? 0
  const rangeExtractor = useCallback(
    (range: Range) =>
      defaultRangeExtractor({
        ...range,
        endIndex: Math.min(
          Math.max(
            range.endIndex,
            range.startIndex + Math.ceil(drawnHeight / rowHeight) - 1
          ),
          range.count - 1
        ),
      }),
    [drawnHeight, rowHeight]
  )
  const startAt = props.startAt
  const initial =
    startAt === "end" ? Math.max(0, count * rowHeight - height) : 0
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => el.current,
    estimateSize: () => rowHeight,
    getItemKey: keyAt,
    overscan: OVERSCAN,
    rangeExtractor,
    // Рендер після прокрутки синхронний: асинхронний дав би порожню смугу.
    useFlushSync: true,
    // SSR і перший клієнтський рендер: той самий прямокутник — той самий
    // діапазон рядків, без зміни DOM після гідратації.
    initialRect: { width: 1000, height },
    initialOffset: initial,
    // Нижчі рядки коротшають вміст, і браузер біля кінця сам обрізає прокрутку,
    // а її подія йде раніше за спостерігач розміру. Тож висота звіряється до
    // того, як віртуалізатор дістане обрізане місце: інакше перший видимий
    // рядок рахувався б від нього.
    observeElementOffset: (list, report) =>
      observeElementOffset(list, (_offset, isScrolling) => {
        see(list)
        // Схована область має нульову прокрутку. Відкладений звіт про кінець
        // прокрутки приходить і тоді, а місце списку лишається тим самим.
        const node = list.scrollElement
        report(
          node && node.clientHeight > 0
            ? node.scrollTop
            : (list.scrollOffset ?? 0),
          isScrolling
        )
      }),
    // Якір читання за ключем на prepend і обрізання країв.
    anchorTo: "end",
  })
  const placed = useRef(false)
  const setEl = useCallback(
    (node: HTMLDivElement | null) => {
      el.current = node
      if (node === null || placed.current) return
      placed.current = true
      // Новий ланцюжок: позиція цілі — до першого малювання. Зсув бере
      // справжню розкладку, бо `initialOffset` пораховано за запасною висотою.
      if (startAt === "end") {
        node.scrollTop = node.scrollHeight - node.clientHeight
        virtualizer.scrollOffset = node.scrollTop
      }
    },
    [startAt, virtualizer]
  )
  const items = virtualizer.getVirtualItems()

  // Видимий діапазон — індекси в `rows` (без слотів країв).
  const offset = virtualizer.scrollOffset ?? initial
  // Область буває вища за `height`: за тим числом останній рядок видимим не
  // став би, і наступна сторінка не дочитувалась би. Схована має нуль.
  const visible = virtualizer.scrollRect?.height || height
  let first: number | undefined
  let last: number | undefined
  for (const it of items) {
    if (it.end <= offset || it.start >= offset + visible) continue
    const i = it.index - before
    if (i < 0 || i >= rows.length) continue
    first ??= i
    last = i
  }
  useEffect(() => {
    if (active && first !== undefined && last !== undefined)
      setVisibleRange?.({ first, last })
  }, [setVisibleRange, first, last, active])

  // Висота слота, загальна висота й зсув — вирази CSS від змінної, тож
  // серверний HTML правильний за будь-якої щільності. `held` — корекція, яку
  // віртуалізатор ще не може записати в прокрутку (дотик на iOS, відскік за
  // край): він віддає рядки зсунутими на неї, і зсув за індексом її губив би.
  const start = items[0]?.start ?? 0
  const held = Math.round((items[0]?.index ?? 0) * rowHeight - start)
  const rowsOf = (n: number) =>
    `calc(${n} * ${ROW}${held === 0 ? "" : ` - ${held}px`})`
  // Зміну змінної без рендеру ловить спостерігач загальної висоти: цей елемент
  // стоїть завжди, а слот зміна висоти сама може прибрати.
  const sizer = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    if (sizer.current === null || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => see(virtualizer))
    observer.observe(sizer.current)
    return () => observer.disconnect()
  }, [see, virtualizer])
  // Перше число — до малювання. У схованій області слотів немає, а показана
  // дістає їх уже після спостерігача, тож поява слотів — теж привід звірити.
  const hasSlots = items.length > 0
  // Прокрутка виносить рядок із фокусом за вікно: фокус переходить на саму
  // область, і клавіші прокрутки діють далі. Рядок, якого немає вже в даних, —
  // справа хоста: він знає сусідів.
  const onFocus = useReturnFocus((focused) => {
    const key = focused.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey
    const kept = rows.some((row) => String(row.key) === key)
    const left = !items.some((it) => String(it.key) === key)
    return () => (kept && left ? [el.current] : [])
  })
  useLayoutEffect(() => {
    if (hasSlots) see(virtualizer)
  }, [see, virtualizer, hasSlots])
  // Гідратований список чекає першої прокрутки, а без чого гортати вона не
  // прийде: рядків менше за область, і наступна сторінка не дочиталась би.
  useLayoutEffect(() => {
    const node = el.current
    if (active || node === null || node.clientHeight === 0) return
    if (node.scrollHeight <= node.clientHeight) rowHeights.activate()
  }, [active, visible, count, rowHeights])

  return createElement(
    "div",
    {
      ref: setEl,
      "data-scroll": "list",
      className: "simetra-virtual",
      style: { height, maxHeight: props.maxHeight },
      // Типово поза порядком Tab: лише ціль для фокусу рядка, який пішов за
      // вікно.
      tabIndex: props.focusable === true ? 0 : -1,
      onFocus,
      onScroll: active ? undefined : rowHeights.activate,
    },
    // Липка шапка стоїть у потоці перед рядками, тож рядок на місці прокрутки
    // `s` видно одразу під нею, і лік віртуалізатора той самий, що без неї.
    props.header === undefined
      ? null
      : createElement(
          "div",
          {
            className: "simetra-virtual__header",
            style: { minWidth: props.contentWidth },
          },
          props.header
        ),
    createElement(
      "div",
      {
        className: "simetra-virtual__rows",
        style: { height: rowsOf(count), minWidth: props.contentWidth },
        ref: sizer,
      },
      // Рядки в потоці під одним зсувом: положення кожного дає CSS від
      // змінної, тож нова висота рухає їх без рендеру.
      createElement(
        "div",
        {
          className: "simetra-virtual__lift",
          style: { transform: `translateY(${rowsOf(items[0]?.index ?? 0)})` },
        },
        items.map((it) => {
          const i = it.index - before
          if (i < 0 || i >= rows.length)
            return createElement("div", {
              key: it.key,
              "data-index": it.index,
              "data-loading": i < 0 ? "before" : "after",
              className: SLOT,
            })
          const row = rows[i]!
          return createElement(
            "div",
            {
              key: it.key,
              "data-index": it.index,
              "data-row-key": String(row.key),
              "data-state": props.rowState?.(row),
              "data-stripe": (base + i) % 2 === 1 ? "" : undefined,
              className: SLOT,
            },
            props.renderRow(row, i)
          )
        })
      )
    )
  )
}
