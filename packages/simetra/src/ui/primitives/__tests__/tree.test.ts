// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, StrictMode, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Tree, type TreeProps } from "../tree"

afterEach(cleanup)

type Shape = Record<string, readonly string[]>
const WHOLE: Shape = { "": ["a", "b"], a: ["a1", "a2"], a2: ["deep"] }

const wait = () =>
  act(async () => void (await new Promise((done) => setTimeout(done, 40))))

function open(shape: Shape, over: Partial<TreeProps> = {}, start?: string) {
  const asked: string[] = []
  const set: {
    shape(next: Shape, selected?: string): void
    redraw(): void
  } = { shape: () => {}, redraw: () => {} }
  function Host() {
    const [{ now, childrenOf }, setNow] = useState(() => made(shape))
    const [selected, setSelected] = useState(start)
    const [, redraw] = useState(0)
    set.redraw = () => redraw((n) => n + 1)
    set.shape = (next, key) => {
      setNow(made(next))
      if (key !== undefined) setSelected(key)
    }
    return createElement(
      "div",
      null,
      createElement("button", null, "outside"),
      createElement(Tree, {
        ...{ label: "Fields", roots: now[""]!, childrenOf, selected },
        itemOf: (key) => ({
          ...{ name: `Field ${key}`, content: key },
          isOpenable: over.isWhole ? undefined : now[key] !== undefined,
          isDisabled: key === "b",
        }),
        onSelect: setSelected,
        ...over,
      })
    )
  }
  const made = (now: Shape) => ({
    now,
    childrenOf: (key: string) => {
      asked.push(key)
      return now[key] ?? []
    },
  })
  const view = render(createElement(StrictMode, null, createElement(Host)))
  const row = (key: string) =>
    view.container.querySelector<HTMLElement>(`[data-key="${key}"]`)!
  return {
    ...{ view, row, asked },
    rows: () =>
      [...view.container.querySelectorAll('[role="treeitem"]')].map(
        (one) => `${one.getAttribute("aria-level")}${one.textContent}`
      ),
    focused: () => document.activeElement?.getAttribute("data-key"),
    selected: () =>
      [...view.container.querySelectorAll('[aria-selected="true"]')].map(
        (one) => one.getAttribute("data-key")
      ),
    key: async (name: string) => {
      fireEvent.keyDown(document.activeElement!, { key: name, code: name })
      fireEvent.keyUp(document.activeElement!, { key: name, code: name })
      await wait()
    },
    redraw: () => act(() => set.redraw()),
    change: async (next: Shape, selected?: string) => {
      act(() => set.shape(next, selected))
      await wait()
    },
  }
}

