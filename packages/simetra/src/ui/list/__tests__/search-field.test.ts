// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { TYPING_PAUSE_MS } from "../../fields/ref-field"
import { SearchField } from "../search-field"

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function field(start = "") {
  const settles: ((text: string) => void)[] = []
  const onSearch = vi.fn(
    () => new Promise<string>((done) => void settles.push(done))
  )
  const ui = (text: string) =>
    createElement(SearchField, { text, hint: "Code", onSearch })
  const view = render(ui(start))
  const input = screen.getByRole<HTMLInputElement>("textbox", {
    name: "Search",
  })
  return {
    ...{ onSearch, input },
    /** Перехід скінчився, і в адресі стоїть `text`. */
    settle: (text: string) =>
      act(async () => settles.splice(0).forEach((done) => done(text))),
    type: (value: string) => fireEvent.change(input, { target: { value } }),
    pause: () => act(() => vi.advanceTimersByTime(TYPING_PAUSE_MS)),
    /** Адреса дійшла до списку. */
    arrive: (text: string) => view.rerender(ui(text)),
    isWaiting: () => view.container.querySelector("[data-searching]") !== null,
  }
}

it("asks after a pause, not for every letter; Enter does not wait", () => {
  const { type, pause, onSearch, input } = field()
  type("b")
  type("bo")
  expect(onSearch).not.toHaveBeenCalled()
  pause()
  expect(onSearch.mock.calls).toEqual([["bo"]])
  type("bol")
  fireEvent.keyDown(input, { key: "Enter" })
  pause()
  expect(onSearch.mock.calls).toEqual([["bo"], ["bol"]])
})

// Рядки їдуть довше, ніж людина набирає: відповідь на «b» приходить уже після
// «bolt», і ні літери, ні ознака чекання не сміють зникнути.
it("keeps what is typed while an earlier answer arrives, and says it waits", () => {
  const { type, pause, arrive, input, isWaiting } = field()
  type("b")
  expect(isWaiting()).toBe(true)
  pause()
  type("bolt")
  arrive("b")
  expect(input.value).toBe("bolt")
  expect(isWaiting()).toBe(true)
  pause()
  type("bolts")
  pause()
  // Проміжну адресу маршрутизатор пропустив.
  arrive("bolts")
  expect(input.value).toBe("bolts")
  expect(isWaiting()).toBe(false)
})

it("«Back» or a link puts its own text; Escape clears at once", () => {
  const { type, pause, arrive, input, onSearch } = field("nut")
  type("bolt")
  pause()
  arrive("bolt")
  arrive("nut")
  expect(input.value).toBe("nut")
  onSearch.mockClear()
  fireEvent.keyDown(input, { key: "Escape" })
  expect(input.value).toBe("")
  expect(onSearch.mock.calls).toEqual([[""]])
})

// Людина пішла назад раніше, ніж приїхали рядки: `text` не змінився зовсім,
// тож лише кінець переходу каже полю, що чекати нічого.
it("«Back» before the rows come: the field shows the text in force and stops waiting", async () => {
  const { type, pause, settle, input, onSearch, isWaiting } = field()
  type("a")
  pause()
  await settle("")
  expect(input.value).toBe("")
  expect(isWaiting()).toBe(false)
  type("a")
  pause()
  expect(onSearch).toHaveBeenCalledTimes(2)
})

it("«Back» to a text the field has asked for before is not taken for its own", async () => {
  const { type, pause, arrive, settle, input, isWaiting } = field()
  type("ab")
  pause()
  fireEvent.keyDown(input, { key: "Escape" })
  arrive("ab")
  await settle("ab")
  expect(input.value).toBe("ab")
  expect(isWaiting()).toBe(false)
})

it("letters typed after the lost text stay and are asked for", async () => {
  const { type, pause, settle, input, onSearch } = field()
  type("a")
  pause()
  type("ab")
  await settle("")
  expect(input.value).toBe("ab")
  pause()
  expect(onSearch).toHaveBeenLastCalledWith("ab")
})
