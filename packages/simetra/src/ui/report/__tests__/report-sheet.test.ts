// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { MessagesProvider } from "../../messages"
import { en } from "../../model/messages"
import { NavigationProvider, type NavigationAdapter } from "../../navigation"
import { ReportSheet, type ReportSheetProps } from "../report-sheet"
import { sheetParts } from "../sheet-part"
import type { SheetCell, SheetPart, SheetView } from "../types"
import {
  CLIENT,
  PRODUCT,
  QUANTITY,
  STORE,
  SUM,
  context,
  part,
  type Sale,
} from "./sheet-examples"

/*
 * Аркуш у jsdom: розкладки немає, тож ширину колонок, липку назву й контраст
 * доводить браузер (`e2e/report-sheet.spec.ts`).
 */

const HEIGHT = 540
beforeAll(() => {
  const sized = (name: "clientHeight" | "offsetHeight", height: number) =>
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset.scroll === "sheet" ? height : 0
      },
    })
  sized("clientHeight", HEIGHT)
  sized("offsetHeight", HEIGHT)
})
afterEach(cleanup)

const STEPS: SheetView = { palette: "blue", layout: "steps", total: "bottom" }
const made = (
  key: string,
  of: ReturnType<typeof part>,
  view: SheetView = STEPS
) => ({
  ...sheetParts([of.settings], [of.result], context({ view }))[0]!,
  key,
})
const LIST = made("0", part([[CLIENT, PRODUCT]]))
const TABLE = made("1", part([[CLIENT, PRODUCT]], [[STORE]], [SUM]))

function mount(over: Partial<ReportSheetProps> = {}) {
  const openCard = vi.fn<NavigationAdapter["openCard"]>()
  const adapter: NavigationAdapter = {
    ...{
      openCard,
      list: () => undefined,
      newCard: () => undefined,
      openReport: () => undefined,
    },
    ...{ useExitGuard: () => {}, leave: (proceed) => proceed() },
    useLeaving: () => false,
  }
  const onForm = vi.fn()
  const props: ReportSheetProps = {
    ...{ label: "Sales", about: [], parts: [LIST], view: STEPS },
    ...{ state: "ready", onForm },
    ...over,
  }
  const ui = (next: ReportSheetProps) =>
    createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        NavigationProvider,
        { adapter },
        createElement(ReportSheet, next)
      )
    )
  const view = render(ui(props))
  const c = view.container
  const table = (key: string) => c.querySelector(`[data-part="${key}"]`)!
  return {
    ...{ c, openCard, onForm, table },
    show: (next: Partial<ReportSheetProps>) =>
      view.rerender(ui({ ...props, ...next })),
    /** Видимі рядки частини: клітинки через «|». */
    lines: (key = "0") =>
      [...table(key).querySelectorAll("[data-row-key]")].map((row) =>
        [...row.querySelectorAll("[data-place]")]
          .map((cell) => cell.textContent)
          .join("|")
      ),
    press: (key: string) =>
      act(() => void fireEvent.keyDown(document.activeElement!, { key })),
    focused: () => document.activeElement?.textContent,
    click: (selector: string, at = 0) =>
      act(() => void fireEvent.click(c.querySelectorAll(selector)[at]!)),
  }
}
const first = (line: string) => line.split("|")[0]

describe("the place", () => {
  it("comes back with the sheet: the collapsed groups and the scroll", () => {
    const onPlace = vi.fn<NonNullable<ReportSheetProps["onPlace"]>>()
    const o = mount({ onPlace })
    const all = o.lines().length
    o.click('button[aria-expanded="true"]')
    const fewer = o.lines().length
    expect(fewer).toBeLessThan(all)
    const area = o.c.querySelector<HTMLElement>("[data-scroll=sheet]")!
    area.scrollTop = 30
    act(() => void fireEvent.scroll(area))
    const place = onPlace.mock.lastCall![0]
    expect(place).toMatchObject({ top: 30, left: 0 })
    cleanup()
    const again = mount({ place, onPlace })
    expect(again.lines()).toHaveLength(fewer)
    expect(again.c.querySelector("[data-scroll=sheet]")!.scrollTop).toBe(30)
  })

  // Рядок для пальця вищий за очікуваний: таблиця росте сама, без рендера аркуша.
  it("is reached when a table grows after the last render; a person's scroll stays", () => {
    const observed = new Map<Element, () => void>()
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(readonly told: () => void) {}
        observe(node: Element) {
          observed.set(node, this.told)
        }
        unobserve(node: Element) {
          observed.delete(node)
        }
        disconnect() {
          for (const [node, told] of observed)
            if (told === this.told) observed.delete(node)
        }
      }
    )
    let most = 1441
    const tops = new WeakMap<Element, number>()
    const top = vi
      .spyOn(Element.prototype, "scrollTop", "get")
      .mockImplementation(function (this: Element) {
        return tops.get(this) ?? 0
      })
    const setTop = vi
      .spyOn(Element.prototype, "scrollTop", "set")
      .mockImplementation(function (this: Element, to: number) {
        tops.set(this, Math.min(to, most))
      })
    try {
      const place = { closed: new Set<string>(), top: 1454, left: 0 }
      const grow = (o: ReturnType<typeof mount>) => {
        most = 1500
        act(() => observed.get(o.table("0").parentElement!)?.())
      }
      const o = mount({ place })
      const area = o.c.querySelector<HTMLElement>("[data-scroll=sheet]")!
      expect(area.scrollTop).toBe(1441)
      grow(o)
      expect(area.scrollTop).toBe(1454)
      cleanup()

      most = 1441
      const other = mount({ place })
      const own = other.c.querySelector<HTMLElement>("[data-scroll=sheet]")!
      act(() => void fireEvent.wheel(own))
      own.scrollTop = 100
      grow(other)
      expect(own.scrollTop).toBe(100)
    } finally {
      top.mockRestore()
      setTop.mockRestore()
      vi.unstubAllGlobals()
    }
  })
})

