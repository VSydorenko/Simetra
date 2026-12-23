// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { en } from "simetra/ui/model"
import { CopyCodeButton } from "../../refusal"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** Те, що людина бачить на кнопці: прихована назва лише тримає ширину. */
const shown = (button: Element) =>
  [...button.querySelectorAll("span > span")]
    .filter((s) => (s as HTMLElement).style.visibility !== "hidden")
    .map((s) => s.textContent)
    .join("") || button.textContent

async function press(writeText: (code: string) => Promise<void>) {
  vi.stubGlobal("navigator", { clipboard: { writeText } })
  const { container, rerender } = render(
    createElement(CopyCodeButton, { code: "a.b" })
  )
  const button = container.querySelector("button")!
  await act(async () => void fireEvent.click(button))
  return { button, rerender }
}

describe("CopyCodeButton", () => {
  it("says copied after a success, over the label that holds the width", async () => {
    const writeText = vi.fn(() => Promise.resolve())
    const { button } = await press(writeText)
    expect(writeText).toHaveBeenCalledWith("a.b")
    expect(shown(button)).toBe(en["state.copied"])
    // Обидві назви в одній комірці: ширина не менша за початкову
    const [before, after] = [
      ...button.querySelectorAll<HTMLElement>("span > span"),
    ]
    expect(before!.textContent).toBe(en["action.copyCode"])
    expect(before!.getAttribute("aria-hidden")).toBe("true")
    expect(before!.style.gridArea).toBe(after!.style.gridArea)
  })

  it("keeps its label when the browser refuses", async () => {
    const { button } = await press(() => Promise.reject(new Error("denied")))
    expect(button.textContent).toBe(en["action.copyCode"])
  })

  it("keeps its label without a clipboard", () => {
    vi.stubGlobal("navigator", {})
    const { container } = render(createElement(CopyCodeButton, { code: "a.b" }))
    const button = container.querySelector("button")!
    fireEvent.click(button)
    expect(button.textContent).toBe(en["action.copyCode"])
  })

  it("does not say copied about another code", async () => {
    const { button, rerender } = await press(() => Promise.resolve())
    rerender(createElement(CopyCodeButton, { code: "c.d" }))
    expect(button.textContent).toBe(en["action.copyCode"])
  })
})
