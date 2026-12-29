// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, within } from "@testing-library/react"
import type { ReportNode, ReportSettings } from "simetra/model"
import { createElement, StrictMode, useState } from "react"
import { afterEach, describe, expect, it } from "vitest"
import { MessagesProvider } from "../../../messages"
import { en } from "../../../model/messages"
import type { FieldChoice, FieldChoices } from "../field-choice"
import { FieldWindow } from "../field-window"
import {
  REPORT_KEY,
  structureOf,
  withKeys,
  withoutKeys,
  type StructureInsert,
  type StructureParts,
} from "../structure"
import { StructureTree } from "../structure-tree"

afterEach(cleanup)
const wait = () =>
  act(async () => void (await new Promise((done) => setTimeout(done, 40))))

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const NAMES: Record<string, string> = {
  ...{ [id(1)]: "Client", [id(2)]: "Product", [id(3)]: "Store" },
  ...{ [id(4)]: "Country", [id(5)]: "Group" },
}
const node = (n: number, ...rows: ReportNode[]): ReportNode => ({
  field: id(n),
  ...(rows.length === 0 ? {} : { rows }),
})

function open(start: StructureParts, at?: number) {
  const inserts: StructureInsert[] = []
  let now: StructureParts = []
  function Host() {
    const [parts, setParts] = useState(() => withKeys(start))
    const [selected, setSelected] = useState(
      () =>
        [...structureOf(parts).values()].find(
          (one) => one.kind === "field" && one.field.field === id(at ?? 0)
        )?.key ?? REPORT_KEY
    )
    now = parts
    const settings: ReportSettings = {
      ...{ variant: id(80), period: { named: "thisMonth" }, parts },
      measures: [id(70)],
    }
    return createElement(StructureTree, {
      ...{ settings, selected, onSelect: setSelected },
      faceOf: (item) => ({
        name:
          item.kind === "field"
            ? NAMES[item.field.field]!
            : item.kind === "side"
              ? item.side
              : item.kind === "part"
                ? `Part ${item.at + 1}`
                : "Whole report",
      }),
      onChange: (next) => {
        setParts(next.parts)
        setSelected(next.selected)
      },
      onInsert: (insert) => void inserts.push(insert),
    })
  }
  const view = render(
    createElement(
      StrictMode,
      null,
      createElement(MessagesProvider, { locale: "en" }, createElement(Host))
    )
  )
  const button = (press: string) =>
    view.container.querySelector<HTMLElement>(`[data-press="${press}"]`)!
  return {
    ...{ view, button, inserts },
    parts: () => withoutKeys(now),
    row: (name: string) =>
      [
        ...view.container.querySelectorAll<HTMLElement>('[role="treeitem"]'),
      ].find(
        (one) => one.querySelector(".simetra-tree__name")!.textContent === name
      )!,
    hint: () =>
      view.container.querySelector(".simetra-structure__hint")!.textContent,
    status: () => within(view.container).getByRole("status").textContent,
    press: async (press: string) => {
      button(press).focus()
      fireEvent.click(button(press))
      await wait()
    },
  }
}

