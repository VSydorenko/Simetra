// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, createRef, Profiler, useRef, useState } from "react"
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
import { catalogIndex } from "simetra/model"
import {
  OBJECTS,
  key,
  org,
  S,
  task,
} from "../../../data/store/__tests__/core-support"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import { installStyles } from "../../__tests__/stylesheet"
import type { FieldColumn } from "../../fields"
import { LIST_HEIGHT, ROW_HEIGHT } from "../geometry"
import type { ColumnWidths, SaveTime } from "../list-choice"
import { ListTable } from "../list-table"
import { mockShownWidths } from "./shown-width.support"
import type { TableLook } from "../table-look"
import { narrowLines, tableRow, type TableRowData } from "../table-row"

beforeAll(() => {
  installStyles("simetra-virtual")
  // jsdom розмірів не рахує, а без висоти рядків не малюють.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(
    LIST_HEIGHT
  )
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(
    LIST_HEIGHT
  )
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    ...{ top: 0, bottom: ROW_HEIGHT, height: ROW_HEIGHT },
  } as DOMRect)
})
afterEach(cleanup)

// Рядок результату читання: ні стану, ні версії, ні ознак. Таблиця стоїть без
// каталогу об'єкта й без рантайму даних.
describe("таблиця над рядками без стану", () => {
  const attributeOf = (name: string) =>
    task.attributes.find((one) => one.name === name)!
  const columns = [
    { name: "title", attribute: attributeOf("title") },
    { name: "org", attribute: attributeOf("org") },
    {
      name: "stage",
      attribute: catalogEntryAttribute({
        ...{ name: "stage", column: "stage", type: "Ref" },
        maxLength: undefined,
        enumValues: [{ name: "Won", label: "won", tone: "success" }],
      }),
    },
  ]
  const row: TableRowData = {
    key: key(1),
    values: { title: "t", org: S, stage: "Won" },
    refs: { org: null },
  }

  it("показує значення, а перелік із тоном лишає в лінії", () => {
    const onOpen = vi.fn()
    const { container } = render(
      createElement(ListTable<TableRowData>, {
        grid: createRef<HTMLDivElement>(),
        labelledBy: "title",
        columns,
        lead: columns[0],
        hasEnd: false,
        titleOf: ({ name }) => name,
        widths: {},
        setWidths: () => {},
        textOf: () => "",
        order: [],
        onSort: () => {},
        status: "ready",
        contentKey: "one",
        empty: null,
        size: "fixed",
        rows: [row],
        setVisibleRange: () => {},
        renderRow: (one, index) =>
          tableRow({
            row: one,
            index,
            columns,
            lead: columns[0],
            lines: narrowLines(one.values, columns, {
              lead: columns[0],
              hasEnd: false,
            }),
            catalog: catalogIndex([task, org, ...OBJECTS.slice(2)]),
            onOpen,
          }),
      })
    )
    const cells = [
      ...container.querySelectorAll('[data-row-key] [role="gridcell"]'),
    ]
    // Клітинки стану немає ні в рядку, ні в шапці.
    expect(cells).toHaveLength(columns.length)
    expect(container.querySelectorAll('[role="columnheader"]')).toHaveLength(
      columns.length
    )
    expect(
      container.querySelector<HTMLElement>("[data-scroll] > *")!.outerHTML
    ).not.toContain("--spacing-state")
    expect(cells.map((cell) => cell.getAttribute("data-line"))).toEqual([
      "1",
      "2",
      "2",
    ])
    expect(cells[0]!.textContent).toBe("t")
    // Ціль не прийшла: ключа не видно.
    expect(cells[1]!.textContent).toBe("no access")
    expect(cells[2]!.textContent).toBe("Won")
    container.querySelector<HTMLElement>('[data-row-key] [role="row"]')!.click()
    expect(onOpen).toHaveBeenCalledWith(key(1), false)
  })
})

