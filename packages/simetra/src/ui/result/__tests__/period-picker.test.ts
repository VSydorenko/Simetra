// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, startTransition, Suspense, use, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { PeriodSelection } from "simetra/model"
import { MessagesProvider } from "../../messages"
import { en } from "../../model/messages"
import { PeriodPicker, type PeriodPickerProps } from "../period-picker"

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

const JANUARY = { from: "2026-01-01", to: "2026-01-31" }

/** Хост, що приймає віддане: як екран регістра. */
function mount(start: PeriodSelection, extra: Partial<PeriodPickerProps> = {}) {
  const given = vi.fn<(value: PeriodSelection) => void>()
  let rerender = () => {}
  let put: (value: PeriodSelection) => void = () => {}
  function Host() {
    const [value, setValue] = useState(start)
    const [, tick] = useState(0)
    rerender = () => tick((n) => n + 1)
    put = setValue
    return createElement(PeriodPicker, {
      label: "Period",
      // Рівний, але щоразу новий об'єкт.
      value: { ...value },
      ...extra,
      onChange: (next) => {
        given(next)
        setValue(next)
      },
    })
  }
  const { container: c, unmount } = render(
    createElement(MessagesProvider, { locale: "en" }, createElement(Host))
  )
  const inputs = () => [
    ...c.querySelectorAll<HTMLInputElement>("input[type=date]"),
  ]
  const type = (i: number, value: string) =>
    act(() => void fireEvent.change(inputs()[i]!, { target: { value } }))
  const leave = (i: number) => act(() => void fireEvent.blur(inputs()[i]!))
  return {
    ...{ c, given, unmount, inputs, type, leave },
    shown: () => inputs().map((input) => input.value),
    rerender: () => act(() => rerender()),
    put: (value: PeriodSelection) => act(() => put(value)),
    error: () => c.querySelector(".simetra-period__error")!.textContent,
    choose: async (label: string) => {
      const trigger = c.querySelector<HTMLElement>("[role=combobox]")!
      await act(async () => void fireEvent.click(trigger))
      const option = [
        ...document.querySelectorAll<HTMLElement>("[role=option]"),
      ].find((o) => o.textContent === label)!
      await act(async () => {
        fireEvent.pointerDown(option, { pointerType: "mouse" })
        fireEvent.click(option)
      })
    },
  }
}

