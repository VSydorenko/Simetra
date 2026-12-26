// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it } from "vitest"
import { blockInput } from "../block-input"
import { Tabs } from "../primitives/tabs"

const blocked = (selector: string) =>
  document.querySelector(selector)!.closest("[inert]") !== null

function page(html: string): Element {
  document.body.innerHTML = `<main>${html}</main>`
  return document.querySelector("main")!
}

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
})

it("leaves out what a screen reader has to say, at any depth, and what keep names", () => {
  const undo = blockInput(
    page(
      `<input id="a"><section><i id="b"></i><p><b aria-live="polite"></b>
       <b role="status"></b><b role="alert"></b><b role="log"></b>
       <output></output></p></section><button id="menu"></button>`
    ),
    { keep: "#menu" }
  )
  for (const input of ["#a", "#b"]) expect(blocked(input), input).toBe(true)
  for (const live of [
    "[aria-live]",
    "[role=status]",
    "[role=alert]",
    "[role=log]",
    "output",
    "#menu",
  ])
    expect(blocked(live), live).toBe(false)
  undo()
  expect(document.querySelectorAll("[inert]")).toHaveLength(0)
})

it("follow: a field that comes later is covered, a live region that comes later is not", async () => {
  const root = page(`<div id="part"><input></div>`)
  const undo = blockInput(root, { follow: true })
  root.insertAdjacentHTML("beforeend", `<input id="late">`)
  root
    .querySelector("#part")!
    .insertAdjacentHTML("beforeend", `<p role="alert"></p>`)
  await Promise.resolve()
  expect(blocked("#late")).toBe(true)
  expect(blocked("#part input")).toBe(true)
  expect(blocked("[role=alert]")).toBe(false)
  undo()
  root.insertAdjacentHTML("beforeend", `<input id="after">`)
  await Promise.resolve()
  expect(document.querySelectorAll("[inert]")).toHaveLength(0)
})

it("an element held twice is free only after the second undo; a mark of the page stays", () => {
  const root = page(`<input id="a"><div id="own" inert></div>`)
  const first = blockInput(root)
  const second = blockInput(root)
  first()
  expect(blocked("#a")).toBe(true)
  second()
  expect(blocked("#a")).toBe(false)
  expect(blocked("#own")).toBe(true)
})

// Закриту вкладку Base UI тримає в DOM і сам робить `inert`.
it("the closed tab of a card keeps its own mark after the undo; the open one is live again", () => {
  const panel = (id: string) => ({
    id,
    title: id,
    content: createElement("input", { id }),
  })
  const { container } = render(
    createElement(Tabs, {
      label: "Parts",
      items: [panel("open"), panel("closed")],
      value: "open",
      onChange: () => {},
    })
  )
  expect(blocked("#closed")).toBe(true)
  const undo = blockInput(container, { follow: true })
  expect(blocked("#open")).toBe(true)
  undo()
  expect(blocked("#open")).toBe(false)
  expect(blocked("#closed")).toBe(true)
})
