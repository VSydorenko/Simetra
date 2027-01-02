// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import type { RowView } from "simetra/data/react"
import { installStyles } from "../../__tests__/stylesheet"
import { VirtualList, type VirtualListProps } from "../virtual-list"

// jsdom не має розкладки: прокрутка й розміри області підміняються, а рядки
// стоять там, де їх ставить CSS (`painted` нижче).
const VIEW = 160
const scrollTops = new WeakMap<Element, number>()

// Прокрутка має справжні межі: загальна висота — вираз CSS, а jsdom рахує і
// `calc()`, і змінну з обгортки.
const cssHeight = (node: Element) =>
  Number.parseFloat(getComputedStyle(node).height)
const maxScroll = (node: Element) =>
  Math.max(0, node.scrollHeight - node.clientHeight)

const keyAt = (i: number) => `r${i}`

beforeAll(() => installStyles("simetra-virtual"))
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    get(this: Element) {
      // Схована область розкладки не має: браузер віддає нуль, а місце пам'ятає.
      return this.closest<HTMLElement>("[hidden]") === null
        ? (scrollTops.get(this) ?? 0)
        : 0
    },
    set(this: Element, v: number) {
      scrollTops.set(this, Math.min(Math.max(0, v), maxScroll(this)))
    },
  })
  // Розмір області читає `getRect` віртуалізатора.
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: Element) {
      return this.hasAttribute("data-scroll") &&
        this.closest<HTMLElement>("[hidden]") === null
        ? cssHeight(this)
        : 0
    },
  })
  // Без `scrollHeight` віртуалізатор бачить «надпрокрутку» і не пише корекцію.
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: Element) {
      return this.hasAttribute("data-scroll")
        ? cssHeight(this.firstElementChild!)
        : 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 1000,
  })
})

afterEach(cleanup)

function makeRows(n: number): RowView[] {
  return Array.from({ length: n }, (_, i) => ({
    key: keyAt(i),
    version: 1,
    values: { name: `n${i}` },
    state: "synced" as const,
    stale: false as const,
    staleFields: [],
    fields: {},
  }))
}

function props(
  rows: RowView[],
  extra: Partial<VirtualListProps> = {}
): VirtualListProps {
  return {
    rows,
    height: VIEW,
    setVisibleRange: () => {},
    renderRow: (row) => createElement("span", null, String(row.key)),
    ...extra,
  }
}

const slotKeys = (c: HTMLElement) =>
  [...c.querySelectorAll("[data-row-key]")].map((e) =>
    e.getAttribute("data-row-key")
  )

