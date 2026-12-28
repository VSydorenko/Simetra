// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { installStyles } from "../../__tests__/stylesheet"
import { MessagesProvider } from "../../messages"
import { en, uk } from "../../model/messages"
import { NavigationProvider, type NavigationAdapter } from "../../navigation"
import { ResultTable } from "../result-table"
import type { ResultCell, ResultTableProps, ResultTableState } from "../types"
import { ref, register, stores, text } from "./examples"

let uninstall: () => void
beforeAll(() => {
  // jsdom розкладки не має: висоту області дає її стиль, решті вистачає сталої.
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-scroll")
        ? parseFloat(this.style.height)
        : 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 1000,
  })
})
// Докручування кнопки з фокусом без розкладки не має змісту: його доводить e2e.
beforeAll(() => {
  Element.prototype.scrollIntoView = () => {}
})
beforeEach(() => {
  uninstall = installStyles("simetra-virtual")
})
afterEach(() => {
  cleanup()
  uninstall()
})

const nav = () => ({
  openCard: vi.fn<NavigationAdapter["openCard"]>(),
  list: vi.fn(),
  newCard: () => undefined,
  useExitGuard: () => {},
  leave: (proceed: () => void) => proceed(),
  useLeaving: () => false,
})

function mount(props: ResultTableProps, adapter = nav()) {
  const ui = (next: ResultTableProps) =>
    createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        NavigationProvider,
        { adapter },
        createElement(ResultTable, next)
      )
    )
  const view = render(ui(props))
  const c = view.container
  return {
    c,
    adapter,
    show: (next: ResultTableProps) => view.rerender(ui(next)),
    keys: () =>
      [...c.querySelectorAll<HTMLElement>("[data-row-key]")].map(
        (e) => e.dataset.rowKey
      ),
    row: (key: string) =>
      [...c.querySelectorAll<HTMLElement>("[data-row-key]")].find(
        (e) => e.dataset.rowKey === key
      )!,
    button: (name: string) =>
      [...c.querySelectorAll("button")].find(
        (b) => (b.getAttribute("aria-label") ?? b.textContent) === name
      ),
  }
}

const withCells = (key: string, cells: readonly ResultCell[]) => ({
  ...stores,
  rows: stores.rows.map((row) => (row.key === key ? { ...row, cells } : row)),
})
const STATES: readonly ResultTableState[] = [
  { type: "ready" },
  { type: "reading" },
  { type: "failed", message: "It broke" },
]

describe("only the rows of this render are on the screen", () => {
  // Право втрачено: хост прибирає рядки чи міняє клітинку того самого рядка.
  it.each(STATES)("in the state $type", (state) => {
    const { c, show } = mount({ ...stores, state })
    expect(c.innerHTML).toMatch(/Main store.*Nail.*12\.00/)
    show({
      ...withCells("w-1", [
        { type: "hiddenRef", id: "w-1" },
        ref("Nail", "g-1"),
        { type: "missing", reason: "unavailable" },
      ]),
      state,
    })
    expect(c.innerHTML).not.toMatch(/Main store|12\.00/)
    expect(c.innerHTML).toContain(en["value.hiddenRef"])

    show({ ...stores, state, rows: stores.rows.slice(1) })
    expect(c.innerHTML).not.toMatch(/Main store|Nail|12\.00/)
    expect(c.innerHTML).toContain("5.00")

    show({ ...stores, state, rows: [] })
    expect(c.innerHTML).not.toMatch(/Nail|Screw|5\.00/)
  })
})

it("refuses rows with one key: React would leave the withdrawn one on the screen", () => {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    const twice = [stores.rows[0]!, stores.rows[0]!]
    expect(() => mount({ ...stores, rows: twice })).toThrow(
      "[result-table.repeated-key]"
    )
  } finally {
    quiet.mockRestore()
  }
})

