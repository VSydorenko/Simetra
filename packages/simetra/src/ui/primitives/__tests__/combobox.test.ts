// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { installStyles } from "../../__tests__/stylesheet"
import { Combobox, ComboboxList, ComboboxStatus } from "../combobox"

afterEach(cleanup)

const ITEMS = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta" },
]

/** The primitive with its state held outside, as a field holds it. */
function mount(initial: string | null = "a", accept = true) {
  const onChoose = vi.fn()
  const list: {
    set?: (next: typeof ITEMS) => void
    retext?: (next: string) => void
  } = {}
  function Host() {
    const [items, setItems] = useState(ITEMS)
    list.set = setItems
    const [suffix, setSuffix] = useState("")
    list.retext = setSuffix
    const [value, setValue] = useState(initial)
    const [open, setOpen] = useState(false)
    const [typed, setTyped] = useState<string | null>(null)
    const label = items.find((i) => i.value === value)?.label ?? ""
    return createElement(
      "form",
      null,
      createElement(
        Combobox,
        {
          "aria-labelledby": "l",
          name: "f",
          value,
          text: typed ?? label + suffix,
          open,
          onOpenChange: (next) => {
            setOpen(next)
            if (!next) setTyped(null)
          },
          onType: setTyped,
          onChoose: (next) => {
            onChoose(next)
            if (accept) {
              setValue(next)
              if (next !== null) setTyped(null)
            }
            return accept
          },
        },
        createElement(ComboboxStatus, null, "status text"),
        createElement(ComboboxList, { items })
      ),
      createElement("p", { id: "l" }, "Field"),
      createElement("button", { type: "button" }, "Elsewhere")
    )
  }
  render(createElement(Host))
  const input = screen.getByRole("combobox", { name: "Field" })
  act(() => input.focus())
  return {
    onChoose,
    input: input as HTMLInputElement,
    setItems: (next: typeof ITEMS) => act(async () => list.set!(next)),
    /** The text of the field changes by itself, as a re-read label does. */
    retext: (next: string) => act(async () => list.retext!(next)),
  }
}

const list = () => document.querySelector("[role=listbox]")
const key = (element: Element, name: string) =>
  act(async () => void fireEvent.keyDown(element, { key: name }))
const type = (element: Element, value: string) =>
  act(
    async () =>
      void fireEvent.input(element, {
        target: { value },
        inputType: "insertText",
      })
  )

