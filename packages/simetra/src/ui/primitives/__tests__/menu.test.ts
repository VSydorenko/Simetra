// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { Dialog } from "../dialog"
import { Menu, type MenuItem } from "../menu"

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
