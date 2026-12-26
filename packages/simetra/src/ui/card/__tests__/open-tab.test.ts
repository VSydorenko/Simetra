// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { createElement, useRef } from "react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, expect, it, vi } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import { DeviceSettingsProvider } from "../../settings/device-settings"
import { leaveFocus } from "../focus-handover"
import { useOpenTab } from "../open-tab"

// Звідки картка бере відкриту вкладку й що пам'ятає. Що вкладки немає й що
// права ще читаються, доводить `related-list.test.ts` на справжній картці.
const OBJECT = "Catalog.Task"

const RUNTIME = { subject: "user-a", dispose: () => {} } as DataRuntime

afterEach(() => {
  cleanup()
  localStorage.clear()
  document.body.innerHTML = ""
})

function card(id: string, kept = true) {
  let now: ReturnType<typeof useOpenTab>
  const frames: string[] = []
  function Card() {
    const root = useRef<HTMLDivElement | null>(null)
    now = useOpenTab(OBJECT, id, root)
    frames.push(now.open)
    return createElement(
      "div",
      { ref: root },
      createElement("button", null, "Lines"),
      createElement(
        "div",
        { className: "simetra-tabs__panel" },
        createElement("input", { name: "title" })
      )
    )
  }
  const inside = createElement(Card)
  return {
    frames,
    open: () => now.open,
    choose: (tab: string) => act(() => now.choose(tab)),
    show: (tab: string) => act(() => now.show(tab, () => {})),
    element: createElement(
      DataRuntimeProvider,
      { holder: createRuntimeHolder(RUNTIME) },
      kept ? createElement(DeviceSettingsProvider, null, inside) : inside
    ),
  }
}

/** Серверний HTML і гідратація поверх нього. */
async function hydrated(id: string, before?: (root: HTMLElement) => void) {
  const root = document.body.appendChild(document.createElement("div"))
  root.innerHTML = renderToString(card(id).element)
  before?.(root)
  const client = card(id)
  const onRecoverableError = vi.fn()
  const mounted = await act(() =>
    Promise.resolve(hydrateRoot(root, client.element, { onRecoverableError }))
  )
  expect(onRecoverableError).not.toHaveBeenCalled()
  const { frames } = client
  const open = client.open()
  act(() => mounted.unmount())
  return { frames, open }
}

it("пам'ятає вибір людини, а не вкладку, яку відкрила картка", () => {
  const first = card("1")
  render(first.element)
  first.show("refused")
  expect(first.open()).toBe("refused")
  cleanup()
  const second = card("1")
  render(second.element)
  expect(second.open()).toBe("main")
  second.choose("lines")
  cleanup()
  const third = card("1")
  render(third.element)
  // Перехід назад кадру з «Основним» не має.
  expect(new Set(third.frames)).toEqual(new Set(["lines"]))
})

it("після F5 перший кадр — серверний, далі вкладка людини", async () => {
  const first = card("1")
  render(first.element)
  first.choose("lines")
  cleanup()
  const after = await hydrated("1")
  expect(after.frames[0]).toBe("main")
  expect(after.open).toBe("lines")
})

it("людина вже стоїть у полі до гідратації — вкладка під нею не міняється", async () => {
  const first = card("1")
  render(first.element)
  first.choose("lines")
  cleanup()
  const after = await hydrated("1", (root) =>
    root.querySelector("input")!.focus()
  )
  expect(after.open).toBe("main")
  // Натиск на саму вкладку до гідратації пропав: поля він не тримає.
  const pressed = await hydrated("1", (root) =>
    root.querySelector("button")!.focus()
  )
  expect(pressed.open).toBe("lines")
})

it("«Основне» місця в пам'яті не займає, а запис, до якого вертаються, не випадає", () => {
  const visit = (id: string, tab?: string) => {
    const one = card(id)
    render(one.element)
    const open = one.open()
    if (tab !== undefined) one.choose(tab)
    cleanup()
    return open
  }
  visit("a", "lines")
  for (let n = 0; n < 25; n++) visit(`main ${n}`, "main")
  expect(visit("a")).toBe("lines")
  for (let n = 0; n < 15; n++) visit(`x${n}`, "lines")
  expect(visit("a")).toBe("lines")
  for (let n = 0; n < 15; n++) visit(`y${n}`, "lines")
  expect(visit("a")).toBe("lines")
  visit("a", "main")
  expect(visit("a")).toBe("main")
})

it("збережений новий запис пам'ятає вкладку своєї форми", () => {
  const strip = document.createElement("div")
  strip.innerHTML = '<button data-tab="lines" data-active></button>'
  leaveFocus(OBJECT, "7", strip)
  const saved = card("7")
  render(saved.element)
  expect(saved.open()).toBe("lines")
  leaveFocus(OBJECT, "8", null)
  cleanup()
  const again = card("7")
  render(again.element)
  expect(again.open()).toBe("lines")
})

it("без постачальника налаштувань картка працює, але не пам'ятає", () => {
  const first = card("1", false)
  render(first.element)
  first.choose("lines")
  expect(first.open()).toBe("lines")
  cleanup()
  const second = card("1", false)
  render(second.element)
  expect(second.open()).toBe("main")
})
