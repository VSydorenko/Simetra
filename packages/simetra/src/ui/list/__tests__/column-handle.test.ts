// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, createRef, type ComponentProps } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Dialog } from "../../primitives/dialog"
import { ColumnHandle } from "../column-handle"
import { mockShownWidths } from "./shown-width.support"

const VARIABLE = "--column-width-title"
const TOKEN = "var(--spacing-column-text)"

const frames = new Map<number, FrameRequestCallback>()
let next = 0
/** Межа показаної ширини. */
let limit = Infinity
const flush = () => {
  const now = [...frames.values()]
  frames.clear()
  act(() => now.forEach((run) => run(0)))
}

beforeEach(() => {
  frames.clear()
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    frames.set(++next, run)
    return next
  })
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id)
  })
  limit = Infinity
  mockShownWidths(() => limit)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

type Props = ComponentProps<typeof ColumnHandle>

/** The holder with a token, a header cell and the handle in it. */
function setup(
  options: {
    initial?: string | null
    width?: number
    around?: (
      node: ReturnType<typeof createElement>
    ) => ReturnType<typeof createElement>
  } = {}
) {
  const holder = createRef<HTMLDivElement>()
  const onRelease = vi.fn()
  const onStep = vi.fn()
  const onFit = vi.fn()
  const onSort = vi.fn()
  const onRowKey = vi.fn()
  const initial = options.initial === undefined ? TOKEN : options.initial
  const props: Props = {
    ...{ title: "Name", name: "title", holder, width: options.width },
    ...{ onRelease, onStep, onFit },
  }
  const tree = createElement(
    "div",
    {
      ref: holder,
      // Як таблиця: змінна стоїть раніше, ніж ручка вперше міряє.
      style: initial === null ? {} : { [VARIABLE]: initial },
      onKeyDown: onRowKey,
      role: "grid",
    },
    createElement(
      "span",
      {
        "data-column": "title",
        onClick: onSort,
        onDoubleClick: onSort,
        onPointerDown: onSort,
      },
      createElement(ColumnHandle, props)
    )
  )
  const view = render(options.around?.(tree) ?? tree)
  const handle = screen.getByRole("separator")
  return {
    ...{ view, handle, holder, onRelease, onStep, onFit, onSort, onRowKey },
    value: () => holder.current!.style.getPropertyValue(VARIABLE),
  }
}

const at = (clientX: number, pointerId = 1) => ({
  ...{ clientX, pointerId, button: 0, isPrimary: true },
})
const down = (node: Element, x = 100) => fireEvent.pointerDown(node, at(x))
const move = (node: Element, x: number) => fireEvent.pointerMove(node, at(x))
const up = (node: Element, x: number) => fireEvent.pointerUp(node, at(x))

describe("ручка ширини: перетягування", () => {
  it("пише змінну не частіше разу за кадр і один раз віддає ширину", () => {
    const { handle, holder, value, onRelease } = setup()
    const write = vi.spyOn(holder.current!.style, "setProperty")
    down(handle)
    move(handle, 110)
    move(handle, 120)
    move(handle, 150)
    expect(write).not.toHaveBeenCalled()
    flush()
    expect(write).toHaveBeenCalledTimes(1)
    expect(value()).toBe("250px")
    up(handle, 160)
    flush()
    expect(value()).toBe("260px")
    expect(onRelease.mock.calls).toEqual([[260]])
  })

  it("натиск без руху нічого не пише й не віддає", () => {
    const { handle, value, onRelease } = setup()
    down(handle)
    up(handle, 100)
    expect(value()).toBe(TOKEN)
    expect(onRelease).not.toHaveBeenCalled()
  })

  it("повернення на місце лишає попереднє значення й не віддає", () => {
    const { handle, value, onRelease } = setup()
    down(handle)
    move(handle, 150)
    flush()
    up(handle, 100)
    expect(value()).toBe(TOKEN)
    expect(onRelease).not.toHaveBeenCalled()
  })

  it.each([
    [-10_000, 60],
    [10_000, 2000],
  ])("тримає межі: %d → %d", (x, width) => {
    const { handle, onRelease } = setup()
    down(handle)
    up(handle, x)
    expect(onRelease.mock.calls).toEqual([[width]])
  })

  it.each([
    ["друга кнопка", { button: 2 }],
    ["другий палець", { isPrimary: false }],
  ])("%s не починає руху", (_, extra) => {
    const { handle, value, onRelease } = setup()
    fireEvent.pointerDown(handle, { ...at(100), ...extra })
    move(handle, 150)
    flush()
    up(handle, 150)
    expect(value()).toBe(TOKEN)
    expect(onRelease).not.toHaveBeenCalled()
  })

  it("чужий вказівник руху не веде й не завершує", () => {
    const { handle, value, onRelease } = setup()
    down(handle)
    fireEvent.pointerMove(handle, at(180, 2))
    flush()
    fireEvent.pointerUp(handle, at(180, 2))
    expect(value()).toBe(TOKEN)
    expect(onRelease).not.toHaveBeenCalled()
    up(handle, 110)
    expect(onRelease.mock.calls).toEqual([[210]])
  })

  it("позначає body на час руху", () => {
    const { handle } = setup()
    down(handle)
    expect(document.body.classList.contains("simetra-resizing")).toBe(true)
    up(handle, 100)
    expect(document.body.classList.contains("simetra-resizing")).toBe(false)
  })
})