describe("a whole tree", () => {
  it("the arrows walk everything, the choice goes with the focus, ← leads up", async () => {
    const o = open(WHOLE, { isWhole: true }, "a")
    await wait()
    expect(o.rows()).toEqual(["1a", "2a1", "2a2", "3deep", "1b"])
    o.row("a").focus()
    for (let i = 0; i < 3; i++) await o.key("ArrowDown")
    expect([o.focused(), o.selected()]).toEqual(["deep", ["deep"]])
    await o.key("ArrowLeft")
    expect([o.focused(), o.selected()]).toEqual(["a2", ["a2"]])
    await o.key("ArrowRight")
    expect(o.focused()).toBe("deep")
    await o.key("Home")
    await o.key("ArrowLeft")
    expect(o.focused()).toBe("a")
    expect(o.rows()).toHaveLength(5)
    await o.key("End")
    expect(o.focused()).toBe("b")
  })

  it("a reader hears the name, the level and the place; Tab stops once", async () => {
    const o = open(WHOLE, { isWhole: true }, "a2")
    await wait()
    const at = (name: string) => o.row("a2").getAttribute(name)
    expect(o.view.container.querySelector('[role="tree"]')!.ariaLabel).toBe(
      "Fields"
    )
    expect(
      ["aria-label", "aria-level", "aria-posinset", "aria-setsize"].map(at)
    ).toEqual(["Field a2", "2", "2", "2"])
    expect(
      [...o.view.container.querySelectorAll('[tabindex="0"]')].map((one) =>
        one.getAttribute("data-key")
      )
    ).toEqual(["a2"])
    expect(o.row("b").getAttribute("aria-disabled")).toBe("true")
  })

  // Мутація: дерево забирає фокус після кожної зміни.
  it("a change from outside leaves the focus where it is and shows the chosen item", async () => {
    const seen = vi.fn()
    Element.prototype.scrollIntoView = function () {
      seen(this.getAttribute("data-key"))
    }
    const o = open(WHOLE, { isWhole: true }, "a2")
    await wait()
    const button = o.view.getByText("outside")
    button.focus()
    await o.change({ "": ["a2", "a", "b"], a: ["a1"], a2: ["deep"] })
    expect(o.rows()).toEqual(["1a2", "2deep", "1a", "2a1", "1b"])
    expect(o.selected()).toEqual(["a2"])
    expect(document.activeElement).toBe(button)
    expect(seen).toHaveBeenLastCalledWith("a2")
  })

  // Мутації: борг фокуса лишається після натиску, який нічого не вилучив; дерево
  // гортає на кожен рендер.
  it("a Delete that takes nothing leaves no debt: the focus and the scroll stay the person's", async () => {
    let seen = 0
    Element.prototype.scrollIntoView = () => void seen++
    const o = open(WHOLE, { isWhole: true, onDelete: () => false }, "a2")
    await wait()
    o.row("a2").focus()
    await o.key("Delete")
    const button = o.view.getByText("outside")
    button.focus()
    const before = seen
    o.redraw()
    await wait()
    expect(document.activeElement).toBe(button)
    expect(seen).toBe(before)
  })

  it("the focus chooses however it came; → on a leaf leads nowhere", async () => {
    const o = open(WHOLE, { isWhole: true })
    await wait()
    act(() => o.row("a").focus())
    await wait()
    expect(o.selected()).toEqual(["a"])
    await o.key("ArrowRight")
    expect(o.focused()).toBe("a1")
    await o.key("ArrowRight")
    expect(o.focused()).toBe("a1")
    // Фокус, який хтось вернув на старий рядок, вибраного не міняє.
    act(() => o.row("b").focus())
    await wait()
    expect(o.selected()).toEqual(["a1"])
  })

  it("another item is brought into sight before the selected one", async () => {
    const seen: (string | null)[] = []
    Element.prototype.scrollIntoView = function () {
      seen.push(this.getAttribute("data-key"))
    }
    open(WHOLE, { isWhole: true, alsoShown: "b" }, "a1")
    await wait()
    expect(seen.slice(-2)).toEqual(["b", "a1"])
  })

  it("Delete takes the item away and the focus stays in the tree", async () => {
    const o = open(
      WHOLE,
      {
        isWhole: true,
        onDelete: () => {
          void o.change({ "": ["a", "b"], a: ["a1"] }, "a")
          return true
        },
      },
      "a2"
    )
    await wait()
    o.row("a2").focus()
    await o.key("Delete")
    await wait()
    expect([o.focused(), o.selected()]).toEqual(["a", ["a"]])
  })
})

describe("a tree a person opens", () => {
  it("asks about the children of an open item only", async () => {
    const o = open(WHOLE, {}, "a")
    await wait()
    expect(o.rows()).toEqual(["1a", "1b"])
    expect(new Set(o.asked)).toEqual(new Set())
    o.row("a").focus()
    await o.key("ArrowRight")
    expect(o.rows()).toEqual(["1a", "2a1", "2a2", "1b"])
    expect(o.row("a").getAttribute("aria-expanded")).toBe("true")
    expect(o.asked).not.toContain("a2")
    await o.key("ArrowLeft")
    expect(o.rows()).toEqual(["1a", "1b"])
  })

  it("a press chooses, the sign opens, Enter and a double press take", async () => {
    const onTake = vi.fn()
    const o = open(WHOLE, { onTake })
    await wait()
    fireEvent.click(o.row("a"))
    await wait()
    expect([o.selected(), o.rows().length]).toEqual([["a"], 2])
    const sign = () => o.row("a").querySelector('[aria-hidden="true"]')!
    fireEvent.click(sign())
    await wait()
    expect(o.rows()).toHaveLength(4)
    fireEvent.doubleClick(sign())
    expect(onTake).not.toHaveBeenCalled()
    fireEvent.doubleClick(o.row("a1"))
    expect(onTake).toHaveBeenLastCalledWith("a1")
    o.row("a").focus()
    await o.key("Enter")
    expect(onTake).toHaveBeenLastCalledWith("a")
  })
})
