// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Button, type ButtonProps } from "../button"

afterEach(cleanup)

/** Кнопка надсилання у формі: лічимо натиски й надсилання. */
function inForm(props: ButtonProps) {
  const onClick = vi.fn()
  const onSubmit = vi.fn()
  const view = (next: ButtonProps) =>
    createElement(
      "form",
      {
        onSubmit: (event: { preventDefault(): void }) => {
          event.preventDefault()
          onSubmit()
        },
      },
      createElement(Button, { type: "submit", onClick, ...next }, "Go")
    )
  const { container, rerender } = render(view(props))
  return {
    button: container.querySelector("button")!,
    onClick,
    onSubmit,
    set: (next: ButtonProps) => rerender(view(next)),
  }
}

describe("Button", () => {
  it("is a button of type button with the secondary variant by default", () => {
    const { container } = render(createElement(Button, null, "Go"))
    const button = container.querySelector("button")!
    expect(button.getAttribute("type")).toBe("button")
    expect(button.getAttribute("data-variant")).toBe("secondary")
    expect(button.classList.contains("simetra-button")).toBe(true)
    expect(button.getAttribute("aria-busy")).toBeNull()
  })

  // І5: вимкнена чи зайнята кнопка не діє. Увімкнена спершу доводить, що
  // натиск і надсилання взагалі доходять.
  it.each([{ disabled: true }, { busy: true }])(
    "takes no press and submits nothing with %o",
    (off) => {
      const o = inForm({})
      fireEvent.click(o.button)
      expect(o.onClick).toHaveBeenCalledTimes(1)
      expect(o.onSubmit).toHaveBeenCalledTimes(1)
      o.set(off)
      fireEvent.click(o.button)
      expect(o.onClick).toHaveBeenCalledTimes(1)
      expect(o.onSubmit).toHaveBeenCalledTimes(1)
    }
  )

  it.each([{ disabled: true }, { busy: true }])(
    "keeps the focus and is aria-disabled, not disabled, with %o",
    (off) => {
      const o = inForm({})
      o.button.focus()
      o.set(off)
      expect(o.button.getAttribute("aria-disabled")).toBe("true")
      expect(o.button.hasAttribute("disabled")).toBe(false)
      expect(document.activeElement).toBe(o.button)
    }
  )

  it("says it is busy and keeps its label, which holds the width", () => {
    const o = inForm({ busy: true })
    expect(o.button.getAttribute("aria-busy")).toBe("true")
    expect(o.button.textContent).toBe("Go")
  })

  it("carries the markers of the application and keeps its own", () => {
    // Зі змінної: зайву властивість типи ловлять лише в літералі
    const props = {
      "data-provider": "acme",
      "data-variant": "mine",
      "aria-disabled": false,
      variant: "ghost",
      disabled: true,
    } as const
    const { container } = render(createElement(Button, props, "Go"))
    const button = container.querySelector("button")!
    expect(button.getAttribute("data-provider")).toBe("acme")
    expect(button.getAttribute("data-variant")).toBe("ghost")
    expect(button.getAttribute("aria-disabled")).toBe("true")
  })
})
