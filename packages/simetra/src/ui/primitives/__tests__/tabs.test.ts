// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, useState } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, expect, it, vi } from "vitest"
import { Tabs, type TabItem } from "../tabs"

afterEach(cleanup)

const field = (label: string) =>
  createElement("input", { "aria-label": label, defaultValue: "" })
const MAIN: TabItem = { id: "main", title: "Main", content: field("name") }
const MORE: TabItem = { id: "more", title: "More", content: field("phone") }

function Host(props: {
  items: readonly TabItem[]
  onChange(id: string): void
}) {
  const [value, setValue] = useState("main")
  return createElement(Tabs, {
    label: "Parts",
    items: props.items,
    value,
    onChange: (id) => {
      props.onChange(id)
      setValue(id)
    },
  })
}

function mount(items: readonly TabItem[]) {
  const onChange = vi.fn()
  const view = render(createElement(Host, { items, onChange }))
  return {
    onChange,
    show: (next: readonly TabItem[]) =>
      view.rerender(createElement(Host, { items: next, onChange })),
  }
}
const open = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole("tab", { name }))

it("a closed tab keeps what its field holds", () => {
  mount([MAIN, MORE])
  const name = screen.getByLabelText<HTMLInputElement>("name")
  name.value = "half"
  open("More")
  expect(screen.queryByRole("textbox", { name: "name" })).toBeNull()
  expect(screen.getByRole("textbox", { name: "phone" })).toBeTruthy()
  open("Main")
  expect(screen.getByRole("textbox", { name: "name" })).toBe(name)
  expect(name.value).toBe("half")
})

it("a tab that lives while open has no content before and after", () => {
  mount([MAIN, { ...MORE, whileOpen: true }])
  expect(screen.queryByLabelText("phone")).toBeNull()
  open("More")
  expect(screen.getByLabelText("phone")).toBeTruthy()
  open("Main")
  expect(screen.queryByLabelText("phone")).toBeNull()
})

it("one tab has no strip, and the second one does not remount the first", () => {
  const { show } = mount([MAIN])
  const name = screen.getByLabelText("name")
  expect(screen.queryByRole("tablist")).toBeNull()
  expect(screen.queryByRole("tabpanel")).toBeNull()
  show([MAIN, MORE])
  expect(screen.getAllByRole("tab")).toHaveLength(2)
  expect(screen.getByRole("tabpanel", { name: "Main" })).toBeTruthy()
  expect(screen.getByLabelText("name")).toBe(name)
})

it("the open tab is gone: the first one is open", () => {
  const { show } = mount([MAIN, MORE, { ...MORE, id: "last", title: "Last" }])
  open("More")
  show([MAIN, { ...MORE, id: "last", title: "Last" }])
  expect(
    screen.getByRole("tab", { name: "Main" }).getAttribute("aria-selected")
  ).toBe("true")
  expect(screen.getByRole("textbox", { name: "name" })).toBeTruthy()
})

it("a mark is a part of the name of the tab", () => {
  mount([MAIN, { ...MORE, mark: "has an error" }])
  expect(screen.getByRole("tab", { name: "More, has an error" })).toBeTruthy()
})

it("the server gives the open tab and hides the closed one", () => {
  const html = renderToString(
    createElement(Tabs, {
      label: "Parts",
      items: [MAIN, MORE],
      value: "main",
      onChange: () => {},
    })
  )
  const page = document.createElement("div")
  page.innerHTML = html
  const hidden = (label: string) =>
    page.querySelector(`[aria-label="${label}"]`)!.closest("[hidden]") !== null
  expect([hidden("name"), hidden("phone")]).toEqual([false, true])
})