describe("ручка ширини: обрив", () => {
  const aborts = [
    [
      "pointercancel",
      (node: Element) => fireEvent.pointerCancel(node, at(150)),
    ],
    [
      "lostpointercapture",
      (node: Element) => fireEvent.lostPointerCapture(node, at(150)),
    ],
    ["Escape", (node: Element) => fireEvent.keyDown(node, { key: "Escape" })],
  ] as const

  describe.each(aborts)("%s", (_, abort) => {
    it.each([
      ["токен", TOKEN, "250px"],
      ["ширину людини", "320px", "370px"],
      ["відсутність значення", null, "250px"],
    ])("вертає %s, без виклику", (_, initial, moved) => {
      const { handle, value, onRelease } = setup({ initial })
      down(handle)
      move(handle, 150)
      flush()
      expect(value()).toBe(moved)
      // Кадр, що чекає, після обриву не пише.
      move(handle, 170)
      abort(handle)
      flush()
      up(handle, 170)
      expect(value()).toBe(initial ?? "")
      expect(onRelease).not.toHaveBeenCalled()
      expect(frames.size).toBe(0)
      expect(document.body.classList.contains("simetra-resizing")).toBe(false)
    })
  })

  it("зникнення посеред руху не лишає слухача, кадру й класу", () => {
    const remove = vi.spyOn(window, "removeEventListener")
    const { handle, view, holder, onRelease } = setup()
    const node = holder.current!
    down(handle)
    move(handle, 150)
    flush()
    move(handle, 170)
    view.unmount()
    expect(frames.size).toBe(0)
    expect(node.style.getPropertyValue(VARIABLE)).toBe(TOKEN)
    expect(document.body.classList.contains("simetra-resizing")).toBe(false)
    expect(remove.mock.calls.map(([type]) => type)).toContain("keydown")
    expect(onRelease).not.toHaveBeenCalled()
  })

  it("Escape під час руху не закриває вікно навколо, а поза рухом закриває", () => {
    const onClose = vi.fn()
    const { handle } = setup({
      around: (tree) =>
        createElement(Dialog, { label: "Window", onClose }, tree),
    })
    down(handle)
    fireEvent.keyDown(handle, { key: "Escape" })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.keyDown(handle, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe("ручка ширини: клавіші й натиски", () => {
  it("стрілки діють на останню ширину, Shift — крок 40", () => {
    const { handle, value, onStep } = setup()
    // Кілька натисків без перемальовування між ними.
    act(() => {
      fireEvent.keyDown(handle, { key: "ArrowRight" })
      fireEvent.keyDown(handle, { key: "ArrowRight" })
      fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true })
    })
    expect(onStep.mock.calls).toEqual([[210], [220], [180]])
    expect(value()).toBe("180px")
  })

  it("на межі стрілка нічого не віддає", () => {
    const { handle, onStep } = setup({ initial: "60px" })
    fireEvent.keyDown(handle, { key: "ArrowLeft" })
    expect(onStep).not.toHaveBeenCalled()
  })

  it("Enter і подвійний натиск — підбір", () => {
    const { handle, onFit } = setup()
    fireEvent.keyDown(handle, { key: "Enter" })
    fireEvent.doubleClick(handle)
    expect(onFit).toHaveBeenCalledTimes(2)
  })

  it("натиски й клавіші не доходять до шапки й рядка", () => {
    const { handle, onSort, onRowKey } = setup()
    down(handle)
    up(handle, 100)
    fireEvent.click(handle)
    fireEvent.doubleClick(handle)
    for (const key of ["ArrowLeft", "ArrowDown", "Enter", " ", "Home"])
      fireEvent.keyDown(handle, { key })
    expect(onSort).not.toHaveBeenCalled()
    expect(onRowKey).not.toHaveBeenCalled()
  })

  it("Tab іде далі", () => {
    const { handle, onRowKey } = setup()
    fireEvent.keyDown(handle, { key: "Tab" })
    expect(onRowKey).toHaveBeenCalledTimes(1)
  })

  it("називає колонку й каже ширину та межі", () => {
    const { handle } = setup()
    expect(handle.getAttribute("aria-label")).toBe("Width of column “Name”")
    expect(handle.getAttribute("aria-orientation")).toBe("vertical")
    expect(handle.getAttribute("aria-valuemin")).toBe("60")
    expect(handle.getAttribute("aria-valuemax")).toBe("2000")
    expect(handle.getAttribute("aria-valuenow")).toBe("200")
    expect(handle.tabIndex).toBe(0)
    fireEvent.keyDown(handle, { key: "ArrowRight" })
    expect(handle.getAttribute("aria-valuenow")).toBe("210")
  })

  it("схована шапка ширини не показує: каже задану", () => {
    limit = 0
    const { handle } = setup({ width: 340 })
    expect(handle.getAttribute("aria-valuenow")).toBe("340")
  })
})

// Збережено 960, а закріпленій видно лише 678.
describe("ручка ширини: показано менше, ніж збережено", () => {
  const capped = () => {
    limit = 678
    return setup({ initial: "960px", width: 960 })
  }

  it("стрілка ліворуч рахує від показаної, і диктор чує її ж", () => {
    const { handle, value, onStep } = capped()
    expect(handle.getAttribute("aria-valuenow")).toBe("678")
    fireEvent.keyDown(handle, { key: "ArrowLeft" })
    expect(onStep.mock.calls).toEqual([[668]])
    expect(value()).toBe("668px")
    expect(handle.getAttribute("aria-valuenow")).toBe("668")
  })

  it("рух за межу нічого не пише: збережена лишається для більшого екрана", () => {
    const { handle, value, onStep, onRelease } = capped()
    fireEvent.keyDown(handle, { key: "ArrowRight" })
    down(handle)
    move(handle, 400)
    flush()
    expect(handle.getAttribute("aria-valuenow")).toBe("678")
    up(handle, 400)
    expect(onStep).not.toHaveBeenCalled()
    expect(onRelease).not.toHaveBeenCalled()
    expect(value()).toBe("960px")
    expect(handle.getAttribute("aria-valuenow")).toBe("678")
  })

  it("рух ліворуч починається від показаної одразу", () => {
    const { handle, value, onRelease } = capped()
    down(handle)
    up(handle, 95)
    expect(onRelease.mock.calls).toEqual([[673]])
    expect(value()).toBe("673px")
  })

  it("зрушене пише те, що видно, а не те, куди дотягли", () => {
    limit = 678
    const { handle, onStep, onRelease } = setup({ initial: "670px" })
    fireEvent.keyDown(handle, { key: "ArrowRight" })
    expect(onStep.mock.calls).toEqual([[678]])
    fireEvent.keyDown(handle, { key: "ArrowLeft" })
    down(handle)
    up(handle, 900)
    expect(onRelease.mock.calls).toEqual([[678]])
  })
})