describe("ширина колонок", () => {
  const column = (name: string, id: string | undefined, over: object = {}) => ({
    name,
    attribute: catalogEntryAttribute({
      ...{ id, name, column: name, type: "String", ...over },
    }),
  })
  const title = column("title", "a1")
  const sum = column("sum", "a2", { type: "Integer" })
  const plain = column("plain", undefined)
  const columns: readonly FieldColumn[] = [title, sum, plain]
  // Найдовше — в останньому рядку, поза вікном віртуалізатора.
  const rows = Array.from({ length: 300 }, (_, n) => ({
    key: key(n + 1),
    values: { title: n === 299 ? "x".repeat(20) : "x", sum: n, plain: "p" },
  }))
  const onSort = vi.fn()
  const saved = vi.fn<(widths: ColumnWidths, when: SaveTime) => void>()
  const commits = vi.fn()

  function Table({
    stored = {},
    look,
    columns: shown = columns,
  }: {
    stored?: ColumnWidths
    look?: TableLook
    columns?: readonly FieldColumn[]
  }) {
    const grid = useRef<HTMLDivElement>(null)
    const fit = useRef<(() => void) | null>(null)
    const [widths, setWidths] = useState(stored)
    return createElement(
      "div",
      null,
      createElement("button", { onClick: () => fit.current?.() }, "fit all"),
      createElement(
        Profiler,
        { id: "table", onRender: commits },
        createElement(ListTable<TableRowData>, {
          ...{ grid, fit, labelledBy: "title", columns: shown, lead: title },
          look,
          ...{ hasEnd: true, order: [], onSort, status: "ready" },
          ...{ contentKey: "one", empty: null, size: "fixed", rows },
          titleOf: ({ name }) => name,
          widths,
          setWidths: (next, when) => {
            saved(next, when)
            setWidths((latest) => ({ ...latest, ...next }))
          },
          textOf: ({ values }, { name }) => String(values[name]),
          signsOf: ({ name }) => (name === "title" ? 24 : 0),
          setVisibleRange: () => {},
          renderRow: (row, index) =>
            tableRow({
              ...{ row, index, columns: shown, lead: title },
              lines: narrowLines(row.values, shown, {
                ...{ lead: title, hasEnd: true },
              }),
              catalog: catalogIndex([task, org, ...OBJECTS.slice(2)]),
            }),
        })
      )
    )
  }

  const frames: FrameRequestCallback[] = []
  beforeEach(() => {
    frames.length = 0
    for (const spy of [onSort, saved, commits]) spy.mockClear()
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) =>
      frames.push(run)
    )
    vi.stubGlobal("cancelAnimationFrame", () => {})
    mockShownWidths()
    // Знак тексту — 10 px.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      measureText: (text: string) => ({ width: text.length * 10 }),
    } as unknown as RenderingContext)
  })
  afterEach(() => vi.unstubAllGlobals())

  const variable = (name: string) =>
    screen
      .getByRole("grid")
      .style.getPropertyValue(`--column-width-${name}`)
      .trim()
  const handle = (name: string) =>
    document.querySelector<HTMLElement>(
      `[data-column="${name}"] > [role="separator"]`
    )
  const pointer = (type: string, target: Element, clientX: number) =>
    act(() => {
      const event = new MouseEvent(type, {
        ...{ bubbles: true, cancelable: true, clientX },
      })
      Object.defineProperties(event, {
        pointerId: { value: 1 },
        isPrimary: { value: true },
      })
      target.dispatchEvent(event)
    })

  it("рух не малює React, відпускання — один раз; сусід і порядок не змінились", () => {
    render(createElement(Table))
    const sumBefore = variable("sum")
    commits.mockClear()
    pointer("pointerdown", handle("title")!, 100)
    for (const x of [110, 130, 150]) {
      pointer("pointermove", handle("title")!, x)
      act(() => frames.splice(0).forEach((run) => run(0)))
    }
    expect(variable("title")).toBe("250px")
    expect(commits).not.toHaveBeenCalled()
    pointer("pointerup", handle("title")!, 150)
    fireEvent.click(handle("title")!)
    expect(commits).toHaveBeenCalledTimes(1)
    expect(saved).toHaveBeenCalledExactlyOnceWith({ a1: 250 }, "now")
    expect(variable("title")).toBe("250px")
    expect(variable("sum")).toBe(sumBefore)
    expect(onSort).not.toHaveBeenCalled()
  })

  it("клавіша чекає паузи", () => {
    render(createElement(Table, { stored: { a1: 300 } }))
    fireEvent.keyDown(handle("title")!, { key: "ArrowRight" })
    expect(saved).toHaveBeenCalledExactlyOnceWith({ a1: 310 }, "after-pause")
  })

  it("сервер віддає збережену ширину, а шапка, рядок і смуга читають ту саму змінну", () => {
    const page = document.createElement("div")
    page.innerHTML = renderToString(
      createElement(Table, { stored: { a1: 250 } })
    )
    const styleOf = (selector: string) =>
      page.querySelector(selector)!.getAttribute("style")!
    expect(styleOf('[role="grid"]')).toContain("--column-width-title:250px")
    cleanup()

    render(createElement(Table, { stored: { a1: 250 } }))
    const reads =
      "min(var(--column-width-title, var(--spacing-column-lead)), var(--spacing-table-cap) - var(--spacing-page-x))"
    const basisOf = (selector: string) =>
      document.querySelector<HTMLElement>(selector)!.style.flexBasis
    expect(basisOf('[data-column="title"]')).toBe(reads)
    expect(basisOf('[data-row-key] [role="gridcell"]')).toBe(reads)
    for (const one of document.querySelectorAll<HTMLElement>(
      ".simetra-virtual__header, .simetra-virtual__rows"
    ))
      expect(one.style.minWidth).toContain(reads)
  })

  it("вигляд — на сітці: кожна його зміна лишає ті самі рядки й клітинки", () => {
    const look = { stripes: false, lines: false, pinned: false }
    const { rerender, container } = render(createElement(Table, { look }))
    const grid = screen.getByRole("grid")
    const seen = () =>
      ["stripes", "lines", "pinned", "density"].map((name) =>
        grid.getAttribute(`data-${name}`)
      )
    const nodes = () => [...container.querySelectorAll("*")]
    expect(seen()).toEqual([null, null, null, null])
    const before = nodes()
    expect(before.length).toBeGreaterThan(50)
    for (const [next, attributes] of [
      [{ ...look, stripes: true }, ["", null, null, null]],
      [{ ...look, lines: true }, [null, "", null, null]],
      [{ ...look, pinned: true }, [null, null, "", null]],
      [{ ...look, dense: true }, [null, null, null, "compact"]],
      [{ ...look, dense: false }, [null, null, null, "comfortable"]],
    ] as const) {
      rerender(createElement(Table, { look: next }))
      expect(seen()).toEqual(attributes)
      const now = nodes()
      expect(now.length).toBe(before.length)
      expect(now.every((node, at) => node === before[at])).toBe(true)
    }
  })

  it("без вибору закріплено першу; її каже місце, а не головна колонка", () => {
    const pinned = () =>
      screen.getByRole("grid").style.getPropertyValue("--spacing-table-pinned")
    const { rerender } = render(createElement(Table, {}))
    expect(screen.getByRole("grid").hasAttribute("data-pinned")).toBe(true)
    expect(pinned()).toContain("--column-width-title,")
    rerender(createElement(Table, { columns: [sum, title] }))
    expect(pinned()).toContain("--column-width-sum,")
    // Межу показаної ширини в шапці має теж перша за місцем
    const limited = screen
      .getAllByRole("columnheader")
      .filter(({ style }) => style.flexBasis.includes("min("))
      .map(({ dataset }) => dataset.column)
    expect(limited).toEqual(["sum"])
  })

  it("тінь закріпленої — лише після зсуву: його каже область прокрутки", () => {
    render(createElement(Table, {}))
    const area = document.querySelector<HTMLElement>("[data-scroll]")!
    expect(area.hasAttribute("data-moved")).toBe(false)
    const scrollTo = (left: number) => {
      area.scrollLeft = left
      fireEvent.scroll(area)
    }
    scrollTo(40)
    expect(area.hasAttribute("data-moved")).toBe(true)
    scrollTo(0)
    expect(area.hasAttribute("data-moved")).toBe(false)
  })

  it("після назви стоїть її ручка; назва шапки її підпису не бере", () => {
    render(createElement(Table))
    const head = screen.getByRole("columnheader", { name: "title" })
    expect(
      [...head.querySelectorAll("button, [tabindex]")].map((one) =>
        one.getAttribute("role")
      )
    ).toEqual([null, "separator"])
    // Без id ширину ніде тримати.
    expect(handle("plain")).toBeNull()
  })

  it("підбір міряє й рядки поза вікном, знаки перед назвою і вдруге не пише", () => {
    render(createElement(Table))
    expect(document.body.textContent).not.toContain("x".repeat(20))
    fireEvent.doubleClick(handle("title")!)
    expect(saved).toHaveBeenCalledExactlyOnceWith({ a1: 224 }, "now")
    fireEvent.keyDown(handle("title")!, { key: "Enter" })
    expect(saved).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText("fit all"))
    expect(saved).toHaveBeenLastCalledWith({ a1: 224, a2: 60 }, "after-pause")
  })
})