describe("VirtualList", () => {
  it("keeps a header in the scroll area above the rows and takes any rows with a key", () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      key: `r${i}`,
      text: `t${i}`,
    }))
    const { container } = render(
      createElement(VirtualList<(typeof rows)[number]>, {
        rows,
        height: VIEW,
        renderRow: (row) => createElement("span", null, row.text),
        header: createElement("b", null, "head"),
        focusable: true,
      })
    )
    const area = container.querySelector("[data-scroll]")!
    expect(area.getAttribute("tabindex")).toBe("0")
    expect([...area.children].map((e) => e.className)).toEqual([
      "simetra-virtual__header",
      "simetra-virtual__rows",
    ])
    expect(area.firstElementChild!.textContent).toBe("head")
    expect(slotKeys(container)[0]).toBe("r0")
    expect(area.querySelector("[data-row-key=r0]")!.textContent).toBe("t0")
  })

  it("without a header the scroll area holds the rows only and is no Tab stop", () => {
    const { container } = render(
      createElement(VirtualList, props(makeRows(100)))
    )
    const area = container.querySelector("[data-scroll]")!
    expect(area.getAttribute("tabindex")).toBe("-1")
    expect([...area.children].map((e) => e.className)).toEqual([
      "simetra-virtual__rows",
    ])
  })

  it("renders the visible rows with overscan and keys slots by row key", () => {
    const { container } = render(
      createElement(VirtualList, props(makeRows(100)))
    )
    const keys = slotKeys(container)
    expect(keys[0]).toBe("r0")
    // 160px / 40px = 4 видимих + запас
    expect(keys.length).toBeGreaterThanOrEqual(4)
    expect(keys.length).toBeLessThan(20)
  })

  it("server render gives the same range as the first client render", () => {
    const html = renderToString(
      createElement(VirtualList, props(makeRows(100)))
    )
    const serverKeys = [...html.matchAll(/data-row-key="([^"]+)"/g)].map(
      (m) => m[1]
    )
    const { container } = render(
      createElement(VirtualList, props(makeRows(100)))
    )
    expect(slotKeys(container)).toEqual(serverKeys)
    expect(serverKeys.length).toBeGreaterThan(0)
  })

  it("a removed row keeps a slot of the same height", () => {
    const rows = makeRows(10)
    rows[1] = { key: "r1", state: "removed" }
    const { container } = render(createElement(VirtualList, props(rows)))
    const slots = [...container.querySelectorAll<HTMLElement>("[data-row-key]")]
    expect(getComputedStyle(slots[1]!).height).toBe("40px")
    expect(getComputedStyle(slots[0]!).height).toBe("40px")
  })

  it("shows loading slots on the edges not reached", () => {
    const { container } = render(
      createElement(
        VirtualList,
        props(makeRows(3), {
          atStart: false,
          atEnd: false,
        })
      )
    )
    expect(container.querySelector('[data-loading="before"]')).not.toBeNull()
    expect(container.querySelector('[data-loading="after"]')).not.toBeNull()
  })

  it("remounts by chain and starts at the end for target end", () => {
    const ui = (chain: number, target: "start" | "end" | "keep") =>
      createElement(VirtualList, props(makeRows(100), { chain, target }))
    const { container, rerender } = render(ui(1, "start"))
    const first = container.querySelector("[data-scroll]")
    rerender(ui(1, "start"))
    expect(container.querySelector("[data-scroll]")).toBe(first)
    rerender(ui(2, "keep"))
    expect(container.querySelector("[data-scroll]")).toBe(first)
    rerender(ui(3, "end"))
    expect(container.querySelector("[data-scroll]")).not.toBe(first)
    expect(slotKeys(container).at(-1)).toBe("r99")
  })

  it("a row keeps its stripe when rows come or go above it; a new chain starts anew", () => {
    const rows = makeRows(100)
    const ui = (
      from: number,
      chain = 0,
      extra: Partial<VirtualListProps> = {}
    ) =>
      createElement(
        VirtualList,
        props(rows.slice(from), { chain, atStart: false, ...extra })
      )
    const { container, rerender } = render(ui(11))
    /** Номери рядків за ключем, а не місце: воно саме й міняється. */
    const striped = () =>
      [...container.querySelectorAll<HTMLElement>("[data-stripe]")].map(
        (slot) => Number(slot.dataset.rowKey?.slice(1))
      )
    const even = (numbers: number[]) => numbers.every((n) => n % 2 === 0)
    expect(striped()[0]).toBe(12)
    expect(even(striped())).toBe(true)
    for (const from of [10, 7, 8, 9]) {
      rerender(ui(from))
      expect(striped().length).toBeGreaterThan(2)
      expect(even(striped())).toBe(true)
    }
    // Оновлення на місці лишає смугу, інший ланцюг починає з нуля.
    rerender(ui(8, 1, { target: "keep" }))
    expect(even(striped())).toBe(true)
    rerender(ui(8, 2, { target: "start" }))
    expect(striped()[0]).toBe(9)
    // Слот завантаження — не рядок.
    expect(
      container.querySelector("[data-loading]")!.hasAttribute("data-stripe")
    ).toBe(false)
  })

  it("the server draws the stripes the first client frame has", () => {
    const ui = createElement(VirtualList, props(makeRows(20)))
    const host = document.createElement("div")
    host.innerHTML = renderToString(ui)
    const striped = (at: Element) =>
      [...at.querySelectorAll<HTMLElement>("[data-stripe]")].map(
        (slot) => slot.dataset.rowKey
      )
    expect(striped(host).slice(0, 2)).toEqual(["r1", "r3"])
    expect(striped(render(ui).container)).toEqual(striped(host))
  })

  it("a client-only mount reports the visible range at once", () => {
    const setVisibleRange = vi.fn()
    render(
      createElement(VirtualList, props(makeRows(100), { setVisibleRange }))
    )
    expect(setVisibleRange).toHaveBeenCalledWith({ first: 0, last: 3 })
  })

  // Спека якості клієнта §5.3: після гідратації — жодної мутації рядків.
  it("an area lower than the drawn height keeps the rows of the server; a client mount has the same", () => {
    const ui = createElement(
      VirtualList,
      props(makeRows(100), { drawnHeight: 1200 })
    )
    const host = document.createElement("div")
    host.innerHTML = renderToString(ui)
    document.body.append(host)
    const keys = () =>
      [...host.querySelectorAll<HTMLElement>("[data-row-key]")].map(
        (slot) => slot.dataset.rowKey
      )
    const fromServer = keys()
    expect(fromServer).toHaveLength(36)
    let root!: Root
    act(() => {
      root = hydrateRoot(host, ui)
    })
    expect(keys()).toEqual(fromServer)
    expect(slotKeys(render(ui).container)).toEqual(fromServer)
    act(() => root.unmount())
    host.remove()
  })

  // Прокрутки не буде, тож і наступної сторінки список не дочитав би ніколи.
  it("a hydrated list with nothing to scroll reports the range at once", () => {
    const setVisibleRange = vi.fn()
    const ui = createElement(
      VirtualList,
      props(makeRows(2), { setVisibleRange, atEnd: false })
    )
    const host = document.createElement("div")
    host.innerHTML = renderToString(ui)
    document.body.append(host)
    let root!: Root
    act(() => {
      root = hydrateRoot(host, ui)
    })
    expect(setVisibleRange).toHaveBeenCalledWith({ first: 0, last: 1 })
    act(() => root.unmount())
    host.remove()
  })

  it("a hydrated mount reports the range only after the first scroll; lists are independent", () => {
    const hydrated = vi.fn()
    const mounted = vi.fn()
    const html = renderToString(
      createElement(VirtualList, props(makeRows(100)))
    )
    const host = document.createElement("div")
    host.innerHTML = html
    document.body.append(host)
    let root!: Root
    act(() => {
      root = hydrateRoot(
        host,
        createElement(
          VirtualList,
          props(makeRows(100), { setVisibleRange: hydrated })
        )
      )
    })
    expect(hydrated).not.toHaveBeenCalled()
    // Другий список, змонтований на клієнті, від першого не залежить.
    const other = render(
      createElement(
        VirtualList,
        props(makeRows(100), { setVisibleRange: mounted })
      )
    )
    expect(mounted).toHaveBeenCalledWith({ first: 0, last: 3 })
    expect(hydrated).not.toHaveBeenCalled()
    act(() => {
      fireEvent.scroll(host.querySelector<HTMLElement>("[data-scroll]")!)
    })
    expect(hydrated).toHaveBeenCalledWith({ first: 0, last: 3 })
    act(() => root.unmount())
    other.unmount()
    host.remove()
  })
})

