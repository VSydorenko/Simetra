// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react"
import { createElement, Fragment, useState, type ReactElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SelectedScopeProvider, useExitQuestion } from "simetra/ui"
import { SUBJECT } from "../../data/__tests__/support"
import { S, key, seed, settle } from "../../data/store/__tests__/core-support"
import {
  answer as pressAnswer,
  askedQuestion,
  confirmDiscard,
  settleFocus,
} from "../../ui/__tests__/dialog.support"
import { AppFrame } from "../frame/app-frame"
import { FrameBar } from "../frame/bar"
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

  it("each record seen in a window or a panel is recent, none is open", async () => {
    const o = await start("/tasks")
    await step(() =>
      o.router.navigate({
        to: "/tasks",
        state: { simetraRecord: { object: TASK, key: key(3) } },
      } as never)
    )
    expect(recent(o)).toEqual(["t3"])
    // Інший рядок поруч із панеллю замінює запис історії.
    await step(() =>
      o.router.navigate({
        to: "/tasks",
        replace: true,
        state: { simetraRecord: { object: TASK, key: key(2) } },
      } as never)
    )
    expect(recent(o)).toEqual(["t2", "t3"])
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

const marked = (o: Framed) =>
  o
    .all("[data-region=frame-open] a:has([data-unsaved])")
    .map((link) => link.dataset.key)
/** Збережене минулого разу, як його тримає пристрій. */
const keep = (name: "openPages" | "recentRecords", value: object[]) =>
  localStorage.setItem(
    `simetra:${name}:${SUBJECT}:${JSON.stringify([["org", S]])}`,
    JSON.stringify({ format: 1, value })
  )
const kept = (...keys: string[]) =>
  keys.map((one, n) => ({ object: TASK, key: one, used: n + 1 }))

describe("what the device kept", () => {
  it("an object the application no longer has and a broken key are not there; the rest works", async () => {
    const records = [
      { object: "Catalog.Gone", key: key(1), used: 1 },
      ...kept("\ud800", key(1)),
    ]
    keep("openPages", records)
    keep("recentRecords", records)
    const o = await start("/")
    expect([open(o), recent(o)]).toEqual([["t1"], ["t1"]])
  })

  it("a garbage address beside a kept record of the object: its name stays, and the page says why it has none", async () => {
    keep("openPages", kept(key(1)))
    const o = await start("/tasks/not-a-key")
    // Такого ключа сервер не читає взагалі; запису з добрим ключем просто немає.
    expect(open(o)).toEqual(["t1", "The name could not be read"])
    await o.go(card(999))
    expect(open(o)).toEqual(["t1", "Unavailable"])
    const shared = o.events
      .viewRequests(TASK)
      .map(({ query }) => JSON.stringify(query))
      .filter((text) => text.includes(key(1)))
    expect(shared.length).toBeGreaterThan(0)
    expect(shared.join()).not.toContain("not-a-key")
  })

  it("the page on the screen has the name of its card while the others are read", async () => {
    keep("openPages", kept(key(1), key(2)))
    const o = await framed({
      initial: card(1),
      frame: both,
      before: (made) =>
        void (made.fake.hold = ({ query }) =>
          JSON.stringify(query ?? "").includes(key(2))),
    })
    expect(open(o)).toEqual(["t1", "Loading…"])
  })

  it("a name that could not be read stays with a way out", async () => {
    keep("recentRecords", kept(key(1)))
    const o = await framed({
      initial: "/",
      frame: both,
      before: (made) => void (made.fake.hold = () => true),
    })
    await act(async () => {
      while (o.fake.pending.length > 0) {
        o.fake.take().fail("command.unavailable")
        await settle()
      }
    })
    expect(recent(o)).toEqual(["The name could not be read"])
    await step(() =>
      fireEvent.click(
        o.one("[data-region=recent] [data-action=remove-record]")!
      )
    )
    expect(recent(o)).toEqual([])
    expect(stored().join()).not.toContain(key(1))
  })
})

describe("the unsaved mark", () => {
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

describe("a slow move after «Leave»", () => {
  it("the mark stays on the page being left; closing the new one asks nothing more", async () => {
    const o = await start(card(1))
    await o.go(card(2))
    await edit(o, "mine")
    o.fake.hold = () => true
    await step(() => void o.router.navigate({ to: `/companies/${S}` }))
    await step(() => pressAnswer("Leave"))
    expect(o.router.state.status).toBe("pending")
    expect(marked(o)).toEqual([key(2)])
    const row = `[data-region="frame-open"] li:has([data-key="${S}"])`
    await step(() =>
      fireEvent.click(o.one(`${row} [data-action="remove-record"]`)!)
    )
    expect(askedQuestion()).toBeNull()
    expect(o.one(row)).toBeNull()
    expect(o.router.state.location.pathname).toBe(card(2))
  })
})

describe("closing", () => {
  it("returns to the list the record was opened from", async () => {
    const o = await start("/my-tasks?q=x")
    await step(() => o.navigation.openCard(TASK, key(1), { page: true }))
    await step(() => o.navigation.openCard(TASK, key(2), { page: true }))
    await step(() => fireEvent.click(close(o, 2)))
    expect(o.router.state.location.pathname).toBe(card(1))
    await step(() => fireEvent.click(close(o, 1)))
    expect(o.router.state.location.href).toBe("/my-tasks?q=x")
  })

  it("the focus goes to the next row, then to the menu", async () => {
    const o = await start(card(1))
    await o.go(card(2))
    await o.go("/")
    const press = (n: number) =>
      step(() => {
        close(o, n).focus()
        fireEvent.click(close(o, n))
      })
    await press(1)
    expect((document.activeElement as HTMLElement).dataset.key).toBe(key(2))
    await press(2)
    expect((document.activeElement as HTMLElement).dataset.home).toBe("")
  })

  it("a press on the page already shown closes the menu of a phone", async () => {
    const o = await start(card(1))
    await step(() => fireEvent.click(o.one("[data-action=menu]")!))
    const menu = o.one("[data-region=frame-menu]")!
    expect(menu.dataset.state).toBe("open")
    await step(() => fireEvent.click(o.one("[data-region=frame-open] a")!))
    expect(menu.dataset.state).toBe("closed")
  })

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

  it("with a window over the card, both with an edit: the window asks, then the card, each once", async () => {
    let show: () => void = () => {}
    const asked: string[] = []
    let answerWindow: () => void = () => {}
    const Entered = () => {
      const question = useExitQuestion({ atRisk: () => "unsaved" })
      answerWindow = question.leave
      if (question.asking) asked.push("window")
      return null
    }
    const Over = () => {
      const [shown, setShown] = useState(false)
      show = () => setShown(true)
      return shown ? createElement(Entered) : null
    }
    const o = await framed({
      initial: card(1),
      frame: (frame, page) =>
        createElement(Fragment, null, both(frame, page), createElement(Over)),
    })
    await o.go(card(2))
    await edit(o, "mine")
    await step(show)
    await step(() => fireEvent.click(close(o, 2)))
    expect(new Set(asked)).toEqual(new Set(["window"]))
    expect(askedQuestion()).toBeNull()
    asked.length = 0

    await step(() => answerWindow())
    expect(askedQuestion()).not.toBeNull()
    expect(o.router.state.location.pathname).toBe(card(2))
    await step(() => pressAnswer("Leave"))
    expect(askedQuestion()).toBeNull()
    expect(asked).toEqual([])
    expect(o.router.state.location.pathname).toBe(card(1))
    expect(open(o)).toEqual(["t1"])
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

const search = async (o: Framed) => {
  await step(() => fireEvent.click(o.one("[data-action=search]")!))
  await act(() => settleFocus())
}
const found = (group: string) =>
  [
    ...document.querySelectorAll<HTMLElement>(
      `[data-group="${group}"] [data-line]`
    ),
  ].map((one) => one.querySelector(".simetra-command__title")!.textContent)
const pick = async (line: string) => {
  await step(() =>
    fireEvent.click(document.querySelector(`[data-line="${line}"]`)!)
  )
  await act(() => settleFocus())
}
const names = () => [...found("open"), ...found("records")]

describe("the records in the palette", () => {
  it("the open pages by the last use without the one shown, then the recent ones that are not open", async () => {
    keep("openPages", [
      { object: TASK, key: key(1), used: 1 },
      { object: TASK, key: key(2), used: 2 },
      { object: TASK, key: key(3), used: 3 },
    ])
    keep("recentRecords", kept(key(2), key(4), key(1)))
    const o = await framed({
      initial: card(1),
      frame: both,
      before: (made) => seed(made.fake, 4, 4),
    })
    await search(o)
    expect(found("open")).toEqual(["t3", "t2"])
    expect(found("records")).toEqual(["t4"])
  })

  it("nothing of another user or scope; lost access takes the names out of the open palette", async () => {
    const value = JSON.stringify({ format: 1, value: kept(key(3)) })
    const at = (subject: string, scope: string) =>
      `simetra:openPages:${subject}:${JSON.stringify([["org", scope]])}`
    localStorage.setItem(at(key(77), S), value)
    localStorage.setItem(at(SUBJECT, key(78)), value)
    keep("openPages", kept(key(1)))
    keep("recentRecords", kept(key(2)))
    const o = await start("/")
    await search(o)
    expect(names()).toEqual(["t1", "t2"])
    await act(() => o.events.accessLost())
    await step(() => undefined)
    expect(names()).toEqual([])
  })

  it("the bar alone writes no visit: the menu does", async () => {
    const o = await framed({
      initial: card(1),
      frame: (frame, page) =>
        createElement(Fragment, null, createElement(FrameBar, { frame }), page),
    })
    await search(o)
    expect(field(o).value).toBe("t1")
    expect(stored()).toEqual([])
  })

  it("adds no request for the names, and a page closed in another tab does not come back", async () => {
    const run = async (withSearch: boolean) => {
      localStorage.clear()
      keep("openPages", kept(key(1), key(2)))
      keep("recentRecords", kept(key(3)))
      const o = await framed({
        initial: card(1),
        frame: (frame, page) =>
          createElement(
            AppFrame,
            {
              frame,
              search: withSearch,
              onSignOut: () => Promise.resolve({ ok: true }),
            },
            page
          ),
      })
      if (withSearch) {
        // Показану сторінку закрито в іншій вкладці: палітра її не вертає.
        keep("openPages", kept(key(2)))
        const before = stored()
        await search(o)
        expect(names()).toEqual(["t2", "t3"])
        expect(stored()).toEqual(before)
      }
      const asked = o.events.viewRequests(TASK).length
      cleanup()
      return asked
    }
    const without = await run(false)
    expect(without).toBeGreaterThan(0)
    expect(await run(true)).toBe(without)
  })

  it("an open page over an unsaved edit: one question; «Stay» keeps the edit, «Leave» goes", async () => {
    const o = await start(card(1))
    await o.go(card(2))
    await edit(o, "mine")
    await search(o)
    await pick(`open:${TASK}:${key(1)}`)
    expect(askedQuestion()).not.toBeNull()
    await step(() => pressAnswer("Stay"))
    expect(askedQuestion()).toBeNull()
    expect(field(o).value).toBe("mine")
    expect(o.router.state.location.pathname).toBe(card(2))

    await search(o)
    await pick(`open:${TASK}:${key(1)}`)
    await step(() => pressAnswer("Leave"))
    expect(askedQuestion()).toBeNull()
    expect(o.router.state.location.pathname).toBe(card(1))
  })
})
