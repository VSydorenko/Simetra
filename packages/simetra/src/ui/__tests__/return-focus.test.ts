// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement, useRef, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { afterEach, describe, expect, it } from "vitest"
import { useReturnFocus } from "../return-focus"

afterEach(cleanup)

// Список вибору картки живе в порталі `body`: у DOM він поза хостом, а в дереві
// React — усередині.
function Host(props: { popup: boolean; children?: ReactNode }) {
  const root = useRef<HTMLDivElement | null>(null)
  const onFocus = useReturnFocus(() => () => [root.current])
  return createElement(
    "div",
    { ref: root, tabIndex: -1, "data-testid": "host", onFocus },
    props.popup
      ? createPortal(
          createElement("button", { "data-testid": "item" }),
          document.body
        )
      : null,
    props.children
  )
}

describe("useReturnFocus", () => {
  it("повертає фокус на хост, коли зник елемент у порталі", () => {
    const view = render(createElement(Host, { popup: true }))
    const item = view.getByTestId("item")
    expect(view.getByTestId("host").contains(item)).toBe(false)
    item.focus()
    view.rerender(createElement(Host, { popup: false }))
    expect(item.isConnected).toBe(false)
    expect(document.activeElement).toBe(view.getByTestId("host"))
  })

  it("не забирає фокуса в того, хто взяв його в тому самому commit", () => {
    const next = createElement("input", {
      "data-testid": "next",
      ref: (node: HTMLElement | null) => node?.focus(),
    })
    const view = render(createElement(Host, { popup: true }))
    view.getByTestId("item").focus()
    view.rerender(createElement(Host, { popup: false }, next))
    expect(document.activeElement).toBe(view.getByTestId("next"))
  })

  it("фокуса поза хостом не чіпає", () => {
    const outside = document.body.appendChild(document.createElement("button"))
    const view = render(createElement(Host, { popup: true }))
    outside.focus()
    outside.remove()
    view.rerender(createElement(Host, { popup: false }))
    expect(document.activeElement).toBe(document.body)
  })
})