describe("the numbers", () => {
  // Право втрачено: хост прибирає частини чи міняє клітинку.
  it("are only those of this render, in the hidden row of widths too", () => {
    const o = mount()
    expect(o.c.innerHTML).toContain("12,400.00")
    const cells: SheetCell[] = [
      { type: "missing", reason: "unavailable" },
      { type: "missing", reason: "unavailable" },
    ]
    const closed = {
      ...LIST,
      rows: LIST.rows.map((row) => ({ ...row, cells })),
    }
    o.show({ parts: [closed] })
    expect(o.c.innerHTML).not.toMatch(/\d,\d{3}/)
    expect(o.c.innerHTML).toContain("Vector")
    o.show({ parts: [] })
    expect(o.c.innerHTML).not.toContain("Vector")
  })

  it("tell zero, an empty group, a closed one and every missing one apart", () => {
    const cells: SheetCell[] = [
      { type: "text", text: "0.00" },
      { type: "missing", reason: "none" },
      { type: "missing", reason: "undefined" },
      { type: "missing", reason: "notApplicable" },
      { type: "missing", reason: "unavailable" },
    ]
    const row = {
      ...{ node: [0], level: 1, isLeaf: true, startsBlock: false, cells },
      ...{ path: [], valueAt: () => undefined },
      ...{ own: [0], names: [[0]] },
    }
    const o = mount({
      parts: [
        {
          ...{ ...LIST, depth: 1, head: [] },
          columns: cells.map((_, i) => ({
            ...{ id: `c${i}`, measure: SUM, title: "Sum", over: "" },
            ...{ node: [], path: [] },
          })),
          rows: [
            { ...row, key: "a", groups: [{ type: "empty" }] },
            { ...row, key: "b", groups: [{ type: "hiddenRef", id: "x" }] },
          ],
        } satisfies SheetPart,
      ],
    })
    const numbers = "0.00|–|not defined|not applicable|no access"
    expect(o.lines()).toEqual([`empty|${numbers}`, `no access|${numbers}`])
    // Риску диктор читає словами.
    expect(o.c.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe(
      en["value.missing.none"]
    )
  })

  it("draws a window of 10 000 rows, and the next part after them", () => {
    const sales = Array.from({ length: 10_000 }, (_, i): Sale => [
      `Client ${i}`,
      "Bolt",
      "North",
      1,
    ])
    const big = made("0", part([[CLIENT]], [], [QUANTITY], []))
    const [row] = made("0", part([[CLIENT]], [], [QUANTITY])).rows
    const rows = sales.map((_, i) => ({ ...row!, key: `${i}` }))
    const o = mount({ parts: [{ ...big, isEmpty: false, rows }, TABLE] })
    expect(o.lines().length).toBeLessThan(60)
    expect(o.table("0").getAttribute("aria-rowcount")).toBe("10001")
    expect(o.lines("1")).toHaveLength(7)
  })
})

describe("the levels", () => {
  it("a group hides its descendants and nothing else; the other part stays", () => {
    const o = mount({ parts: [LIST, TABLE] })
    o.click('[data-part="0"] [aria-expanded="true"][aria-label]')
    expect(o.lines().map(first)).toEqual([
      ...["Master", "Vector", "Anchor", "Bolt", "Total"],
    ])
    expect(o.lines("1")).toHaveLength(7)
    o.click('[data-part="0"] button[aria-expanded="false"]')
    expect(o.lines()).toHaveLength(7)
  })

  it("«1» closes every group of its part, «2» opens the next level", () => {
    const o = mount({ parts: [LIST, TABLE] })
    o.click('[data-part="0"] thead button', 0)
    expect(o.lines().map(first)).toEqual(["Master", "Vector", "Total"])
    expect(o.lines("1")).toHaveLength(7)
    o.click('[data-part="0"] thead button', 1)
    expect(o.lines()).toHaveLength(7)
  })

  it("in columns of their own a row repeats the groups above it", () => {
    const view: SheetView = { ...STEPS, layout: "columns" }
    const o = mount({
      view,
      parts: [made("0", part([[CLIENT, PRODUCT]]), view)],
    })
    expect(o.lines().slice(0, 2)).toEqual([
      "Master||180.000|1,800.00",
      "Master|Anchor|165.000|1,650.00",
    ])
    // Відкривається лише власна група рядка.
    expect(
      [...o.c.querySelectorAll("[data-row-key]")].map(
        (row) => row.querySelectorAll("th button").length
      )
    ).toEqual([1, 1, 1, 1, 1, 1, 0])
  })
})

describe("fields side by side inside a field", () => {
  const tree = {
    field: CLIENT,
    rows: [{ field: PRODUCT, rows: [{ field: STORE }] }, { field: STORE }],
  }
  const parts = [made("0", part([tree], [], [QUANTITY]))]
  const names = (o: ReturnType<typeof mount>) => o.lines().map(first)
  const vector = ["Vector", "Anchor", "North", "Bolt", "North", "North"]
  const master = ["Master", "Anchor", "North", "South", "Bolt", "South"]

  it("a group hides the rows of both, a group of the first — only its own", () => {
    const o = mount({ parts })
    expect(names(o)).toEqual([
      ...[...master, "North", "South", ...vector, "Total"],
    ])
    o.click('[aria-label="Collapse: Anchor"]')
    expect(names(o)).toEqual([
      ...["Master", "Anchor", "Bolt", "South", "North", "South"],
      ...[...vector, "Total"],
    ])
    o.click('[aria-label="Collapse: Master"]')
    expect(names(o)).toEqual(["Master", ...vector, "Total"])
  })

  it("«2» closes the first alone: the second has nothing inside", () => {
    const o = mount({ parts })
    o.click(".simetra-sheet__levels button", 1)
    expect(names(o)).toEqual([
      ...["Master", "Anchor", "Bolt", "North", "South"],
      ...["Vector", "Anchor", "Bolt", "North", "Total"],
    ])
  })

  it("← goes from a row of the second to the group over both", () => {
    const o = mount({ parts })
    const south = [...o.c.querySelectorAll<HTMLElement>("[data-place]")].filter(
      (one) => one.textContent === "South"
    )[2]!
    act(() => south.focus())
    o.press("ArrowLeft")
    expect(o.focused()).toBe("Master")
  })
})

describe("several fields in one row", () => {
  const PAIR = { field: PRODUCT, with: [{ field: STORE }] }
  /** Під клієнтом — пара з полем у ній і вужчий сусід, у двох порядках. */
  const madeOf = (isWideFirst: boolean, view = STEPS) => {
    const inside = [{ ...PAIR }, { field: STORE, rows: [{ field: PRODUCT }] }]
    if (!isWideFirst) inside.reverse()
    return made("0", part([{ field: CLIENT, rows: inside }], [], [SUM]), view)
  }
  const COLUMNS: SheetView = { ...STEPS, layout: "columns" }
  const levels = (o: ReturnType<typeof mount>) =>
    [...o.c.querySelectorAll("[data-row-key]")].map((row) => [
      row.querySelector("[data-place]")!.textContent,
      row.getAttribute("aria-level"),
      row.querySelector("th")!.style.getPropertyValue("--sheet-step"),
    ])

  // Мутація: рівень — довжина ключа; тоді «склад» під парою ховався б із нею.
  it.each([true, false])(
    "a row is as deep as its node, whatever stands beside it (wide first: %s)",
    (isWideFirst) => {
      const o = mount({ parts: [madeOf(isWideFirst)] })
      const wide = [["Bolt, South", "2", "1"]]
      expect(levels(o)).toEqual(expect.arrayContaining(wide))
      const master = [
        ["Anchor, North", "2", "1"],
        ["Anchor, South", "2", "1"],
        ["Bolt, South", "2", "1"],
      ]
      const narrow = [
        ["North", "2", "1"],
        ["Anchor", "3", "2"],
        ["South", "2", "1"],
        ["Anchor", "3", "2"],
        ["Bolt", "3", "2"],
      ]
      expect(levels(o).slice(0, 9)).toEqual([
        ["Master", "1", ""],
        ...(isWideFirst ? [...master, ...narrow] : [...narrow, ...master]),
      ])
      // «2» згортає лише того, в кому є поля; «1» — усе під клієнтом.
      const shown = (button: number) => {
        o.click(".simetra-sheet__levels button", button)
        return o.lines().map(first)
      }
      const pair = ["Anchor, North", "Anchor, South", "Bolt, South"]
      const store = ["North", "South"]
      expect(shown(1).slice(0, 6)).toEqual([
        "Master",
        ...(isWideFirst ? [...pair, ...store] : [...store, ...pair]),
      ])
      expect(shown(0)).toEqual(["Master", "Vector", "Total"])
    }
  )

  it("the header, the widths and the reader get the whole name", () => {
    const o = mount({ parts: [madeOf(true)] })
    const head = o.c.querySelector("thead .simetra-sheet__name")!
    expect([...head.children].map((one) => one.textContent)).toEqual([
      ...["Client", "Product, Store and Store", "Product"],
    ])
    expect(o.c.querySelector(".simetra-sheet__sizer")!.textContent).toContain(
      "Anchor, North"
    )
    const name = o.c.querySelector(".simetra-sheet__names")!
    expect(name.getAttribute("title")).toBe("Anchor, North")
    // Підказка поля закрила б спільну: ближча виграє.
    expect(name.querySelectorAll("[title]")).toHaveLength(0)
    expect(o.c.querySelector("[data-row-key] button[title]")!.textContent).toBe(
      "Master"
    )
  })

  // Мутація: диктор і підпис меню чують лише перше поле.
  it("the button that folds the row and the menu of its number tell every field", () => {
    const wide = made(
      "0",
      part([{ ...PAIR, rows: [{ field: CLIENT }] }], [], [SUM])
    )
    const menuOf = () => [{ id: "own", label: "Own", onSelect: () => {} }]
    const o = mount({ parts: [wide], menuOf })
    const row = o.c.querySelector("[data-row-key]")!
    expect(
      row.querySelector("[aria-expanded]")!.getAttribute("aria-label")
    ).toBe("Collapse: Anchor, North")
    const number = [...row.querySelectorAll("[data-place]")].at(-1)!
    act(() => void fireEvent.contextMenu(number))
    expect(
      document.querySelector('[role="menu"]')!.getAttribute("aria-label")
    ).toMatch(/^Anchor, North · Sum: /)
  })

  // Мутація: колонок стільки, скільки рівнів.
  it("in columns of their own each field has one; a narrower neighbour leaves it empty", () => {
    const o = mount({ parts: [madeOf(true, COLUMNS)], view: COLUMNS })
    expect(
      [...o.c.querySelectorAll("thead .simetra-sheet__name")].map(
        (one) => one.textContent
      )
    ).toEqual(["Client", "Product and Store", "Store", "Product"])
    const names = o.lines().map((line) => line.split("|").slice(0, 4))
    expect(names.slice(0, 6)).toEqual([
      ["Master", "", "", ""],
      ["Master", "Anchor", "North", ""],
      ["Master", "Anchor", "South", ""],
      ["Master", "Bolt", "South", ""],
      ["Master", "North", "", ""],
      ["Master", "North", "", "Anchor"],
    ])
    // Повторена назва — лише вищої групи, а не поля того самого рядка.
    const cells = [...o.c.querySelectorAll("[data-row-key]")][1]!
    expect(
      [...cells.querySelectorAll("[data-parent]")].map((one) => one.textContent)
    ).toEqual(["Master"])
  })

  it("only the first name that has a card opens it; the menu is about the whole row", () => {
    const menuOf = vi.fn<NonNullable<ReportSheetProps["menuOf"]>>(() => [])
    const stores = made(
      "0",
      part([{ field: STORE, with: [{ field: PRODUCT }, { field: CLIENT }] }])
    )
    const o = mount({ parts: [stores], menuOf })
    const name = o.c.querySelector(".simetra-sheet__names")!
    expect(name.textContent).toBe("North, Anchor, Master")
    expect(name.querySelectorAll("button")).toHaveLength(1)
    o.click(".simetra-sheet__names button")
    expect(o.openCard).toHaveBeenCalledExactlyOnceWith(
      "Catalog.Product",
      expect.anything()
    )
    fireEvent.contextMenu(name)
    const press = menuOf.mock.lastCall![0]
    expect(press.fields).toEqual([0, 1, 2])
    expect(press.path).toHaveLength(3)
  })

  // Мутації: шлях ріжуть за номером колонки; натиснуте поле — завжди перше.
  it("a name in a column of its own tells its field, and the chain of its row", () => {
    const menuOf = vi.fn<NonNullable<ReportSheetProps["menuOf"]>>(() => [])
    const o = mount({
      ...{ parts: [madeOf(true, COLUMNS)], view: COLUMNS, menuOf },
    })
    const pressed = (row: number, column: number) => {
      menuOf.mockClear()
      const cells = o.c.querySelectorAll("[data-row-key]")[row]!
      fireEvent.contextMenu(cells.querySelectorAll("[data-place]")[column]!)
      const press = menuOf.mock.lastCall?.[0]
      return press && [press.path.map(({ field }) => field), press.fields]
    }
    expect(pressed(1, 0)).toEqual([[CLIENT], [0]])
    expect(pressed(1, 1)).toEqual([[CLIENT, PRODUCT, STORE], [1]])
    expect(pressed(1, 2)).toEqual([[CLIENT, PRODUCT, STORE], [2]])
    expect(pressed(4, 2)).toBeUndefined()
    expect(pressed(5, 3)).toEqual([[CLIENT, STORE, PRODUCT], [2]])
  })
})

describe("the keyboard", () => {
  it("is one stop among the cells; the arrows walk them across the parts", () => {
    const o = mount({ parts: [LIST, TABLE] })
    const stops = () => o.c.querySelectorAll('[data-place][tabindex="0"]')
    expect(stops()).toHaveLength(1)
    act(() => (stops()[0] as HTMLElement).focus())
    expect(o.focused()).toBe("Master")
    o.press("ArrowRight")
    expect(o.focused()).toBe("180.000")
    o.press("End")
    expect(o.focused()).toBe("1,800.00")
    for (let i = 0; i < 6; i++) o.press("ArrowDown")
    expect(o.focused()).toBe("14,350.00")
    o.press("ArrowDown")
    expect(o.table("1").contains(document.activeElement)).toBe(true)
    expect(stops()).toHaveLength(1)
    o.press("ArrowUp")
    expect(o.focused()).toBe("14,350.00")
  })

  it("collapses with ←, opens with →, and goes from a leaf to its group", () => {
    const o = mount()
    act(() => o.c.querySelector<HTMLElement>("[data-place]")!.focus())
    o.press("ArrowDown")
    expect(o.focused()).toBe("Anchor")
    o.press("ArrowLeft")
    expect(o.focused()).toBe("Master")
    o.press("ArrowLeft")
    expect(o.lines().map(first)).not.toContain("Master|Anchor")
    expect(o.lines()).toHaveLength(5)
    o.press("ArrowRight")
    expect(o.lines()).toHaveLength(7)
    expect(o.focused()).toBe("Master")
  })

  it("Enter opens the record of the group, as a press on its name does", () => {
    const o = mount()
    act(() => o.c.querySelector<HTMLElement>("[data-place]")!.focus())
    o.press("Enter")
    o.click("[data-row-key] th button", 1)
    expect(o.openCard.mock.calls.map(([object]) => object)).toEqual([
      ...["Catalog.Client", "Catalog.Product"],
    ])
  })

  it("keeps the focus in the sheet when its row is gone", () => {
    const o = mount()
    act(() => o.c.querySelector<HTMLElement>("[data-place]")!.focus())
    o.show({ parts: [TABLE] })
    expect(o.c.querySelector("[data-scroll]")).toBe(document.activeElement)
    o.press("ArrowDown")
    expect(o.table("1").contains(document.activeElement)).toBe(true)
  })
})

describe("a row is drawn again only when it changes", () => {
  // Рядок таблиці — сотня клітинок: наново малювати всі рядки на кожен крок
  // дорого. А незмінений рядок, що мав змінитись, показав би старе.
  /** Таблиця, що пам'ятає рядки, чиї клітинки малювали. */
  const watched = () => {
    const drawn = new Set<string>()
    const rows = TABLE.rows.map((row) => ({
      ...row,
      get cells() {
        drawn.add(row.key)
        return row.cells
      },
    }))
    return { drawn, part: { ...TABLE, rows } }
  }

  it("an arrow moves the only stop from the row it leaves", () => {
    const { drawn, part } = watched()
    const o = mount({ parts: [part] })
    const stops = () =>
      [...o.c.querySelectorAll('[data-place][tabindex="0"]')].map(
        (cell) => cell.textContent
      )
    act(() =>
      o.c.querySelector<HTMLElement>('[tabindex="0"][data-place]')!.focus()
    )
    drawn.clear()
    o.press("ArrowDown")
    expect(drawn.size).toBe(2)
    expect(stops()).toEqual(["Anchor"])
    o.press("ArrowRight")
    expect(stops()).toEqual([o.focused()])
  })

  it("new rules and a collapsed group are on the screen at once", () => {
    const o = mount({ parts: [TABLE] })
    const painted = () => o.c.querySelectorAll('[data-style="red"]').length
    expect(painted()).toBe(0)
    const { settings, result } = part([[CLIENT, PRODUCT]], [[STORE]], [SUM])
    const red = {
      when: { attribute: SUM, op: "gt", value: "0" },
      style: "red",
    } as const
    const rules = context({ view: STEPS, format: [red] })
    const [sheet] = sheetParts([settings], [result], rules)
    o.show({ parts: [{ ...sheet!, key: TABLE.key }] })
    expect(painted()).toBeGreaterThan(0)
    const group = () => o.c.querySelector('[data-level="1"]')!
    expect(group().getAttribute("aria-expanded")).toBe("true")
    o.click("[data-level='1'] .simetra-sheet__gutter button")
    expect(group().getAttribute("aria-expanded")).toBe("false")
  })
})

describe("the current cell after a new result", () => {
  const cells = (o: ReturnType<typeof mount>) =>
    o.c.querySelectorAll<HTMLElement>('[data-place][tabindex="0"]')

  it("stays within the columns there are, and the arrows go on", () => {
    const o = mount()
    act(() => cells(o)[0]!.focus())
    o.press("End")
    expect(o.focused()).toBe("1,800.00")
    o.show({ parts: [made("0", part([[CLIENT, PRODUCT]], [], [QUANTITY]))] })
    expect(cells(o)).toHaveLength(1)
    act(() => o.c.querySelector<HTMLElement>("[data-scroll]")!.focus())
    o.press("ArrowDown")
    expect(o.focused()).toBe("180.000")
    o.press("ArrowDown")
    expect(o.focused()).toBe("165.000")
  })

  it("never takes the focus from another place", () => {
    const o = mount()
    const field = document.body.appendChild(document.createElement("input"))
    act(() => cells(o)[0]!.focus())
    o.press("ArrowDown")
    act(() => field.focus())
    o.show({ parts: [LIST, TABLE] })
    o.show({ parts: [LIST] })
    expect(document.activeElement).toBe(field)
    field.remove()
  })

  it("a press on «−» leaves the focus on the name of its group", () => {
    const o = mount()
    o.click('button[aria-expanded="true"]', 0)
    expect(o.focused()).toBe("Master")
    o.press("ArrowRight")
    expect(o.lines()).toHaveLength(7)
  })
})

describe("the states", () => {
  const EMPTY = made("0", part([[CLIENT, PRODUCT]], [], [QUANTITY], []))
  it("an empty part keeps its name beside a full one", () => {
    const full = part([[CLIENT]], [], [SUM])
    const empty = part([[PRODUCT]], [[STORE]], [SUM], [])
    const o = mount({
      parts: sheetParts(
        [full.settings, empty.settings],
        [full.result, empty.result],
        context({ view: STEPS })
      ),
    })
    const table = o.table("1")
    // Поля називає шапка, а над таблицею — лише показник; диктор чує повну назву.
    expect(table.querySelector("caption")!.textContent).toBe("Sum")
    expect(o.table("0").querySelector("caption")).toBeNull()
    expect(table.getAttribute("aria-label")).toBe("Product × Store · Sum")
    expect(table.querySelector("tbody")!.textContent).toContain(
      en["report.empty"]
    )
  })

  it("a title given to a part stands out, a name made of its groups does not", () => {
    const titled = part([[CLIENT]], [], [SUM])
    const plain = part([[PRODUCT]], [], [SUM])
    const o = mount({
      parts: sheetParts(
        [{ ...titled.settings, title: "Income" }, plain.settings],
        [titled.result, plain.result],
        context({ view: STEPS })
      ),
    })
    const strong = (key: string) =>
      o.table(key).querySelector("caption strong")?.textContent
    expect(strong("0")).toBe("Income")
    expect(strong("1")).toBeUndefined()
  })

  it("says that nothing was found only when every part is empty", () => {
    const o = mount({ parts: [EMPTY, TABLE] })
    expect(o.c.textContent).not.toContain(en["report.emptyHint"])
    expect(o.table("0").querySelector("tbody")!.textContent).toContain(
      en["report.empty"]
    )
    // Без «1 2»: згортати в порожній частині нічого.
    expect(o.table("0").querySelector("thead")!.textContent).toBe(
      "ClientProductQuantity"
    )
    o.show({ parts: [EMPTY] })
    expect(o.c.textContent).toContain(en["report.emptyHint"])
    expect(o.c.querySelector("table")).toBeNull()
  })

  it("names the period and the filter, and forms from the band of old numbers", () => {
    const o = mount({
      state: "previous",
      about: [
        { id: "period", label: "Period", value: "December" },
        { id: "filter", label: "Filter", value: "Client is Master" },
      ],
    })
    expect(o.c.querySelector("dl")!.textContent).toBe(
      "PeriodDecemberFilterClient is Master"
    )
    expect(o.lines()).toHaveLength(7)
    o.click(".simetra-sheet__band button")
    expect(o.onForm).toHaveBeenCalledTimes(1)
    o.show({ state: "running" })
    expect(o.c.querySelector(".simetra-sheet__band")).toBeNull()
    expect(o.c.querySelector('[role="status"]')!.textContent).toBe(
      en["report.forming"]
    )
    expect(o.lines()).toHaveLength(7)
  })
})

describe("the menu of a cell", () => {
  const later = () =>
    act(async () => void (await new Promise((done) => setTimeout(done, 20))))
  const menu = () => document.querySelector<HTMLElement>('[role="menu"]')
  const paths: string[] = []
  const menuOf: NonNullable<ReportSheetProps["menuOf"]> = (press) => {
    paths.push(
      `${press.path.length} ${press.column ?? "name"} ${press.cell?.type ?? "total"}`
    )
    return [{ id: "own", label: "Own", onSelect: () => {} }]
  }
  const place = (o: ReturnType<typeof mount>, row: number, column: number) => {
    const line = o.c.querySelectorAll("[data-row-key]")[row]!
    return line.querySelectorAll<HTMLElement>("[data-place]")[column]!
  }

  it("a press tells the groups down to the pressed name, then those of the column", () => {
    paths.length = 0
    const columns: SheetView = { ...STEPS, layout: "columns" }
    const list = part([[CLIENT, PRODUCT]])
    const table = part([[CLIENT, PRODUCT]], [[STORE]], [SUM])
    const o = mount({
      ...{ menuOf, view: columns },
      parts: [made("0", list, columns), made("1", table, columns)],
    })
    // Рядок «Master / Anchor»: його клієнт, його товар і число.
    for (const column of [0, 1, 2])
      act(() => void fireEvent.contextMenu(place(o, 1, column)))
    expect(paths).toEqual(["1 name ref", "2 name ref", "2 0 text"])
    // Рядок групи: під товаром порожньо, і там натискати нічого.
    paths.length = 0
    act(() => void fireEvent.contextMenu(place(o, 0, 1)))
    expect(paths).toEqual([])
    const cross = o.table("1").querySelectorAll("[data-row-key]")[1]!
    act(
      () =>
        void fireEvent.contextMenu(cross.querySelectorAll("[data-place]")[2]!)
    )
    expect(paths).toEqual(["3 0 text"])
  })

  it("«Enter» opens the card of a name that has one, and the menu of a number", async () => {
    const o = mount({ menuOf })
    act(() => place(o, 1, 0).focus())
    o.press("Enter")
    expect(o.openCard).toHaveBeenCalledTimes(1)
    expect(menu()).toBeNull()
    o.press("ArrowRight")
    o.press("Enter")
    await later()
    expect(menu()?.getAttribute("aria-label")).toBe(
      "Anchor · Quantity: 165.000"
    )
    fireEvent.keyDown(menu()!, { key: "Escape" })
    await later()
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(place(o, 1, 1))
    // Назва без картки: відкривати нічого, тож — меню.
    act(() => place(o, 6, 0).focus())
    o.press("Enter")
    await later()
    expect(menu()?.getAttribute("aria-label")).toBe(en["result.total"])
  })

  it("the focus finds the cell the sheet scrolled away under the menu", async () => {
    const [row] = made("0", part([[CLIENT]], [], [QUANTITY])).rows
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      ...{ ...row!, key: `${i}` },
    }))
    const big = made("0", part([[CLIENT]], [], [QUANTITY]))
    const o = mount({ menuOf, parts: [{ ...big, rows }] })
    act(() => place(o, 3, 1).focus())
    o.press("Enter")
    await later()
    const area = o.c.querySelector<HTMLElement>("[data-scroll=sheet]")!
    // Без розкладки таблиця «їхала» б разом із прокруткою.
    const rect = vi
      .spyOn(HTMLTableSectionElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => new DOMRect(0, -area.scrollTop, 0, 0))
    area.scrollTop = 20_000
    act(() => void fireEvent.scroll(area))
    expect(o.c.querySelector('[data-row-key="3"]')).toBeNull()
    fireEvent.keyDown(menu()!, { key: "Escape" })
    await later()
    await later()
    expect(
      document.activeElement
        ?.closest("[data-row-key]")
        ?.getAttribute("data-row-key")
    ).toBe("3")
    rect.mockRestore()
  })

  it("copies a number as a table reads it, and a name as it is", () => {
    const o = mount({ menuOf })
    const copied = (cell: HTMLElement) => {
      const setData = vi.fn()
      act(() => cell.focus())
      fireEvent.copy(cell, { clipboardData: { setData } })
      return setData.mock.calls
    }
    expect(copied(place(o, 5, 1))).toEqual([["text/plain", "1240.000"]])
    expect(copied(place(o, 5, 0))).toEqual([["text/plain", "Bolt"]])
  })

  // Мутація: пункти питають і там, де меню є й без них.
  it("with a clipboard every menu has «Copy»: hovering asks the application nothing", () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText() {} } })
    const asked = vi.fn(menuOf)
    const o = mount({ menuOf: asked })
    fireEvent.mouseOver(place(o, 1, 1))
    expect(place(o, 1, 1).hasAttribute("data-pressable")).toBe(true)
    expect(asked).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it("without actions a press on a number opens nothing", () => {
    const o = mount()
    act(() => void fireEvent.click(place(o, 1, 1), { detail: 1 }))
    expect(menu()).toBeNull()
  })

  // Мутації: наведення не питає меню; позначка лишається на попередній клітинці.
  it("the pointer marks exactly the cells a press opens a menu for, one at a time", async () => {
    const [row, ...rest] = made("0", part([[CLIENT]], [], [QUANTITY, SUM])).rows
    const none = { type: "missing" as const, reason: "none" as const }
    const sheet = {
      ...made("0", part([[CLIENT]], [], [QUANTITY, SUM])),
      rows: [{ ...row!, cells: [row!.cells[0]!, none] }, ...rest],
    }
    const marked = (o: ReturnType<typeof mount>) =>
      [...o.c.querySelectorAll<HTMLElement>("[data-pressable]")].map(
        (one) => one.dataset.place
      )
    const asked = vi.fn(menuOf)
    const o = mount({ menuOf: asked, parts: [sheet] })
    const total = o.c.querySelectorAll("[data-row-key]").length - 1
    for (const [at, column] of [
      [0, 1],
      [0, 2],
      [total, 1],
    ] as const) {
      const cell = place(o, at, column)
      fireEvent.mouseOver(cell.firstElementChild!)
      const isMarked = marked(o).length > 0
      expect(marked(o)).toEqual(isMarked ? [cell.dataset.place] : [])
      act(() => void fireEvent.click(cell, { detail: 1 }))
      await later()
      expect(menu() !== null, `${at} ${column}`).toBe(isMarked)
      if (menu() !== null) fireEvent.keyDown(menu()!, { key: "Escape" })
      await later()
      expect(isMarked).toBe(column !== 2)
    }
    // Рух у межах клітинки меню наново не питає.
    asked.mockClear()
    fireEvent.mouseOver(place(o, total, 1))
    fireEvent.mouseOver(place(o, total, 1).firstElementChild!)
    expect(asked).not.toHaveBeenCalled()
    // Новий результат під нерухомим вказівником: числа вже немає — і посилання теж.
    fireEvent.mouseOver(place(o, 0, 1))
    expect(marked(o)).toHaveLength(1)
    const emptied = { ...sheet.rows[0]!, cells: [none, none] }
    const next = { ...sheet, rows: [emptied, ...rest] }
    o.show({ menuOf: asked, parts: [next] })
    expect(marked(o)).toEqual([])
    o.show({ menuOf: asked, parts: [sheet] })
    expect(marked(o)).toHaveLength(1)
    fireEvent.mouseLeave(o.c.querySelector("[data-scroll=sheet]")!)
    expect(marked(o)).toEqual([])
    cleanup()
    const bare = mount({ parts: [sheet] })
    fireEvent.mouseOver(place(bare, 0, 1))
    expect(marked(bare)).toEqual([])
  })
})

