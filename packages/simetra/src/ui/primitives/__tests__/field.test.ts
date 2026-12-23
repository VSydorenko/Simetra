// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, useState } from "react"
import { afterEach, describe, expect, it } from "vitest"
import { Field, type FieldControl } from "../field"
import { TextArea, TextInput } from "../input"
import { Switch } from "../switch"
import { TextField } from "../text-field"

afterEach(cleanup)

const CONTROLS = [
  ["TextInput", (c: FieldControl) => createElement(TextInput, c), "textbox"],
  ["TextArea", (c: FieldControl) => createElement(TextArea, c), "textbox"],
  ["Switch", (c: FieldControl) => createElement(Switch, c), "switch"],
] as const

describe("Field", () => {
  // Dom-testing-library рахує ім'я й опис так, як їх почує скринрідер.
  it.each(CONTROLS)("names and describes %s", (_, children, role) => {
    const view = (error?: string) =>
      createElement(Field, {
        label: "Title",
        error,
        children,
      })
    const { rerender } = render(view())
    const element = screen.getByRole(role, { name: "Title" })
    expect(element.hasAttribute("aria-invalid")).toBe(false)
    expect(element.hasAttribute("aria-describedby")).toBe(false)
    rerender(view("Too long"))
    // Той самий елемент: поява відмови не забирає фокусу й курсора.
    expect(
      screen.getByRole(role, { name: "Title", description: "Too long" })
    ).toBe(element)
    expect(element.getAttribute("aria-invalid")).toBe("true")
  })

  it("points the label of a read-only value nowhere", () => {
    const { container } = render(
      createElement(Field, { label: "Title", children: "abc" })
    )
    expect(container.querySelector("label")!.hasAttribute("for")).toBe(false)
    expect(container.textContent).toBe("Titleabc")
  })
})

describe("TextField", () => {
  it("is one native input with its label, refusal and native properties", () => {
    const { container, rerender } = render(
      createElement(TextField, {
        label: "Email",
        name: "email",
        type: "email",
        autoComplete: "username",
        inputMode: "email",
        required: true,
      })
    )
    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Email",
    })
    expect(container.querySelectorAll("input")).toHaveLength(1)
    expect(input.name).toBe("email")
    expect(input.type).toBe("email")
    expect(input.required).toBe(true)
    expect(input.getAttribute("autocomplete")).toBe("username")
    expect(input.getAttribute("inputmode")).toBe("email")
    rerender(createElement(TextField, { label: "Email", error: "Unknown" }))
    expect(
      screen.getByRole("textbox", { name: "Email", description: "Unknown" })
    ).toBe(input)
  })
})

describe("Switch", () => {
  it("is a native checkbox that takes a press", () => {
    function Host() {
      const [on, set] = useState(false)
      return createElement(Switch, {
        checked: on,
        onChange: (e) => set(e.target.checked),
      })
    }
    render(createElement(Host))
    const element = screen.getByRole<HTMLInputElement>("switch")
    expect(element.type).toBe("checkbox")
    fireEvent.click(element)
    expect(element.checked).toBe(true)
  })
})