describe("cells", () => {
  it("shows a number as it came, past the precision of a JS number too", () => {
    const { row } = mount(register)
    expect(row('["r-1",1]').textContent).toContain(
      "12345678901234567890.123456789"
    )
  })

  it("tells zero, an empty value, an unknown one, a closed one and every missing one apart", () => {
    const cells: ResultCell[] = [
      text("0"),
      { type: "empty" },
      { type: "unknown" },
      { type: "hiddenRef", id: "x" },
      ...(["undefined", "notApplicable", "unavailable", "none"] as const).map(
        (reason): ResultCell => ({ type: "missing", reason })
      ),
    ]
    const { c } = mount({
      ...register,
      columns: cells.map((_, i) => ({
        ...{ id: `c${i}`, title: `C${i}`, align: "start" as const },
      })),
      rows: [{ key: "r", cells }],
    })
    const shown = [...c.querySelectorAll("[data-row-key] [role=gridcell]")].map(
      (e) => e.textContent
    )
    expect(shown).toHaveLength(cells.length)
    expect(shown[0]).toBe("0")
    expect(shown.slice(1)).not.toContain("")
    expect(new Set(shown).size).toBe(cells.length)
  })

  it("names every cell without a value in both languages differently", () => {
    for (const words of [en, uk]) {
      const own = Object.entries(words).filter(([key]) =>
        /^value\.(empty|unknown|hiddenRef|missing\..*)$/.test(key)
      )
      expect(own).toHaveLength(7)
      expect(new Set(own.map(([, word]) => word)).size).toBe(7)
    }
  })

  it("opens a reference with a target; a closed one and one without a target have no button", () => {
    const { button, row, adapter } = mount(stores)
    fireEvent.click(button("Screw")!)
    expect(adapter.openCard).toHaveBeenCalledExactlyOnceWith(
      "Catalog.Goods",
      "g-2"
    )
    expect(row("s-3").textContent).toContain("s-3")
    expect(row("s-3").querySelectorAll("button")).toHaveLength(1)
    expect(row("w-2").querySelectorAll("button")).toHaveLength(0)
  })
})

it("every cell can be read whole, a cell without a value by the same words", () => {
  const long = "12345678901234567890.123456789"
  const { row } = mount(register)
  expect(row('["r-1",1]').querySelector(`[title="${long}"]`)).not.toBeNull()
  cleanup()
  const { c } = mount(stores)
  const cells = [
    ...c.querySelectorAll<HTMLElement>(
      ".simetra-result__text, .simetra-result__open"
    ),
  ]
  expect(cells).toHaveLength(9)
  for (const cell of cells) expect(cell.title).toBe(cell.textContent)
  // Ключ закритої групи людині не показуємо і в підказці.
  expect(c.querySelector('[title="w-2"]')).toBeNull()
})

it("a title cut by its column can be read whole", () => {
  const { c } = mount(stores)
  const titles = [
    ...c.querySelectorAll<HTMLElement>(".simetra-result__title"),
  ].map((e) => [e.textContent, e.title])
  expect(titles).toHaveLength(3)
  for (const [shown, whole] of titles) expect(whole).toBe(shown)
})

it("draws a window of 10 000 rows and counts them all", () => {
  const rows = Array.from({ length: 10_000 }, (_, i) => ({
    key: `r${i}`,
    cells: [text(`p${i}`), text(`i${i}`), text(`${i}`)],
  }))
  const { c, keys } = mount({ ...register, rows })
  expect(keys()[0]).toBe("r0")
  expect(keys().length).toBeGreaterThanOrEqual(480 / 40)
  expect(keys().length).toBeLessThan(60)
  expect(c.querySelector("[role=grid]")!.getAttribute("aria-rowcount")).toBe(
    "10001"
  )
})