describe("the stripes", () => {
  const PLAIN: SheetView = { ...STEPS, palette: "none" }
  const striped = (o: ReturnType<typeof mount>, key = "0") =>
    [...o.table(key).querySelectorAll("[data-row-key]")].map((row) =>
      row.hasAttribute("data-stripe")
    )
  const flat = (view: SheetView) => made("0", part([[CLIENT]]), view)

  it("go by the place among the rows; the total has none, also on the top", () => {
    const o = mount({ parts: [flat(PLAIN)], view: PLAIN })
    const rows = striped(o).slice(0, -1)
    expect(rows.length).toBeGreaterThan(1)
    expect(rows).toEqual(rows.map((_, at) => at % 2 === 1))
    expect(striped(o).at(-1)).toBe(false)
    cleanup()
    const top: SheetView = { ...PLAIN, total: "top" }
    const other = mount({ parts: [flat(top)], view: top })
    expect(striped(other)).toEqual([false, ...rows])
  })

  it("stand only without colour, without groups and until a person takes them off", () => {
    for (const [one, view] of [
      [flat(STEPS), STEPS],
      [flat(PLAIN), { ...PLAIN, stripes: false }],
      [LIST, PLAIN],
    ] as const) {
      const o = mount({ parts: [one], view })
      expect(striped(o)).not.toContain(true)
      cleanup()
    }
  })
})
