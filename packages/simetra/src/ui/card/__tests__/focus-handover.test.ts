// @vitest-environment jsdom
import { beforeEach, expect, it } from "vitest"
import { leaveFocus, takeFocus } from "../focus-handover"

const card = (id: string) => {
  const root = document.createElement("div")
  root.id = id
  root.tabIndex = -1
  root.innerHTML =
    '<div data-field-slot="title"><input data-field="title" /></div><button>x</button>'
  document.body.append(root)
  return root
}
const field = (root: Element) =>
  root.querySelector<HTMLElement>('[data-field="title"]')!

beforeEach(() => document.body.replaceChildren())

/** Форма запису `key` зникла, а фокус стояв у її полі. */
function left(key = "1") {
  const form = card("form")
  field(form).focus()
  leaveFocus("Catalog.Task", key, form)
  form.remove()
  expect(document.activeElement).toBe(document.body)
}

it("the card of the saved record takes the focus into the same field, once", () => {
  left()
  const root = card("card")
  takeFocus("Catalog.Task", "1", root)
  expect(document.activeElement).toBe(field(root))
  field(root).blur()
  takeFocus("Catalog.Task", "1", root)
  expect(document.activeElement).toBe(document.body)
})

it("a card of another record leaves the focus alone", () => {
  left("2")
  takeFocus("Catalog.Task", "1", card("card"))
  expect(document.activeElement).toBe(document.body)
})

it("the focus the user has already put elsewhere stays there", () => {
  left()
  const search = document.createElement("input")
  document.body.append(search)
  search.focus()
  takeFocus("Catalog.Task", "1", card("card"))
  expect(document.activeElement).toBe(search)
})
