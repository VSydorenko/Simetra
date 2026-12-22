import {
  observeElementOffset,
  useVirtualizer,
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
  type CSSProperties,
  type ReactNode,
} from "react"
import type { RowView } from "simetra/data/react"
import { ROW_HEIGHT, ROW_SLOT } from "./geometry"
import { createRowHeight, slotHeight } from "./row-height"

export interface VirtualListProps {
  /** `rows` of `useRows`. */
  rows: readonly RowView[]
  /** Window only (`useRows`): the edges not reached show a loading slot. */
  atStart?: boolean
  atEnd?: boolean
  /** Window only (`useRows`): a new chain remounts the list. */
  chain?: number
  /** Window only (`useRows`): where a new chain is positioned. */
  target?: "start" | "end" | "keep"
  /** `setVisibleRange` of `useRows`: indices into `rows`, inclusive. */
  setVisibleRange(range: { first: number; last: number }): void
  /** The content of a row slot; `removed` and `hidden` rows come too. */
  renderRow(row: RowView, index: number): ReactNode
  /** The `data-state` of a row slot (P4-D spec §5.5: on the `[data-row-key]` element). */
  rowState?(row: RowView): string
  /** Variable height: slots are measured and the first visible row is anchored. */
  measure?: boolean
  /** Visible height of the scroll area, px; also the server-side viewport. */
  height: number
}

const OVERSCAN = 6

const noopSubscribe = () => () => {}

interface Anchor {
  key: string
  top: number
}

function readAnchor(node: HTMLElement | null): Anchor | null {
  if (node === null) return null
  const port = node.getBoundingClientRect().top
  for (const row of node.querySelectorAll<HTMLElement>("[data-row-key]")) {
    const rect = row.getBoundingClientRect()
    if (rect.bottom > port + 1)
      return { key: row.getAttribute("data-row-key")!, top: rect.top - port }
  }
  return null
}

function readRowTop(node: HTMLElement, key: string): number | null {
  for (const row of node.querySelectorAll<HTMLElement>("[data-row-key]")) {
    if (row.getAttribute("data-row-key") === key)
      return row.getBoundingClientRect().top - node.getBoundingClientRect().top
  }
  return null
}

/**
 * A virtualized list over the rows of `useRows` (`docs/architecture/page-hosts.md` «Віртуалізатор списку», spike 4 §6).
 *
 * An application sets the row height with the CSS variable `--spacing-row` on a
 * wrapper of its list (the theme gives 40px, also the value without a
 * stylesheet) and the look with that wrapper; there is no property for either.
 * All rows of one list have the same height. The list reads the height from the
 * page itself, so a change of the variable needs no render, and the first
 * visible row keeps its place (exactly so for a whole number of pixels).
 *
 * Slots are keyed by the row key and stand under one `translateY`; the
 * virtualizer's own scroll compensation of a grown row is off, the first
 * visible row is anchored in a layout effect instead (one frame, no shift).
 * A new `chain` remounts the list at its `target`.
 */
export function VirtualList(props: VirtualListProps): ReactNode {
  // Новий ланцюжок (перехід, нове сортування) монтує список наново з
  // `initialOffset` цілі: склад і прокрутка змінюються одним commit.
  // `keep` (оновлення) — без перемонтування, місце тримає якір.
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
  return createElement(Scroller, {
    ...props,
    key: reset.current.chain,
    startAt: reset.current.target,
  })
}