describe("states", () => {
  const words = {
    reading: en["state.refreshing"],
    failed: "It broke",
  }
  it.each(["reading", "failed"] as const)(
    "%s keeps the rows and says so in words",
    (type) => {
      const { c, keys, show } = mount(register)
      const region = c.querySelector(".simetra-result__state [role=status]")!
      expect(region.textContent).toBe("")
      const state: ResultTableState =
        type === "failed" ? { type, message: words.failed } : { type }
      show({ ...register, state })
      expect(region.isConnected).toBe(true)
      expect(region.textContent).toBe(words[type])
      expect(keys()).toHaveLength(2)
    }
  )

  it.each(STATES)("no rows: only a ready result is empty ($type)", (state) => {
    const { c } = mount({ ...register, rows: [], state })
    expect(c.textContent.includes(en["result.empty"])).toBe(
      state.type === "ready"
    )
  })

  it("a failure has a retry only when the host gives one", () => {
    const retry = vi.fn()
    const state = { type: "failed", message: "It broke" } as const
    const { button, show } = mount({ ...register, state })
    expect(button(en["action.retry"])).toBeUndefined()
    show({ ...register, state: { ...state, retry } })
    fireEvent.click(button(en["action.retry"])!)
    expect(retry).toHaveBeenCalledOnce()
  })
})

it("pages by the actions of the host and says why there is no further page", () => {
  const paging = {
    ...{ hasPrevious: false, hasNext: true, atLimit: false },
    ...{ onPrevious: vi.fn(), onNext: vi.fn() },
  }
  const { c, button, show } = mount({ ...register, paging })
  fireEvent.click(button(en["result.back"])!)
  fireEvent.click(button(en["result.next"])!)
  expect(paging.onPrevious).not.toHaveBeenCalled()
  expect(paging.onNext).toHaveBeenCalledOnce()
  const limit = c.querySelector(".simetra-result__limit")!
  expect(limit.textContent).toBe("")
  // Число — записом мови, а не голими цифрами.
  const rows = Array.from({ length: 1200 }, (_, i) => ({
    ...register.rows[0]!,
    key: `r-${i}`,
  }))
  show({
    ...register,
    rows,
    paging: { ...paging, hasNext: false, atLimit: true },
  })
  expect(limit.textContent).toBe(
    "1,200 records are shown, which is the limit. Narrow the filter."
  )
})

describe("focus", () => {
  it("stays on the row whose reference closed, then goes to the next one with a button, then to the table", () => {
    const { c, button, row, show } = mount(stores)
    button("Main store")!.focus()
    const closed = withCells("w-1", [
      { type: "hiddenRef", id: "w-1" },
      ref("Nail", "g-1"),
      text("12.00"),
    ])
    show(closed)
    expect(row("w-1").contains(document.activeElement)).toBe(true)
    // Наступний рядок кнопки не має, тож фокус дістає ще наступний.
    show({ ...closed, rows: closed.rows.slice(1) })
    expect(row("s-3").contains(document.activeElement)).toBe(true)
    show({ ...stores, rows: [] })
    expect(c.querySelector("[role=grid]")).toBe(document.activeElement)
  })
})

describe("вузький рядок", () => {
  const places = (narrow?: ResultTableProps["narrow"]) => {
    const { container } = render(
      createElement(
        MessagesProvider,
        { locale: "en" },
        createElement(
          NavigationProvider,
          { adapter: nav() },
          createElement(ResultTable, { ...register, narrow })
        )
      )
    )
    return [...container.querySelectorAll('[role="row"]')].map((row) =>
      [...row.children].map((cell) => cell.getAttribute("data-narrow"))
    )
  }

  it("назва й число — перша лінія, решта — друга, порожнє — ніде", () => {
    expect(places({ lead: "period", value: "qty" })).toEqual([
      ["lead", "rest", "value"],
      ["lead", "rest", "value"],
      ["lead", "none", "value"],
    ])
  })

  it("без оголошення таблиця гортається, як досі", () => {
    expect(new Set(places().flat())).toEqual(new Set([null]))
    expect(document.querySelector("[data-narrow]")).toBeNull()
  })
})