describe("the structure", () => {
  it("a press moves the selected field, says where it stands now and keeps the focus", async () => {
    const o = open([{ rows: [node(1), node(2, node(3))] }], 2)
    await wait()
    await o.press("in")
    expect(o.parts()).toEqual([{ rows: [node(1, node(2, node(3)))] }])
    expect(o.status()).toBe("“Product” is now in “Client”: 1 of 1")
    expect(o.hint()).toBe("“Product” is now in “Client”: 1 of 1")
    expect(document.activeElement).toBe(o.button("in"))
    expect(o.button("up").getAttribute("aria-label")).toBe(
      en["report.noNeighbour"]
    )
    // Далі нікуди: кнопка вимкнена, а фокус на ній.
    expect(o.button("in").getAttribute("aria-disabled")).toBe("true")
    await o.press("swapUp")
    expect(o.parts()).toEqual([{ rows: [node(2, node(1, node(3)))] }])
  })

  it("the line says what a button would do to whom; a reader hears only what was done", async () => {
    const o = open([{ rows: [node(1, node(2, node(3)))] }], 2)
    await wait()
    expect(o.hint()).toBe("“Add a field” puts it inside “Product”.")
    fireEvent.mouseOver(o.button("remove"))
    expect(o.hint()).toBe("Take away “Product” and the fields inside: 1")
    expect(o.button("swapUp").getAttribute("aria-label")).toBe(
      "Swap with «Client»"
    )
    expect(o.status()).toBe("")
    fireEvent.mouseLeave(o.button("remove").closest('[role="group"]')!)
    await o.press("remove")
    expect(o.parts()).toEqual([{ rows: [node(1)] }])
    expect(o.status()).toBe("Taken away: Product")
  })

  it("the only list or table is not taken away, and that is said", async () => {
    const o = open([{ rows: [node(1)] }])
    await wait()
    fireEvent.click(o.row("Part 1"))
    await wait()
    expect(o.button("remove").getAttribute("aria-disabled")).toBe("true")
    expect(o.button("remove").getAttribute("aria-label")).toBe(
      en["report.lastPart"]
    )
  })

  it("a move the report would not take is off and says why", async () => {
    // Сусіди з тим самим полем — можна, а одне в одному вже ні.
    const o = open([{ rows: [node(1), node(1)] }])
    await wait()
    fireEvent.click(
      o.view.container.querySelectorAll<HTMLElement>('[aria-level="3"]')[1]!
    )
    await wait()
    expect(o.button("in").getAttribute("aria-disabled")).toBe("true")
    expect(o.button("in").getAttribute("aria-label")).toBe(
      "“Client” would then stand inside itself."
    )
    expect(o.button("up").getAttribute("aria-disabled")).not.toBe("true")
  })

  it("the buttons ask for a field for the selected place", async () => {
    const o = open([{ rows: [node(1)], cols: [] }], 1)
    await wait()
    for (const press of ["add", "above", "instead", "newList", "newTable"])
      await o.press(press)
    expect(o.inserts).toEqual([
      ...["inside", "above", "instead", "newList", "newTable"],
    ])
    fireEvent.click(o.row("cols"))
    await wait()
    expect(o.hint()).toBe(en["report.hintAddCols"])
    expect(o.button("above").getAttribute("aria-disabled")).toBe("true")
    expect(o.row("cols").getAttribute("aria-label")).toBe("cols, no fields yet")
  })

  it("a full report takes no more tables", async () => {
    const o = open([1, 2, 3, 4].map((n) => ({ rows: [node(n)] })))
    await wait()
    for (const press of ["newList", "newTable", "add"])
      expect(o.button(press).getAttribute("aria-disabled"), press).toBe("true")
    fireEvent.click(o.row("Client"))
    await wait()
    expect(o.button("add").getAttribute("aria-disabled")).not.toBe("true")
  })

  it("what a place has of its own is marked, for a reader too; Delete takes away", async () => {
    const own = { measures: [id(70)], filters: [] }
    const o = open([{ rows: [node(1), node(2)], ...own }], 2)
    await wait()
    expect(o.row("Part 1").getAttribute("aria-label")).toBe(
      "Part 1, measures of its own"
    )
    expect(
      [...o.row("Part 1").querySelectorAll("[data-mark]")].map((one) =>
        one.getAttribute("data-mark")
      )
    ).toEqual(["measures"])
    o.row("Product").focus()
    fireEvent.keyDown(o.row("Product"), { key: "Delete", code: "Delete" })
    await wait()
    expect(o.parts()[0]!.rows).toEqual([node(1)])
    expect(document.activeElement).toBe(o.row("Part 1"))
  })

  it("on a phone the same acts stand in a menu in words", async () => {
    const o = open([{ rows: [node(1, node(2))] }], 2)
    await wait()
    fireEvent.click(o.view.container.querySelector('[data-action="acts"]')!)
    await wait()
    const item = (press: string) =>
      document.querySelector<HTMLElement>(`[data-do="${press}"]`)!
    expect(item("out").textContent).toBe(en["report.moveOut"])
    expect(item("up").getAttribute("aria-disabled")).toBe("true")
    fireEvent.click(item("out"))
    await wait()
    expect(o.parts()).toEqual([{ rows: [node(1), node(2)] }])
  })
})