function Scroller(props: VirtualListProps & { startAt: string }) {
  const { rows, height, measure = false, setVisibleRange } = props
  const before = props.atStart === false ? 1 : 0
  const after = props.atEnd === false ? 1 : 0
  const count = before + rows.length + after
  // Список, що гідратує серверний HTML, застосовує висоту рядка й звітує
  // діапазон лише після першої прокрутки: інакше число чи дочитування наступної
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
  const rowHeight = measure ? ROW_HEIGHT : applied.height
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
  const el = useRef<HTMLDivElement | null>(null)
  // Звіряє число зі справжньою висотою слота. Слоти однакові, тож годиться
  // будь-який.
  const see = useCallback(
    (list: Virtualizer<HTMLDivElement, Element>) => {
      const node = el.current
      const slot = measure ? null : node?.querySelector("[data-index]")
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
    [rowHeights, measure]
  )
  const startAt = props.startAt
  const initial =
    startAt === "end" ? Math.max(0, count * rowHeight - height) : 0
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => el.current,
    estimateSize: () => rowHeight,
    // Типовий вимір без `entry` віддає кешований розмір, тож повторний вимір
    // у layout-ефекті нічого б не змінив: розмір слота читається з розкладки.
    measureElement: (node, entry) =>
      Math.round(
        entry?.borderBoxSize[0]?.blockSize ??
          node.getBoundingClientRect().height
      ),
    getItemKey: keyAt,
    overscan: OVERSCAN,
    // Рендер після прокрутки синхронний: асинхронний дав би порожню смугу.
    useFlushSync: true,
    // SSR і перший клієнтський рендер: той самий прямокутник — той самий
    // діапазон рядків, без зміни DOM після гідратації.
    initialRect: { width: 1000, height },
    initialOffset: initial,
    // Нижчі рядки коротшають вміст, і браузер біля кінця сам обрізає прокрутку,
    // а її подія йде раніше за спостерігач розміру. Тож висота звіряється до
    // того, як віртуалізатор дістане обрізане місце: інакше якір рахувався б
    // від нього.
    observeElementOffset: (list, report) =>
      observeElementOffset(list, (_offset, isScrolling) => {
        see(list)
        report(list.scrollElement?.scrollTop ?? 0, isScrolling)
      }),
    // Якір читання за ключем на prepend і обрізання країв.
    anchorTo: "end",
  })
  // Ріст рядка над видимими віртуалізатор компенсує з ResizeObserver, на
  // кадр пізніше за зміну вмісту, а разом із власним якорем нижче — удруге.
  // Компенсацію робить лише власний якір, синхронно. Це властивість
  // екземпляра, не опція: передана як опція, вона мовчки ігнорується.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false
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

  // Якір читання: перший видимий рядок і його відступ від верху області —
  // під час рендеру (DOM ще попередній); після commit прокрутка повертає
  // його на те саме місце в тому самому кадрі. Покриває зміну вмісту й
  // виміру рядків над видимими.
  const anchor = useRef<Anchor | null>(null)
  anchor.current = measure ? readAnchor(el.current) : null
  useLayoutEffect(() => {
    const a = anchor.current
    const node = el.current
    if (a === null || node === null) return
    // Вимір у тому самому commit, що змінив вміст: корекція йде до
    // малювання, а не з ResizeObserver після нього (інакше один кадр зі
    // зсувом видимих).
    for (const slot of node.querySelectorAll<HTMLElement>("[data-index]"))
      virtualizer.measureElement(slot)
    const top = readRowTop(node, a.key)
    if (top === null) return
    const delta = top - a.top
    if (Math.abs(delta) >= 0.5) node.scrollTop += delta
  })

  // Видимий діапазон — індекси в `rows` (без слотів країв).
  const offset = virtualizer.scrollOffset ?? initial
  let first: number | undefined
  let last: number | undefined
  for (const it of items) {
    if (it.end <= offset || it.start >= offset + height) continue
    const i = it.index - before
    if (i < 0 || i >= rows.length) continue
    first ??= i
    last = i
  }
  useEffect(() => {
    if (active && first !== undefined && last !== undefined)
      setVisibleRange({ first, last })
  }, [setVisibleRange, first, last, active])

  // Висота слота, загальна висота й зсув — вирази CSS від змінної, тож
  // серверний HTML правильний за будь-якої щільності. `held` — корекція, яку
  // віртуалізатор ще не може записати в прокрутку (дотик на iOS, відскік за
  // край): він віддає рядки зсунутими на неї, і зсув за індексом її губив би.
  const start = items[0]?.start ?? 0
  const held = Math.round((items[0]?.index ?? 0) * rowHeight - start)
  const rowsOf = (n: number) =>
    `calc(${n} * ${ROW_SLOT}${held === 0 ? "" : ` - ${held}px`})`
  const lift: CSSProperties = {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    transform: `translateY(${measure ? `${start}px` : rowsOf(items[0]?.index ?? 0)})`,
  }
  const slotStyle: CSSProperties | undefined = measure
    ? undefined
    : // Постійна висота: `removed` і `hidden` не рухають сусідів.
      { height: ROW_SLOT, overflow: "hidden" }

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
  useLayoutEffect(() => {
    if (hasSlots) see(virtualizer)
  }, [see, virtualizer, hasSlots])

  return createElement(
    "div",
    {
      ref: setEl,
      "data-scroll": "list",
      style: { height, overflowY: "auto", overflowAnchor: "none" },
      onScroll: active ? undefined : rowHeights.activate,
    },
    createElement(
      "div",
      {
        style: {
          height: measure ? virtualizer.getTotalSize() : rowsOf(count),
          position: "relative",
        },
        ref: sizer,
      },
      // Рядки в потоці під одним зсувом: вимір висоти не рухає вже
      // намальованих рядків, лише наступні й загальну висоту.
      createElement(
        "div",
        { style: lift },
        items.map((it) => {
          const i = it.index - before
          const ref = measure ? virtualizer.measureElement : undefined
          if (i < 0 || i >= rows.length)
            return createElement("div", {
              key: it.key,
              ref,
              "data-index": it.index,
              "data-loading": i < 0 ? "before" : "after",
              style: slotStyle,
            })
          const row = rows[i]!
          return createElement(
            "div",
            {
              key: it.key,
              ref,
              "data-index": it.index,
              "data-row-key": String(row.key),
              "data-state": props.rowState?.(row),
              style: slotStyle,
            },
            props.renderRow(row, i)
          )
        })
      )
    )
  )
}