describe("PeriodPicker: dates", () => {
  it("gives both visible dates on leaving a field, nothing on a key", () => {
    const { given, type, leave } = mount(JANUARY)
    type(1, "2026-02-15")
    expect(given).not.toHaveBeenCalled()
    leave(1)
    expect(given).toHaveBeenCalledExactlyOnceWith({
      from: "2026-01-01",
      to: "2026-02-15",
    })
    leave(1)
    expect(given).toHaveBeenCalledOnce()
  })

  it("gives them on Enter too", () => {
    const { given, type, inputs } = mount(JANUARY)
    type(0, "2026-01-10")
    act(() => void fireEvent.keyDown(inputs()[0]!, { key: "Enter" }))
    expect(given).toHaveBeenCalledExactlyOnceWith({
      from: "2026-01-10",
      to: "2026-01-31",
    })
  })

  it("refuses reversed dates with words and keeps them for the next edit", () => {
    const { given, type, leave, error, shown, inputs } = mount(JANUARY)
    type(0, "2026-03-01")
    leave(0)
    expect(given).not.toHaveBeenCalled()
    expect(error()).toBe(en["value.periodReversed"])
    expect(inputs().map((i) => i.getAttribute("aria-invalid"))).toEqual([
      ...["true", "true"],
    ])
    expect(shown()).toEqual(["2026-03-01", "2026-01-31"])
    type(1, "2026-03-31")
    leave(1)
    expect(given).toHaveBeenCalledExactlyOnceWith({
      from: "2026-03-01",
      to: "2026-03-31",
    })
    expect(error()).toBe("")
  })

  it("an emptied field is an open bound", () => {
    const { given, type, leave } = mount(JANUARY)
    type(0, "")
    leave(0)
    expect(given).toHaveBeenCalledExactlyOnceWith({
      from: null,
      to: "2026-01-31",
    })
  })

  it("an unfinished date is not an empty one: it is refused with words", () => {
    const { c, given, inputs, type, leave } = mount(JANUARY)
    // Недописану дату браузер віддає порожньою; jsdom такого стану не має.
    Object.defineProperty(inputs()[0]!, "validity", {
      value: { badInput: true },
    })
    type(0, "")
    leave(0)
    expect(given).not.toHaveBeenCalled()
    expect(c.textContent).toContain(en["value.dateUnfinished"])
    // Друга межа разом із недописаною теж не йде: поле показує не те, що віддали б.
    type(1, "2026-02-15")
    leave(1)
    expect(given).not.toHaveBeenCalled()
  })

  it("an equal value of a new render keeps the draft, another one replaces it", () => {
    const { type, shown, rerender, put } = mount(JANUARY)
    type(0, "2026-01-10")
    rerender()
    expect(shown()).toEqual(["2026-01-10", "2026-01-31"])
    put({ from: "2026-05-01", to: null })
    expect(shown()).toEqual(["2026-05-01", ""])
  })

  it("an unfinished date after reversed ones says its own reason only", () => {
    const { c, given, inputs, type, leave, error } = mount(JANUARY)
    type(0, "2026-03-01")
    leave(0)
    expect(error()).toBe(en["value.periodReversed"])
    Object.defineProperty(inputs()[1]!, "validity", {
      value: { badInput: true },
    })
    type(1, "")
    leave(1)
    expect(error()).toBe("")
    const reason = c.querySelector(
      `[id="${inputs()[1]!.getAttribute("aria-describedby")}"]`
    )
    expect(reason?.textContent).toBe(en["value.dateUnfinished"])
    expect(given).not.toHaveBeenCalled()
  })

  // React відкинув рендер з іншим значенням: набране ще на екрані, тож діє воно.
  it("a render React dropped does not take the typed date", () => {
    const given = vi.fn()
    let move = () => {}
    const never = new Promise<void>(() => {})
    function Later(props: { wait: boolean }) {
      if (props.wait) use(never)
      return null
    }
    function Host() {
      const [moved, setMoved] = useState(false)
      move = () => setMoved(true)
      return createElement(
        Suspense,
        null,
        createElement(PeriodPicker, {
          label: "Period",
          value: moved ? { from: "2026-05-01", to: null } : JANUARY,
          onChange: given,
        }),
        createElement(Later, { wait: moved })
      )
    }
    const { container } = render(
      createElement(MessagesProvider, { locale: "en" }, createElement(Host))
    )
    const input = container.querySelector<HTMLInputElement>("input[type=date]")!
    act(() => void fireEvent.change(input, { target: { value: "2026-01-10" } }))
    act(() => startTransition(() => move()))
    expect(input.value).toBe("2026-01-10")
    act(() => void fireEvent.blur(input))
    expect(given).toHaveBeenCalledExactlyOnceWith({
      from: "2026-01-10",
      to: "2026-01-31",
    })
  })

  it("a draft goes with the picker", () => {
    const { given, type, unmount } = mount(JANUARY)
    type(0, "2026-01-10")
    unmount()
    expect(given).not.toHaveBeenCalled()
  })

  // На захід і на схід від UTC хибний шлях через `Date` губить різні дні.
  it.each(["America/New_York", "Europe/Kyiv"])(
    "gives and shows the very dates in a browser of %s",
    (zone) => {
      vi.stubEnv("TZ", zone)
      const { given, type, leave, shown } = mount(JANUARY)
      type(1, "2026-12-31")
      leave(1)
      expect(given).toHaveBeenCalledExactlyOnceWith({
        from: "2026-01-01",
        to: "2026-12-31",
      })
      expect(shown()).toEqual(["2026-01-01", "2026-12-31"])
      cleanup()
      const named = mount(
        { named: "thisMonth" },
        { resolved: { from: "2026-12-01", to: "2026-12-31" } }
      )
      expect(named.c.textContent).toContain("2026-12-01 – 2026-12-31")
    }
  )
})

describe("PeriodPicker: names", () => {
  it("gives a name and shows the dates it stands for beside it", async () => {
    const { given, choose, inputs } = mount(JANUARY)
    await choose(en["period.previousMonth"])
    expect(given).toHaveBeenCalledExactlyOnceWith({ named: "previousMonth" })
    expect(inputs()).toHaveLength(0)
  })

  it("«Dates» starts from the dates of the name", async () => {
    const { given, choose, shown } = mount(
      { named: "thisMonth" },
      { resolved: JANUARY }
    )
    await choose(en["period.dates"])
    expect(given).toHaveBeenCalledExactlyOnceWith(JANUARY)
    expect(shown()).toEqual(["2026-01-01", "2026-01-31"])
  })

  it("«Dates» without known dates changes nothing before the first date", async () => {
    const { given, choose, type, leave, shown } = mount({ named: "thisMonth" })
    await choose(en["period.dates"])
    expect(shown()).toEqual(["", ""])
    leave(0)
    expect(given).not.toHaveBeenCalled()
    type(0, "2026-01-10")
    leave(0)
    expect(given).toHaveBeenCalledExactlyOnceWith({
      from: "2026-01-10",
      to: null,
    })
  })
})