describe("the choice of a field", () => {
  const choice = (key: string, ...way: string[]): FieldChoice => ({
    ...{ key, title: way.at(-1)!, way, field: { field: key } },
    isOpenable: key === "client",
  })
  const CHOICES: FieldChoices = {
    roots: [choice("client", "Client"), choice("product", "Product")],
    childrenOf: ({ key }) =>
      key === "client" ? [choice("client/country", "Client", "Country")] : [],
    find: () => undefined,
  }
  async function choose() {
    const taken: string[] = []
    const asked: string[] = []
    let closed = 0
    render(
      createElement(
        MessagesProvider,
        { locale: "en" },
        createElement(FieldWindow, {
          ...{ title: "Add a field", choices: CHOICES },
          refusalOf: ({ key }) => {
            asked.push(key)
            return key === "product" ? "Taken." : undefined
          },
          onTake: ({ key }) => void taken.push(key),
          onClose: () => void closed++,
        })
      )
    )
    await wait()
    const window = document.querySelector<HTMLElement>(
      '[data-region="report-fields"]'
    )!
    const input = window.querySelector("input")!
    return {
      ...{ window, input, taken, asked, closed: () => closed },
      take: window.querySelector<HTMLElement>('[data-action="take"]')!,
      rows: () =>
        [...window.querySelectorAll(".simetra-tree__name")].map(
          (one) => one.textContent
        ),
      row: (key: string) =>
        window.querySelector<HTMLElement>(`[data-key="${key}"]`)!,
      type: async (value: string) => {
        fireEvent.change(input, { target: { value } })
        await wait()
      },
    }
  }

  it("starts in the search; ↓ leads into the tree, Enter takes", async () => {
    const o = await choose()
    expect(document.activeElement).toBe(o.input)
    expect(o.rows()).toEqual(["Client", "Product"])
    fireEvent.keyDown(o.input, { key: "ArrowDown" })
    expect(document.activeElement).toBe(o.row("client"))
    await wait()
    expect(o.row("client").getAttribute("aria-selected")).toBe("true")
    for (const key of ["ArrowRight", "ArrowDown", "Enter"]) {
      fireEvent.keyDown(document.activeElement!, { key, code: key })
      fireEvent.keyUp(document.activeElement!, { key, code: key })
      await wait()
    }
    expect(o.taken).toEqual(["client/country"])
    // Причину рахують раз на рядок, а не на кожен крок стрілки.
    expect(o.asked).toHaveLength(new Set(o.asked).size)
  })

  it("the search shows the whole way and says when there is nothing", async () => {
    const o = await choose()
    await o.type("coun client")
    expect(o.rows()).toEqual(["Client.Country"])
    fireEvent.click(o.row("client/country"))
    await wait()
    fireEvent.click(o.take)
    expect(o.taken).toEqual(["client/country"])
    await o.type("nothing")
    expect(o.rows()).toEqual([])
    expect(within(o.window).getByRole("status").textContent).toBe(
      en["report.fieldsNone"]
    )
    expect(o.take.getAttribute("aria-disabled")).toBe("true")
  })

  it("a field that cannot stand here takes the focus and says why, and is not taken", async () => {
    const o = await choose()
    fireEvent.click(o.row("product"))
    await wait()
    expect(o.row("product").getAttribute("aria-label")).toBe("Product. Taken.")
    expect(o.window.querySelector("footer")!.textContent).toContain("Taken.")
    fireEvent.doubleClick(o.row("product"))
    fireEvent.click(o.take)
    expect(o.taken).toEqual([])
  })
})
