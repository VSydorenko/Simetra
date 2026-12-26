// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react"
import { createElement, Fragment, useState, type ReactElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SelectedScopeProvider } from "simetra/ui"
import { S, key, settle } from "../../data/store/__tests__/core-support"
import {
  answer as pressAnswer,
  askedQuestion,
  confirmDiscard,
} from "../../ui/__tests__/dialog.support"
import { AppFrame } from "../frame/app-frame"
import { RecentRecords } from "../frame/record-items"
import type { Frame } from "../frame/define"
import { TASK, framed } from "./frame.support"

// «Відкриті» й нещодавні над справжнім ядром, роутером і сховищем браузера.

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(window, "scrollTo").mockReturnValue()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

type Framed = Awaited<ReturnType<typeof framed>>

const step = (run: () => unknown) =>
  act(async () => {
    run()
    await settle()
  })
/** Меню й нещодавні поруч: на справжній головній вони стоять так само. */
const both = (frame: Frame, page: ReactElement) =>
  createElement(
    AppFrame,
    { frame, onSignOut: () => Promise.resolve({ ok: true }) },
    createElement(Fragment, null, createElement(RecentRecords, { frame }), page)
  )
const start = (initial: string) => framed({ initial, frame: both })
const texts = (o: Framed, region: string) =>
  o
    .all(`[data-region="${region}"] .simetra-frame-item__text`)
    .map((node) => node.textContent)
const open = (o: Framed) => texts(o, "frame-open")
const recent = (o: Framed) => texts(o, "recent")
const card = (n: number) => `/tasks/${key(n)}`
const close = (o: Framed, n: number) =>
  o.one(
    `[data-region="frame-open"] li:has([data-key="${key(n)}"]) [data-action="remove-record"]`
  )!
const stored = () =>
  Object.keys(localStorage).map((name) => localStorage.getItem(name)!)

describe("the visits", () => {
  it("a card page is open and recent, by its name; the next visit of the tab finds both", async () => {
    const o = await start(card(1))
    await o.go(card(2))
    expect(open(o)).toEqual(["t1", "t2"])
    expect(recent(o)).toEqual(["t2", "t1"])
    // На пристрої — лише об'єкт, ключ і черга, жодної назви.
    expect(stored().join()).toContain(key(1))
    expect(stored().join()).not.toMatch(/"t1"|"t2"/)
    cleanup()
    const again = await start("/")
    expect(open(again)).toEqual(["t1", "t2"])
    expect(recent(again)).toEqual(["t2", "t1"])
  })

  it("a list, a new record and an address with no record leave no trace", async () => {
    const o = await start("/tasks")
    await o.go("/tasks/new")
    await o.go("/")
    expect(open(o)).toEqual([])
    await o.go("/tasks/not-a-key")
    await o.go(`/tasks/${key(999)}`)
    await o.go("/")
    expect([open(o), recent(o)]).toEqual([[], []])
    expect(stored()).toEqual([])
  })

  it("a record in a window is recent, not open", async () => {
    const o = await start("/tasks")
    await step(() =>
      o.router.navigate({
        to: "/tasks",
        state: { simetraRecord: { object: TASK, key: key(3) } },
      } as never)
    )
    expect(recent(o)).toEqual(["t3"])
    expect(open(o)).toEqual([])
  })

  it("a change of the scope under an open card does not put it into the list of the other scope", async () => {
    let select: (scope: string) => void = () => {}
    const Scoped = (props: { children: ReactElement }) => {
      const [org, setOrg] = useState(S)
      select = setOrg
      return createElement(
        SelectedScopeProvider,
        { value: { org } },
        props.children
      )
    }
    const o = await framed({
      initial: card(1),
      frame: (frame, page) =>
        createElement(Scoped, null, both(frame, page) as never),
    })
    expect(open(o)).toEqual(["t1"])
    await step(() => select("00000000-0000-4000-8000-0000000000b2"))
    // Показана сторінка є в переліку, але збережено її лише там, де відкрито.
    expect(open(o)).toEqual(["t1"])
    expect(recent(o)).toEqual([])
    await o.go("/")
    expect(open(o)).toEqual([])
  })
})

describe("the rights", () => {
  it("lost access takes the names away; what is gone leaves the recent ones and stays open as unavailable", async () => {
    const o = await start(card(1))
    await o.go(card(2))
    await o.go("/")
    await act(() => o.events.rowRemoved(TASK, key(1)))
    await step(() => undefined)
    expect(open(o)).toEqual(["Unavailable", "t2"])
    expect(recent(o)).toEqual(["t2"])
    await act(() => o.events.accessLost())
    await step(() => undefined)
    expect(o.container.textContent).not.toContain("t2")
    expect(recent(o)).toEqual([])
    // Сховано, а не стерто: право можуть повернути.
    expect(stored().join()).toContain(key(2))
  })
})

const field = (o: Framed) =>
  o.one("input[data-field=title]") as HTMLInputElement
const edit = (o: Framed, value: string) =>
  step(() => fireEvent.change(field(o), { target: { value } }))

describe("the unsaved mark", () => {
  const marked = (o: Framed) =>
    o
      .all("[data-region=frame-open] a:has([data-unsaved])")
      .map((link) => link.dataset.key)

  it("stands on the page with an edit and goes with the edit or the page", async () => {
    const o = await start(card(1))
    await o.go(card(2))
    expect(marked(o)).toEqual([])
    await edit(o, "mine")
    expect(marked(o)).toEqual([key(2)])
    await step(() =>
      fireEvent.click(
        o
          .all("[data-region=card] button")
          .find((one) => one.textContent === "Cancel")!
      )
    )
    await step(() => confirmDiscard())
    expect(marked(o)).toEqual([])

    await edit(o, "mine")
    await step(() => o.navigation.openCard(TASK, key(1), { page: true }))
    expect(marked(o)).toEqual([key(2)])
    await step(() => pressAnswer("Leave"))
    expect(o.router.state.location.pathname).toBe(card(1))
    expect(marked(o)).toEqual([])
  })
})

describe("closing", () => {
  it("the page on the screen with an edit: one question; «Stay» keeps both, «Leave» goes to the neighbour", async () => {
    const o = await start(card(1))
    await o.go(card(2))
    await o.go(card(1))
    await step(() => fireEvent.change(field(o), { target: { value: "mine" } }))
    await step(() => fireEvent.click(close(o, 1)))
    expect(askedQuestion()).not.toBeNull()
    await step(() => pressAnswer("Stay"))
    expect(field(o).value).toBe("mine")
    expect(open(o)).toEqual(["t1", "t2"])

    await step(() => fireEvent.click(close(o, 1)))
    await step(() => pressAnswer("Leave"))
    expect(askedQuestion()).toBeNull()
    expect(o.router.state.location.pathname).toBe(card(2))
    expect(open(o)).toEqual(["t2"])
    // Остання: до списку об'єкта.
    await step(() => fireEvent.click(close(o, 2)))
    expect(o.router.state.location.pathname).toBe("/tasks")
    expect(open(o)).toEqual([])
  })

  it("another page: no question and no move, the edit stays", async () => {
    const o = await start(card(1))
    await o.go(card(2))
    await step(() => fireEvent.change(field(o), { target: { value: "mine" } }))
    await step(() => fireEvent.click(close(o, 1)))
    expect(askedQuestion()).toBeNull()
    expect(open(o)).toEqual(["t2"])
    expect(field(o).value).toBe("mine")
  })
})
