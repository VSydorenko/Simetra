// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { createElement, useRef, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Dialog } from "../dialog"
import { MessagesProvider } from "../../messages"
import { Menu, MenuAt, type MenuItem, type MenuNode } from "../menu"

afterEach(cleanup)

function mount(items: readonly MenuItem[]) {
  render(createElement(Menu, { label: "More actions", items }))
  return screen.queryByRole("button", { name: "More actions" })
}
const open = async (button: HTMLElement) => {
  act(() => button.focus())
  fireEvent.click(button)
  return screen.findByRole("menu")
}

it("no actions — no button", () => {
  expect(mount([])).toBeNull()
})

it("an action runs once, after the menu is gone and the focus is back", async () => {
  const seen = vi.fn<(menu: Element | null, focus: Element | null) => void>()
  const button = mount([
    {
      id: "mark",
      label: "Mark",
      onSelect: () =>
        seen(document.querySelector('[role="menu"]'), document.activeElement),
    },
  ])!
  await open(button)
  fireEvent.click(screen.getByRole("menuitem", { name: "Mark" }))
  await waitFor(() => expect(seen).toHaveBeenCalled())
  expect(seen.mock.calls).toEqual([[null, button]])
  // Закрите без вибору попередньої дії не повторює.
  await open(button)
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
  expect(seen).toHaveBeenCalledTimes(1)
  expect(document.activeElement).toBe(button)
})

it("a disabled action does not run", async () => {
  const onSelect = vi.fn()
  const button = mount([
    { id: "mark", label: "Mark", disabled: true, onSelect },
  ])!
  await open(button)
  fireEvent.click(screen.getByRole("menuitem", { name: "Mark" }))
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
  expect(onSelect).not.toHaveBeenCalled()
})

it("«Esc» in a menu of a window closes the menu alone", async () => {
  const onClose = vi.fn()
  render(
    createElement(
      Dialog,
      { label: "Record", onClose },
      createElement(Menu, {
        label: "More actions",
        items: [{ id: "mark", label: "Mark", onSelect: () => {} }],
      })
    )
  )
  const button = screen.getByRole("button", { name: "More actions" })
  const menu = await open(button)
  fireEvent.keyDown(menu, { key: "Escape" })
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
  expect(onClose).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(button)
  fireEvent.keyDown(button, { key: "Escape" })
  expect(onClose).toHaveBeenCalledTimes(1)
})

describe("the record changes while the menu is closing", () => {
  let finish = () => {}
  beforeEach(() => {
    const animation = {
      finished: new Promise<void>((done) => (finish = done)),
      effect: { getTiming: () => ({ duration: 120, iterations: 1 }) },
    }
    Element.prototype.getAnimations = () => [animation as unknown as Animation]
  })
  afterEach(() => {
    delete (Element.prototype as Partial<Element>).getAnimations
  })

  /** Chooses «Mark»; `next` is what the menu has before it is gone. */
  async function chosen(next: readonly MenuItem[]) {
    const old = vi.fn()
    const menu = (items: readonly MenuItem[]) =>
      createElement(Menu, { label: "More actions", items })
    const view = render(menu([{ id: "mark", label: "Mark", onSelect: old }]))
    await open(screen.getByRole("button", { name: "More actions" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark" }))
    view.rerender(menu(next))
    await act(() => new Promise((done) => setTimeout(done, 20)))
    expect(document.querySelector('[role="menu"]')).not.toBeNull()
    await act(async () => {
      finish()
      await new Promise((done) => setTimeout(done, 20))
    })
    expect(old).not.toHaveBeenCalled()
  }

  it("the action is the one of the item as it is now", async () => {
    const onSelect = vi.fn()
    await chosen([{ id: "mark", label: "Mark", onSelect }])
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })

  it.each<[string, MenuItem]>([
    ["gone", { id: "unmark", label: "Remove the mark", onSelect: vi.fn() }],
    [
      "disabled",
      { id: "mark", label: "Mark", disabled: true, onSelect: vi.fn() },
    ],
  ])(
    "the item is %s: nothing runs, the menu shows what there is",
    async (_, item) => {
      await chosen([item])
      expect(item.onSelect).not.toHaveBeenCalled()
      expect(screen.getByRole("menuitem").textContent).toBe(item.label)
    }
  )
})

describe("a menu at an element, with branches", () => {
  const ran = vi.fn<(what: string) => void>()
  const leaf = (id: string, of: string) => ({
    ...{ id, label: `${of} ${id}`, onSelect: () => ran(`${of} ${id}`) },
  })
  // Однаковий `id` у двох гілках: дію вибирає шлях.
  const nodes: MenuNode[] = [
    leaf("open", "Main"),
    { id: "filter", label: "Filter", items: [leaf("a", "Filter")] },
    { id: "order", label: "Order", items: [leaf("a", "Order")] },
  ]
  function At() {
    const [open, setOpen] = useState(false)
    const cell = useRef<HTMLButtonElement>(null)
    return createElement(
      MessagesProvider,
      { locale: "en" },
      createElement("button", { ref: cell, onClick: () => setOpen(true) }, "7"),
      createElement(MenuAt<string>, {
        ...{ of: "cell", open, label: "Sum: 7", itemsOf: () => nodes },
        ...{ anchor: () => cell.current, onOpenChange: setOpen },
      })
    )
  }
  const names = () =>
    screen.getAllByRole("menuitem").map((item) => item.textContent)
  beforeEach(() => ran.mockClear())
  afterEach(() => {
    delete (window as Partial<Window>).matchMedia
  })

  it("an item of a branch runs by its path, and the focus is on the element", async () => {
    render(createElement(At))
    const cell = screen.getByText("7")
    await open(cell)
    expect(names()).toEqual(["Main open", "Filter", "Order"])
    fireEvent.click(screen.getByText("Order"))
    fireEvent.click(await screen.findByText("Order a"))
    await waitFor(() => expect(ran).toHaveBeenCalled())
    expect(ran.mock.calls).toEqual([["Order a"]])
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    expect(document.activeElement).toBe(cell)
  })

  it("with a finger a branch takes the place of the menu, and «Back» returns it", async () => {
    window.matchMedia = (() => ({ matches: true })) as never
    render(createElement(At))
    await open(screen.getByText("7"))
    fireEvent.click(screen.getByText("Filter"))
    expect(names()).toEqual(["Back", "Filter a"])
    fireEvent.click(screen.getByText("Back"))
    expect(names()).toEqual(["Main open", "Filter", "Order"])
    fireEvent.click(screen.getByText("Filter"))
    fireEvent.click(screen.getByText("Filter a"))
    await waitFor(() => expect(ran.mock.calls).toEqual([["Filter a"]]))
  })
})
