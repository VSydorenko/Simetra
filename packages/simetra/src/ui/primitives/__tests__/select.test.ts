// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { createElement, Profiler, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Field } from "../field"
import { Select } from "../select"

afterEach(cleanup)

const options = () => [
  { value: "Open", label: "open" },
  { value: "Closed", label: "closed" },
]

/** A select in its field that keeps what the user chose. */
function mount(initial: string | null = "Open", name?: string) {
  const onChange = vi.fn()
  function Host() {
    const [value, set] = useState(initial)
    return createElement(
      "form",
      null,
      createElement(Field, {
        label: "Status",
        error: "Wrong",
        children: (control) =>
          createElement(Select, {
            ...control,
            name,
            // Нові об'єкти щокадру, як у хоста.
            options: options(),
            value,
            emptyLabel: "none",
            onChange: (next) => {
              onChange(next)
              set(next)
            },
          }),
      })
    )
  }
  const view = render(createElement(Host))
  return {
    onChange,
    form: view.container.querySelector("form")!,
    rerender: () => view.rerender(createElement(Host)),
    trigger: screen.getByRole("combobox", {
      name: "Status",
      description: "Wrong",
    }),
  }
}

// Після першого фокусу Base UI тримає в `body` і закритий список, прихований.
const popup = () => document.querySelector("[role=listbox][data-open]")
/** Enter or Space on a button: the browser sends a click without a pointer. */
const pressKey = async (element: Element) => {
  await act(async () => void fireEvent.click(element, { detail: 0 }))
  await waitFor(() => expect(popup()).not.toBeNull())
}
const pressMouse = async (element: Element) => {
  await act(async () => {
    fireEvent.pointerDown(element, { pointerType: "mouse" })
    fireEvent.mouseDown(element, { detail: 1 })
    fireEvent.mouseUp(element, { detail: 1 })
    fireEvent.click(element, { detail: 1 })
  })
}
const option = (name: string) => screen.getByRole("option", { name })
const enter = (element: Element) =>
  act(async () => void fireEvent.keyDown(element, { key: "Enter" }))

describe("Select", () => {
  // Без файлу стилів видно текст кнопки, і вибір міняється.
  it("shows the label of the value and takes a choice from the keyboard, the focus back on the trigger", async () => {
    const o = mount()
    expect(o.trigger.tagName).toBe("BUTTON")
    expect(o.trigger.textContent).toBe("open")
    act(() => o.trigger.focus())
    await pressKey(o.trigger)
    // Фокус справді пішов у список, тож повернення доводить щось.
    await waitFor(() => expect(document.activeElement).toBe(option("open")))
    await act(
      async () =>
        void fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" })
    )
    await waitFor(() => expect(document.activeElement).toBe(option("closed")))
    await enter(option("closed"))
    expect(o.onChange.mock.calls).toEqual([["Closed"]])
    expect(o.trigger.textContent).toBe("closed")
    await waitFor(() => expect(popup()).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(o.trigger))
  })

  it("returns the focus to the trigger on Escape and writes nothing", async () => {
    const o = mount()
    act(() => o.trigger.focus())
    await pressKey(o.trigger)
    await waitFor(() => expect(document.activeElement).toBe(option("open")))
    await act(
      async () =>
        void fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    )
    await waitFor(() => expect(popup()).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(o.trigger))
    expect(o.onChange).not.toHaveBeenCalled()
  })

  it("gives null for the empty choice, taken with the mouse", async () => {
    const o = mount()
    await pressMouse(o.trigger)
    await waitFor(() => expect(popup()).not.toBeNull())
    await pressMouse(option("none"))
    expect(o.onChange.mock.calls).toEqual([[null]])
    expect(o.trigger.textContent).toBe("none")
  })

  // Base UI сам скидає значення, пункт якого зник; невідоме збережене
  // значення не має стати `null` від самого показу.
  it("keeps a stored value outside the options through open, redraw and close", async () => {
    const o = mount("Gone")
    expect(o.trigger.textContent).toBe("Gone")
    act(() => o.trigger.focus())
    await pressKey(o.trigger)
    o.rerender()
    await act(
      async () =>
        void fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    )
    await waitFor(() => expect(popup()).toBeNull())
    expect(o.onChange).not.toHaveBeenCalled()
    expect(o.trigger.textContent).toBe("Gone")
  })

  // Сховище Base UI дістає значення ефектом після коміту.
  it("shows a new value in the very commit that brings it", () => {
    const shown: string[] = []
    const view = (value: string) =>
      createElement(
        Profiler,
        {
          id: "select",
          onRender: () =>
            shown.push(document.querySelector("button")!.textContent),
        },
        createElement(Select, {
          options: options(),
          value,
          emptyLabel: "none",
          onChange: () => {},
        })
      )
    const { rerender } = render(view("Open"))
    const before = shown.length
    rerender(view("Closed"))
    expect(new Set(shown.slice(before))).toEqual(new Set(["closed"]))
  })

  // Рух вимикає CSS за `data-instant`; ставить його Base UI, тож тест тримає
  // саме цей стан бібліотеки.
  it("marks a popup opened from the keyboard as instant, one opened with the mouse — not", async () => {
    const o = mount()
    for (const open of [
      () => pressKey(o.trigger),
      () =>
        act(
          async () => void fireEvent.keyDown(o.trigger, { key: "ArrowDown" })
        ),
    ]) {
      act(() => o.trigger.focus())
      await open()
      await waitFor(() => expect(popup()).not.toBeNull())
      expect(popup()!.hasAttribute("data-instant")).toBe(true)
      await act(async () => void fireEvent.keyDown(popup()!, { key: "Escape" }))
      await waitFor(() => expect(popup()).toBeNull())
    }
    await pressMouse(o.trigger)
    await waitFor(() => expect(popup()).not.toBeNull())
    expect(popup()!.hasAttribute("data-instant")).toBe(false)
  })

  it("sends its value with a form, as a native select does", () => {
    const data = (o: ReturnType<typeof mount>) => [...new FormData(o.form)]
    expect(data(mount("Closed", "status"))).toEqual([["status", "Closed"]])
    cleanup()
    expect(data(mount(null, "status"))).toEqual([["status", ""]])
  })
})
