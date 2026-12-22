// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it } from "vitest"
import { en } from "simetra/ui/model"
import { EmptyState } from "../empty-state"
import { Notice } from "../notice"
import { Skeleton } from "../skeleton"

afterEach(cleanup)

describe("Notice", () => {
  it("tells the tone by the glyph too, not only by the colour", () => {
    const glyph = (tone: "neutral" | "warning" | "danger") => {
      const { container } = render(createElement(Notice, { tone }, "text"))
      const svg = container.querySelector("svg")
      cleanup()
      return svg === null ? "" : svg.innerHTML
    }
    expect(glyph("neutral")).toBe("")
    expect(glyph("warning")).not.toBe("")
    expect(glyph("danger")).not.toBe("")
    expect(glyph("danger")).not.toBe(glyph("warning"))
  })

  it("carries the text, the code to copy and the actions", () => {
    const { container } = render(
      createElement(Notice, {
        tone: "danger",
        code: "a.b",
        actions: createElement("button", null, "act"),
        children: "text",
      })
    )
    expect(container.textContent).toContain("text")
    expect(
      [...container.querySelectorAll("button")].map((b) => b.textContent)
    ).toEqual([en["action.copyCode"], "act"])
  })
})

describe("Skeleton and EmptyState", () => {
  it("hides the skeleton from a screen reader", () => {
    const { container } = render(createElement(Skeleton, { lines: 2 }))
    expect(container.firstElementChild!.getAttribute("aria-hidden")).toBe(
      "true"
    )
    expect(container.querySelectorAll(".simetra-skeleton__bar")).toHaveLength(2)
  })

  it("shows the title and the action of an empty state", () => {
    const { container } = render(
      createElement(EmptyState, {
        title: "nothing",
        action: createElement("button", null, "create"),
      })
    )
    expect(container.textContent).toBe("nothingcreate")
    expect(container.querySelector("svg")!.getAttribute("aria-hidden")).toBe(
      "true"
    )
  })
})