describe("Combobox", () => {
  it("shows the label; typing opens the list and shows the typed text", async () => {
    const { input } = mount()
    expect(input.value).toBe("Alpha")
    expect(list()).toBeNull()
    await type(input, "Be")
    expect(input.value).toBe("Be")
    expect(input.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByRole("status").textContent).toContain("status text")
    expect(screen.getAllByRole("option")).toHaveLength(2)
  })

  it("arrows and Enter choose", async () => {
    const { input, onChoose } = mount()
    await key(input, "ArrowDown")
    await key(input, "ArrowDown")
    await key(input, "Enter")
    expect(onChoose.mock.calls).toEqual([["b"]])
    expect(input.value).toBe("Beta")
    expect(list()).toBeNull()
  })

  it("Enter does not take a row that slid under the highlight; an arrow makes the choice the user's", async () => {
    const { input, onChoose, setItems } = mount(null)
    await key(input, "ArrowDown")
    await key(input, "ArrowDown")
    const highlighted = () =>
      document.getElementById(input.getAttribute("aria-activedescendant") ?? "")
        ?.textContent
    expect(highlighted()).toBe("Beta")
    await setItems([ITEMS[0]!, { value: "n", label: "New" }, ITEMS[1]!])
    expect(highlighted()).toBe("New")
    await key(input, "Enter")
    expect(onChoose).not.toHaveBeenCalled()
    expect(list()).not.toBeNull()
    await key(input, "ArrowDown")
    expect(highlighted()).toBe("Beta")
    await key(input, "Enter")
    expect(onChoose.mock.calls).toEqual([["b"]])
  })

  // Зі зміною тексту поля (тут — підпису обраного) Base UI сам повідомляє про
  // пункт, що зайняв місце: це не вибір людини.
  it("Enter does not take that row when Base UI reports it itself", async () => {
    const { input, onChoose, setItems } = mount("a")
    await key(input, "ArrowDown")
    await key(input, "ArrowDown")
    const slid = [ITEMS[0]!, { value: "n", label: "New" }, ITEMS[1]!]
    await setItems(slid)
    await setItems([{ value: "a", label: "Alpha 2" }, ...slid.slice(1)])
    expect(input.value).toBe("Alpha 2")
    await key(input, "Enter")
    expect(onChoose).not.toHaveBeenCalled()
  })

  it("a row pointed at before the list closed is not the user's choice in the next one", async () => {
    const { input, onChoose, setItems } = mount(null)
    await key(input, "ArrowDown")
    await key(input, "ArrowDown")
    await key(input, "Escape")
    await key(input, "ArrowDown")
    await setItems([ITEMS[1]!, ITEMS[0]!])
    await key(input, "Enter")
    expect(onChoose).not.toHaveBeenCalled()
  })

  it("Enter takes the row the opening arrow highlighted", async () => {
    const { input, onChoose } = mount(null)
    await key(input, "ArrowDown")
    await key(input, "Enter")
    expect(onChoose.mock.calls).toEqual([["a"]])
  })

  it("only that first highlight is the user's: a row that takes its place is not", async () => {
    const { input, onChoose, setItems, retext } = mount(null)
    await key(input, "ArrowDown")
    await setItems([{ value: "n", label: "New" }, ...ITEMS])
    await retext("!")
    await key(input, "Enter")
    expect(onChoose).not.toHaveBeenCalled()
  })

  it("the mouse chooses", async () => {
    const { input, onChoose } = mount()
    await act(async () => void fireEvent.mouseDown(input))
    await act(
      async () =>
        void fireEvent.click(screen.getByRole("option", { name: "Beta" }))
    )
    expect(onChoose.mock.calls).toEqual([["b"]])
    expect(input.value).toBe("Beta")
    expect(list()).toBeNull()
  })

  it("Escape closes the list and gives the label back; on a closed list it keeps the value", async () => {
    const { input, onChoose } = mount()
    await type(input, "x")
    await key(input, "Escape")
    expect(list()).toBeNull()
    expect(input.value).toBe("Alpha")
    await key(input, "Escape")
    expect(input.value).toBe("Alpha")
    expect(onChoose).not.toHaveBeenCalled()
  })

  it("Tab away without a choice gives the label back", async () => {
    const { input, onChoose } = mount()
    await type(input, "Be")
    await act(async () => screen.getByText("Elsewhere").focus())
    expect(list()).toBeNull()
    expect(input.value).toBe("Alpha")
    expect(onChoose).not.toHaveBeenCalled()
  })

  it("erased text chooses null", async () => {
    const { input, onChoose } = mount()
    await type(input, "")
    expect(onChoose.mock.calls).toEqual([[null]])
    expect(input.value).toBe("")
    expect(document.querySelector<HTMLInputElement>('[name="f"]')!.value).toBe(
      ""
    )
  })

  it("a refused erasure keeps the value: the label returns on leaving the field", async () => {
    const { input, onChoose } = mount("a", false)
    await type(input, "")
    expect(onChoose.mock.calls).toEqual([[null]])
    expect(input.value).toBe("")
    await act(async () => screen.getByText("Elsewhere").focus())
    expect(input.value).toBe("Alpha")
    expect(document.querySelector<HTMLInputElement>('[name="f"]')!.value).toBe(
      "a"
    )
  })

  it("the list is not wider than the window on a narrow screen", async () => {
    const remove = installStyles("simetra-select__popup")
    try {
      const { input } = mount()
      await key(input, "ArrowDown")
      const popup = document.querySelector(".simetra-select__popup")!
      // jsdom не обчислює `var()`, тож судиться правило, що дістає перелік.
      const rules = [...document.head.querySelectorAll("style")]
        .flatMap((style) => style.textContent!.split("}"))
        .filter((rule) =>
          popup.matches(rule.split("{")[0]!.split("\n").at(-1)!.trim() || "x")
        )
      expect(rules.join()).toContain("max-width: var(--available-width)")
    } finally {
      remove()
    }
  })
})
