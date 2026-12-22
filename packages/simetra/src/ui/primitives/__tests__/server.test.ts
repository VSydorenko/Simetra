// Без jsdom: `window` і `navigator.clipboard` тут немає, як на сервері.
import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { en } from "simetra/ui/model"
import { CopyCodeButton } from "../../refusal"
import { Notice } from "../notice"
import { Select } from "../select"

describe("refusal parts on the server", () => {
  it("render without providers", () => {
    expect(typeof window).toBe("undefined")
    const html = renderToString(
      createElement(
        Notice,
        { tone: "danger", code: "a.b" },
        createElement("span", null, "text")
      )
    )
    expect(html).toContain("text")
    expect(html).toContain(en["action.copyCode"])
    expect(
      renderToString(createElement(CopyCodeButton, { code: "a.b" }))
    ).toContain(en["action.copyCode"])
  })
})

describe("Select on the server", () => {
  // Список іде порталом лише в браузері; значення видно вже в HTML сервера.
  it("renders the label of the value", () => {
    const html = renderToString(
      createElement(Select, {
        options: [{ value: "Open", label: "open-label" }],
        value: "Open",
        emptyLabel: "none",
        onChange: () => {},
      })
    )
    expect(html).toContain("open-label")
    expect(html).not.toContain("none<")
  })
})