/*
 * Висота рядка живе в CSS-змінній обгортки. Розкладку тут рахує `painted` з
 * того, що стоїть у DOM (індекс у зсуві, порядок слотів, справжня висота слота),
 * а не з чисел віртуалізатора: розбіжність числа й CSS видно як порожню смугу.
 */
describe("VirtualList — висота рядка з --spacing-row", () => {
  // jsdom не має ResizeObserver. Заглушка звітує лише про елементи, які справді
  // спостерігаються й стоять у документі, як браузер.
  const observers = new Set<{ cb: () => void; seen: Set<Element> }>()
  class FakeObserver {
    readonly own: { cb: () => void; seen: Set<Element> }
    constructor(cb: ResizeObserverCallback) {
      this.own = {
        cb: () => cb([], this as unknown as ResizeObserver),
        seen: new Set(),
      }
      observers.add(this.own)
    }
    observe(node: Element) {
      this.own.seen.add(node)
    }
    unobserve(node: Element) {
      this.own.seen.delete(node)
    }
    disconnect() {
      this.own.seen.clear()
    }
  }
  const heightChanged = () => {
    let told = 0
    for (const { cb, seen } of observers)
      if (
        [...seen].some(
          (n) => n.isConnected && n.parentElement?.hasAttribute("data-scroll")
        )
      ) {
        told++
        cb()
      }
    return told
  }

  const roots: { unmount(): void; host: HTMLElement }[] = []
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", FakeObserver)
  })
  afterEach(() => {
    for (const { unmount, host } of roots.splice(0)) {
      act(unmount)
      host.remove()
    }
    observers.clear()
    vi.unstubAllGlobals()
  })

  const wrapper = (height: string) => {
    const host = document.createElement("div")
    host.style.setProperty("--spacing-row", height)
    document.body.append(host)
    return host
  }
  const mount = (height: string, ui: ReactNode) => {
    const host = wrapper(height)
    const view = render(ui, { container: host })
    roots.push({ unmount: view.unmount, host })
    return host
  }
  const hydrate = (height: string, ui: ReactNode) => {
    const host = wrapper(height)
    host.innerHTML = renderToString(ui)
    const html = host.innerHTML
    let root!: Root
    act(() => {
      root = hydrateRoot(host, ui)
    })
    roots.push({ unmount: () => root.unmount(), host })
    return { host, html }
  }
  const scroller = (host: Element) =>
    host.querySelector<HTMLElement>("[data-scroll]")!
  const scrollTo = (host: Element, top: number) =>
    act(() => {
      scroller(host).scrollTop = top
      fireEvent.scroll(scroller(host))
    })

  function painted(host: Element) {
    const slots = [...host.querySelectorAll<HTMLElement>("[data-index]")]
    const row = cssHeight(slots[0]!)
    const lift = slots[0]!.parentElement!.style.transform
    const [, index, held] =
      /^translateY\(calc\((\d+) \* var\(--spacing-row\)(?: - (-?\d+)px)?\)\)$/.exec(
        lift
      )!
    const start =
      Number(index) * row -
      Number(held ?? 0) -
      (scrollTops.get(scroller(host)) ?? 0)
    return slots.map((slot, i) => ({
      key: slot.getAttribute("data-row-key"),
      top: start + i * row,
      bottom: start + (i + 1) * row,
    }))
  }
  const topOfKey = (host: Element, k: string) =>
    painted(host).find((r) => r.key === k)?.top
  const expectCovered = (host: Element) => {
    const rows = painted(host)
    expect(rows[0]!.top).toBeLessThanOrEqual(0)
    expect(rows.at(-1)!.bottom).toBeGreaterThanOrEqual(
      cssHeight(scroller(host))
    )
  }

  // Рядки й колбек сталі: зміна висоти має дійти без рендеру застосунку.
  const many = makeRows(1000)

  it.each([
    [40, 34, 18],
    [40, 48, 13],
    [48, 34, 18],
    [40, 34.4, 18],
  ])(
    "зміна %d → %d без рендеру React тримає перший видимий рядок і вкриває область",
    (from, to, visible) => {
      const setVisibleRange = vi.fn()
      const host = mount(
        `${from}px`,
        createElement(
          VirtualList,
          props(many, { height: 600, setVisibleRange })
        )
      )
      const first = host.querySelector("[data-index]")!
      scrollTo(host, 500 * from + 10)
      // Слот, з якого читали висоту спершу, уже прокручено геть.
      expect(first.isConnected).toBe(false)
      expect(topOfKey(host, "r500")).toBeCloseTo(-10)
      setVisibleRange.mockClear()

      host.style.setProperty("--spacing-row", `${to}px`)
      let told = 0
      act(() => {
        told = heightChanged()
      })
      expect(told).toBe(1)
      expect(topOfKey(host, "r500")).toBeCloseTo(-10)
      expectCovered(host)
      expect(setVisibleRange.mock.lastCall).toEqual([
        { first: 500, last: 500 + visible - 1 },
      ])
      expect(cssHeight(scroller(host).firstElementChild!)).toBeCloseTo(
        1000 * to
      )
    }
  )

  it.each([
    [40, 34],
    [48, 40],
  ])(
    "біля кінця %d → %d: браузер обрізає прокрутку раніше за спостерігач, рядок лишається на місці",
    (from, to) => {
      const setVisibleRange = vi.fn()
      const host = mount(
        `${from}px`,
        createElement(
          VirtualList,
          props(makeRows(100), { height: 600, setVisibleRange })
        )
      )
      scrollTo(host, 80 * from)
      expect(topOfKey(host, "r80")).toBe(0)
      host.style.setProperty("--spacing-row", `${to}px`)
      const clamped = maxScroll(scroller(host))
      expect(clamped).toBeLessThan(80 * from)
      // Порядок браузера: обрізання, подія прокрутки, лише тоді спостерігач.
      scrollTo(host, clamped)
      expect(topOfKey(host, "r80")).toBe(0)
      act(() => void heightChanged())
      expect(topOfKey(host, "r80")).toBe(0)
      expectCovered(host)
      expect(setVisibleRange.mock.lastCall![0]).toMatchObject({ first: 80 })
    }
  )

  // Інакше список-сторінка на високому вікні не дочитав би наступної сторінки.
  it("CSS розтягнув область: у кінці видимим є останній рядок", () => {
    const setVisibleRange = vi.fn()
    const style = document.createElement("style")
    style.textContent = "[data-scroll] { height: 900px !important; }"
    document.head.append(style)
    try {
      const host = mount(
        "40px",
        createElement(
          VirtualList,
          props(makeRows(100), { height: 600, setVisibleRange })
        )
      )
      scrollTo(host, 100 * 40)
      expect(scroller(host).scrollTop).toBe(100 * 40 - 900)
      expect(setVisibleRange.mock.lastCall![0]).toMatchObject({ last: 99 })
    } finally {
      style.remove()
    }
  })

  it("висота змінилась, поки список сховано: показаний стоїть на тому самому рядку", () => {
    const host = mount("40px", createElement(VirtualList, props(many)))
    scrollTo(host, 500 * 40)
    const resized = () =>
      act(() => {
        // Спостерігач висоти спрацьовує раніше, ніж область дістане рядки.
        heightChanged()
        for (const { cb } of observers) cb()
      })
    host.hidden = true
    resized()
    expect(host.querySelector("[data-index]")).toBeNull()
    host.style.setProperty("--spacing-row", "34px")
    host.hidden = false
    resized()
    expect(topOfKey(host, "r500")).toBe(0)
    expectCovered(host)
  })

  it("список, схований одразу після прокрутки, вертається на те саме місце", () => {
    vi.useFakeTimers()
    try {
      const host = mount("40px", createElement(VirtualList, props(many)))
      const resized = () =>
        act(() => {
          heightChanged()
          for (const { cb } of observers) cb()
        })
      scrollTo(host, 500 * 40)
      host.hidden = true
      resized()
      expect(scroller(host).scrollTop).toBe(0)
      // Звіт про кінець прокрутки приходить уже схованому списку.
      act(() => void vi.advanceTimersByTime(1000))
      host.hidden = false
      resized()
      expect(topOfKey(host, "r500")).toBe(0)
      expectCovered(host)
    } finally {
      vi.useRealTimers()
    }
  })

  it("рядок, схований майже цілком, після зменшення висоти лишається першим видимим", () => {
    const host = mount("40px", createElement(VirtualList, props(many)))
    scrollTo(host, 500 * 40 + 37)
    host.style.setProperty("--spacing-row", "34px")
    act(() => void heightChanged())
    expect(topOfKey(host, "r500")).toBe(-33)
    expectCovered(host)
  })

  it.each([
    [34, 600],
    [48, 600],
  ])(
    "гідратація з %d px в області %d px не змінює DOM до першої прокрутки, а прокрутка застосовує число",
    (px, height) => {
      const setVisibleRange = vi.fn()
      const { host, html } = hydrate(
        `${px}px`,
        createElement(VirtualList, props(many, { height, setVisibleRange }))
      )
      act(() => void heightChanged())
      expect(host.innerHTML).toBe(html)
      expect(setVisibleRange).not.toHaveBeenCalled()
      // Рядки, намальовані за 40 px, вкривають область і за справжньої висоти.
      expectCovered(host)

      scrollTo(host, 700 * px)
      expectCovered(host)
      expect(topOfKey(host, "r700")).toBe(0)
      expect(setVisibleRange.mock.lastCall).toEqual([
        { first: 700, last: 700 + Math.ceil(height / px) - 1 },
      ])
    }
  )

  it("після гідратації пізніша зміна висоти діє одразу, без прокрутки", () => {
    const setVisibleRange = vi.fn()
    const { host } = hydrate(
      "40px",
      createElement(VirtualList, props(many, { height: 600, setVisibleRange }))
    )
    host.style.setProperty("--spacing-row", "20px")
    act(() => void heightChanged())
    expectCovered(host)
    expect(setVisibleRange.mock.lastCall).toEqual([{ first: 0, last: 29 }])
  })

  it.each([34, 48])(
    "новий ланцюжок із ціллю end за %d px стоїть на кінці",
    (px) => {
      const setVisibleRange = vi.fn()
      const host = mount(
        `${px}px`,
        createElement(
          VirtualList,
          props(many, { chain: 1, target: "end", height: 600, setVisibleRange })
        )
      )
      expect(painted(host).at(-1)).toMatchObject({ key: "r999", bottom: 600 })
      expectCovered(host)
      expect(setVisibleRange.mock.lastCall![0]).toMatchObject({ last: 999 })
    }
  )

  it("рядки, додані зверху, не рухають першого видимого", () => {
    // jsdom не має `scrollTo`, а ним віртуалізатор пише корекцію місця.
    const proto = HTMLElement.prototype as { scrollTo?: unknown }
    proto.scrollTo = function (this: HTMLElement, o: ScrollToOptions) {
      this.scrollTop = o.top ?? 0
    }
    try {
      // Дочитування зверху: край ще не досягнуто, тож перший слот — завантаження.
      const ui = (rows: RowView[]) =>
        createElement(VirtualList, props(rows, { atStart: false, height: 600 }))
      const older = makeRows(30).map((r) => ({ ...r, key: `old${r.key}` }))
      const host = wrapper("48px")
      const view = render(ui(many), { container: host })
      roots.push({ unmount: view.unmount, host })
      scrollTo(host, 500 * 48 + 10)
      // Слот завантаження над рядками зсуває їх на один.
      expect(topOfKey(host, "r500")).toBe(38)
      view.rerender(ui([...older, ...many]))
      expect(topOfKey(host, "r500")).toBe(38)
      expectCovered(host)
    } finally {
      delete proto.scrollTo
    }
  })

  it("рядки, додані зверху під час відскоку за край, не рухають видимого", () => {
    // Поки область за краєм, віртуалізатор не пише в прокрутку, а віддає рядки
    // зсунутими на борг: зсув за самим індексом його загубив би.
    const rows = (n: number) => [
      ...makeRows(n).map((r) => ({ ...r, key: `new${r.key}` })),
      ...many,
    ]
    const ui = (n: number) =>
      createElement(VirtualList, props(rows(n), { height: 600 }))
    const host = wrapper("48px")
    const view = render(ui(0), { container: host })
    roots.push({ unmount: view.unmount, host })
    act(() => {
      scrollTops.set(scroller(host), -10)
      fireEvent.scroll(scroller(host))
    })
    expect(topOfKey(host, "r0")).toBe(10)
    view.rerender(ui(3))
    expect(topOfKey(host, "r0")).toBe(10)
  })
})
