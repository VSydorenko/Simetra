// @vitest-environment jsdom
import { act, cleanup, fireEvent, renderHook } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { pressEscape, settleFocus } from "../../__tests__/dialog.support"
import { TYPING_PAUSE_MS } from "../../fields/ref-field"
import { en } from "../../model/messages"
import { CatalogProvider } from "../../catalog"
import { useLiveConditions } from "../live-conditions"
import { available, catalog, opened } from "./filter.support"

type Opened = Awaited<ReturnType<typeof opened>>

beforeEach(
  // Фокус вікна йде кадрами, тож кадри справжні.
  () => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
)
const runtimes: Opened["runtime"][] = []
afterEach(() => {
  cleanup()
  for (const one of runtimes.splice(0)) one.dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function start(options?: Parameters<typeof opened>[0]) {
  const o = await opened(options)
  runtimes.push(o.runtime)
  return o
}
const focused = () => document.activeElement as HTMLElement
const wordsIn = (card: HTMLElement | null) =>
  card!.querySelector('[role="status"].simetra-field__error')!.textContent

/** Слова, якими диктор описує поле. */
const reasonOf = (field: HTMLElement) =>
  (field.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join("")

describe("a condition acts while it is entered", () => {
  it("what is typed — after the pause, by `Enter` — at once", async () => {
    const o = await start()
    await o.open()
    await o.press(o.mark("name")!)
    await o.type("name", "bo")
    await o.type("name", "bolt")
    expect(o.latest()).toEqual({})
    await o.pause()
    expect(o.address()).toEqual({ name: { contains: "bolt" } })
    expect(o.chip("name").textContent).toBe("name: contains «bolt»")
    await o.type("name", "bolts")
    await act(async () => void fireEvent.keyDown(focused(), { key: "Enter" }))
    expect(o.address()).toEqual({ name: { contains: "bolts" } })
    expect(o.replaced).toHaveLength(2)
    await o.pause()
    expect(o.replaced).toHaveLength(2)
  })

  it("letters typed one after another ask for the rows once", async () => {
    const o = await start()
    await o.open()
    await o.press(o.mark("name")!)
    for (const typed of ["b", "bo", "bol", "bolt"]) {
      await o.type("name", typed)
      await o.wait(TYPING_PAUSE_MS - 50)
    }
    expect(o.replaced).toEqual([])
    await o.pause()
    expect(o.replaced).toEqual([false])
    expect(o.address()).toEqual({ name: { contains: "bolt" } })
  })

  it("a choice from a list, a kind and a mark — at once", async () => {
    const o = await start()
    await o.open()
    await o.press(o.mark("done")!)
    expect(o.latest()).toEqual({})
    await o.choose("done", en["value.yes"])
    expect(o.address()).toEqual({ done: { eq: true } })
    await o.press(o.mark("amount")!)
    await o.choose("amount", en["filter.empty"])
    expect(o.address()).toEqual({ done: { eq: true }, amount: { empty: true } })
    await o.press(o.mark("done")!)
    expect(o.address()).toEqual({ amount: { empty: true } })
    expect(o.lines()).toEqual(["amount"])
  })

  it("an erased value takes the condition away and leaves the line", async () => {
    const o = await start({ filter: { name: { contains: "bolt" } } })
    await o.open()
    await o.type("name", "")
    await o.pause()
    expect(o.address()).toEqual({})
    expect(o.lines()).toEqual(["name"])
    expect(wordsIn(o.card("name"))).toBe("")
    expect(focused()).toBe(o.input("name"))
  })

  it("a kind without a value takes it away too, and the value waits for its kind", async () => {
    const o = await start({ filter: { amount: { from: "10" } } })
    await o.open()
    await o.choose("amount", en["filter.eq"])
    expect(o.address()).toEqual({})
    expect(o.lines()).toEqual(["amount"])
    await o.choose("amount", en["filter.range"])
    expect(o.address()).toEqual({ amount: { from: "10" } })
  })

  it("a value that does not fit never gets to the address: the last good one acts, and the field says why", async () => {
    const o = await start({ filter: { amount: { from: "10" } } })
    await o.open()
    await o.type("amount", "abc")
    await o.pause()
    expect(o.latest()).toEqual({ amount: { from: "10" } })
    await act(async () => focused().blur())
    expect(wordsIn(o.card("amount"))).not.toBe("")
    expect(o.input("amount").getAttribute("aria-invalid")).toBe("true")
    expect(o.replaced).toEqual([])
    await o.type("amount", "20")
    expect(wordsIn(o.card("amount"))).toBe("")
    await o.pause()
    expect(o.latest()).toEqual({ amount: { from: "20" } })
  })

  it("a bound that does not fit keeps its words while the other one is typed", async () => {
    const o = await start()
    await o.open()
    await o.press(o.mark("amount")!)
    await o.type("amount", "abc")
    await act(async () => o.input("amount", 1).focus())
    await o.type("amount", "20", 1)
    await o.pause()
    expect(o.latest()).toEqual({})
    expect(wordsIn(o.card("amount"))).toBe(en["filter.refused"])
    expect(reasonOf(o.input("amount"))).toBe(en["filter.refused"])
    expect(o.input("amount", 1).getAttribute("aria-invalid")).toBeNull()
    const bounds = o.card("amount")!.querySelector('[role="group"]')
    expect(bounds?.getAttribute("aria-label")).toBe("amount")
    await o.type("amount", "10")
    await o.pause()
    expect(wordsIn(o.card("amount"))).toBe("")
    expect(o.latest()).toEqual({ amount: { from: "10", to: "20" } })
  })

  it("an unfinished day says nothing while it is typed and does not act", async () => {
    const o = await start({ filter: { due: { eq: "2026-12-05" } } })
    await o.open()
    await o.type("due", "2026-1")
    await o.pause()
    expect(o.latest()).toEqual({ due: { eq: "2026-12-05" } })
    expect(wordsIn(o.card("due"))).toBe("")
    await act(async () => focused().blur())
    expect(wordsIn(o.card("due"))).toBe(en["value.dateUnfinished"])
    await act(async () =>
      o.press(o.settings()!.querySelector('[data-action="done"]')!)
    )
    expect(o.latest()).toEqual({ due: { eq: "2026-12-05" } })
  })

  it("a condition the read has no place for beside the others stays in its field", async () => {
    const o = await start({ filter: { done: { eq: true } }, most: 1 })
    await o.open()
    await o.press(o.mark("name")!)
    await o.type("name", "bolt")
    await o.pause()
    expect(o.latest()).toEqual({ done: { eq: true } })
    expect(o.input("name").value).toBe("bolt")
    expect(wordsIn(o.card("name"))).toBe(en["filter.noRoom"])
    expect(reasonOf(o.input("name"))).toBe(en["filter.noRoom"])
    expect(o.input("name").getAttribute("aria-invalid")).toBe("true")
  })
})

describe("closing does not wait for the pause", () => {
  it.each<[string, (o: Opened) => unknown]>([
    [
      "Done",
      (o) => o.press(o.settings()!.querySelector('[data-action="done"]')!),
    ],
    ["Esc", () => act(async () => pressEscape())],
    [
      "another table",
      (o) =>
        o.press(o.table("second").querySelector('[data-action="filter"]')!),
    ],
    ["the table is gone", (o) => o.leave()],
  ])("%s: what fits acts", async (_, close) => {
    const o = await start({ hasSecond: true })
    await o.open()
    await o.press(o.mark("name")!)
    await o.type("name", "bolt")
    expect(o.latest()).toEqual({})
    await close(o)
    expect(o.latest()).toEqual({ name: { contains: "bolt" } })
    await o.pause()
    expect(o.replaced).toEqual([false])
  })

  it("a whole date of a period left by `Esc` acts, half of one does not", async () => {
    for (const [typed, filter] of [
      ["2026-12-05", { due: { from: "2026-12-05" } }],
      ["2026-12", {}],
    ] as const) {
      const o = await start()
      await o.open()
      await o.press(o.mark("due")!)
      await o.type("due", typed)
      await o.pause()
      expect(o.latest()).toEqual({})
      await act(async () => pressEscape())
      await settleFocus()
      expect(o.settings()).toBeNull()
      expect(o.latest()).toEqual(filter)
      cleanup()
    }
  })

  it("a line nobody has touched sends nothing: «Back» stays as it was", async () => {
    const o = await start()
    await o.open()
    await o.press(o.mark("name")!)
    await o.type("name", "bolt")
    await o.pause()
    await o.back()
    expect(o.lines()).toEqual([])
    await o.press(o.settings()!.querySelector('[data-action="done"]')!)
    expect(o.latest()).toEqual({})
    expect(o.replaced).toEqual([false])
  })
})

describe("the history", () => {
  it("one «Back» takes away the whole filter of the window", async () => {
    const o = await start()
    await o.open()
    await o.press(o.mark("name")!)
    await o.type("name", "bolt")
    await o.pause()
    await o.press(o.mark("amount")!)
    await o.type("amount", "5")
    await o.pause()
    await o.press(
      o.settings()!.querySelector('[data-action="reset-conditions"]')!
    )
    expect(o.latest()).toEqual({})
    await o.press(o.mark("name")!)
    await o.type("name", "nut")
    await o.pause()
    expect(o.replaced).toEqual([false, true, true, true])
    expect(o.filters()).toEqual([{}, { name: { contains: "nut" } }])
    await o.back()
    expect(o.address()).toEqual({})
    expect(o.lines()).toEqual([])
  })

  it("two changes before the first one has come are one entry too", async () => {
    const o = await start({ isSlow: true })
    await o.open()
    await o.press(o.mark("name")!)
    await o.type("name", "bolt")
    await o.pause()
    await o.type("name", "bolts")
    await o.pause()
    expect(o.replaced).toEqual([false, true])
  })

  it.each<[string, (o: Opened) => Promise<unknown>]>([
    ["«Back»", (o) => o.back()],
    ["a label over the table", (o) => o.unchip("name")],
    ["another link of the list", (o) => o.visit({ done: { eq: true } })],
    ["another day of a register", (o) => o.toDate("2026-12-05")],
  ])(
    "%s has changed the address: the next change makes a new entry",
    async (_, other) => {
      const o = await start()
      await o.open()
      await o.press(o.mark("name")!)
      await o.type("name", "bolt")
      await o.pause()
      await other(o)
      const before = o.replaced.length
      await o.press(o.mark("amount")!)
      await o.type("amount", "5")
      await o.pause()
      expect(o.replaced.slice(before)).toEqual([false])
    }
  )
})

it("another day of a register and the same day again: the next change makes a new entry", async () => {
  const o = await start()
  await o.toDate("2026-12-05")
  await o.open()
  await o.press(o.mark("name")!)
  await o.type("name", "bolt")
  await o.pause()
  await o.toDate("2026-12-06")
  await o.toDate("2026-12-05")
  await o.type("name", "bolts")
  await o.pause()
  expect(o.replaced).toEqual([false, false])
})

describe("the address has changed beside the window", () => {
  const filter = { name: { contains: "bolt" }, done: { eq: true } }

  it("a line shows what is in force, and one whose condition is gone goes", async () => {
    const o = await start({ filter })
    await o.open()
    await o.visit({ name: { starts: "nut" } })
    expect(o.lines()).toEqual(["name"])
    expect(o.input("name").value).toBe("nut")
    expect(o.card("name")!.textContent).toContain(en["filter.starts"])
    await o.back()
    expect(o.lines()).toEqual(["name", "done"])
    expect(o.input("name").value).toBe("bolt")
    await o.unchip("done")
    expect(o.lines()).toEqual(["name"])
    expect(o.mark("done")!.checked).toBe(false)
  })

  it("typed and not sent stays after «Back» and makes an entry of its own", async () => {
    const o = await start()
    await o.open()
    await o.press(o.mark("name")!)
    await o.type("name", "bolt")
    await o.pause()
    await o.type("name", "bolts")
    await o.back()
    expect(o.input("name").value).toBe("bolts")
    expect(focused()).toBe(o.input("name"))
    await o.pause()
    expect(o.latest()).toEqual({ name: { contains: "bolts" } })
    expect(o.replaced).toEqual([false, false])
  })

  it("a day not finished stays when its condition is taken away", async () => {
    const o = await start({ filter: { due: { from: "2026-12-05" } } })
    await o.open()
    await o.type("due", "2026-1", 1)
    await o.unchip("due")
    expect(o.input("due", 1).value).toBe("2026-1")
    await o.type("due", "2026-12-09", 1)
    await act(async () => focused().blur())
    expect(o.latest()).toEqual({
      due: { from: "2026-12-05", to: "2026-12-09" },
    })
  })

  it("an earlier own change that comes late takes nothing of what is typed since", async () => {
    const o = await start({ isSlow: true })
    await o.open()
    await o.press(o.mark("name")!)
    await o.type("name", "b")
    await o.pause()
    await o.type("name", "bolt")
    await o.arrive()
    expect(o.input("name").value).toBe("bolt")
    await o.pause()
    await o.arrive()
    expect(o.address()).toEqual({ name: { contains: "bolt" } })
    expect(o.input("name").value).toBe("bolt")
  })

  it("«Back» before the rows have come: the line goes, though nothing has changed on the screen", async () => {
    const o = await start({ isSlow: true })
    await o.open()
    await o.press(o.mark("name")!)
    await o.type("name", "bolt")
    await o.pause()
    expect(o.lines()).toEqual(["name"])
    await o.back()
    expect(o.lines()).toEqual([])
  })

  it("a change taken back before its rows have come leaves nothing to wait for", async () => {
    const o = await start({ isSlow: true })
    await o.open()
    await o.press(o.mark("name")!)
    for (const typed of ["bolt", "", "bolt"]) {
      await o.type("name", typed)
      await o.pause()
      if (typed === "") await o.arrive()
    }
    await o.arrive()
    expect(o.address()).toEqual({ name: { contains: "bolt" } })
    await o.unchip("name")
    await o.arrive()
    expect(o.lines()).toEqual([])
  })

  it("a change names only its own column: what another link has brought stays", async () => {
    const o = await start({ isSlow: true })
    await o.open()
    await o.press(o.mark("name")!)
    await o.type("name", "bolt")
    // Адреса вже інша, а екран її ще не показав.
    o.follow({ done: { eq: true } })
    await o.pause()
    await o.arrive()
    expect(o.latest()).toEqual({
      done: { eq: true },
      name: { contains: "bolt" },
    })
    expect(o.lines().sort()).toEqual(["done", "name"])
  })
})

describe("the window", () => {
  it("the bounds of a range say their names inside, and a reader hears them", async () => {
    const o = await start({ filter: { amount: { from: "10" } } })
    await o.open()
    const bounds = [
      ...o
        .card("amount")!
        .querySelectorAll<HTMLInputElement>("input:not([aria-hidden])"),
    ]
    expect(bounds.map((one) => one.placeholder)).toEqual(["from", "to"])
    expect(bounds.map((one) => one.labels?.[0]?.textContent)).toEqual([
      en["period.start"],
      en["period.end"],
    ])
  })

  it("the section stands between the others and counts what is in force", async () => {
    const o = await start({
      hasChoice: true,
      filter: { name: { contains: "bolt" } },
    })
    await o.open()
    expect(o.tabs()).toEqual([
      "Columns",
      "Filter1, conditions in force: 1",
      "Look",
    ])
    await o.press(o.mark("amount")!)
    expect(o.lines()).toHaveLength(2)
    expect(o.tabs()[1]).toBe("Filter1, conditions in force: 1")
    await o.unchip("name")
    expect(o.tabs()[1]).toBe("Filter")
  })

  it("what is not finished stays over another section and without the other sections", async () => {
    const o = await start({ hasChoice: true })
    await o.open()
    await o.press(o.mark("due")!)
    await o.type("due", "2026-1")
    await o.press(o.mark("amount")!)
    await o.type("amount", "abc")
    const isKept = () => [o.input("due").value, o.input("amount").value]
    await o.tab("look")
    await o.tab("filter")
    expect(isKept()).toEqual(["2026-1", "abc"])
    await o.press(o.table().querySelector('[data-action="table-settings"]')!)
    expect(o.input("due").closest("[hidden]")).not.toBeNull()
    await o.loseChoice()
    expect(o.tabs()).toEqual([])
    expect(o.input("due").closest("[hidden]")).toBeNull()
    expect(isKept()).toEqual(["2026-1", "abc"])
  })

  it("a label opens its condition; the focus returns to the label, and without it — to «Filter»", async () => {
    const o = await start({
      filter: { name: { contains: "bolt" }, amount: { from: "5" } },
    })
    const button = o.table().querySelector('[data-action="filter"]')
    await o.press(o.chip("amount"))
    expect(focused()).toBe(o.input("amount"))
    expect(button!.getAttribute("aria-expanded")).toBe("true")
    // Вікно вже стоїть: інша мітка веде фокус у ньому.
    await o.press(o.chip("name"))
    expect(focused()).toBe(o.input("name"))
    await act(async () => pressEscape())
    await settleFocus()
    expect(focused()).toBe(o.chip("name"))
    await o.press(o.chip("name"))
    await o.type("name", "")
    await o.pause()
    await act(async () => pressEscape())
    await settleFocus()
    expect(focused()).toBe(button)
    expect(button!.getAttribute("aria-expanded")).toBe("false")
  })

  it("over the whole screen of a phone a label leads to the card, not to the keyboard", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }))
    const o = await start({ filter: { name: { contains: "bolt" } } })
    await o.press(o.chip("name"))
    expect(focused()).toBe(o.card("name"))
  })

  it("«Filter» starts with the search of the fields; only what a condition suits is offered", async () => {
    const o = await start({ filter: { hidden: { eq: "x" } } })
    await o.open()
    expect((focused() as HTMLInputElement).type).toBe("search")
    // Поля немає в переліку, а умову на нього назвала адреса.
    expect(o.mark("hidden")).toBeNull()
    expect(o.lines()).toEqual(["hidden"])
    expect(o.mark("name")!.checked).toBe(false)
  })

  it("a removed condition leaves the focus with its neighbour, the last one — in the part", async () => {
    const o = await start({
      filter: { name: { contains: "bolt" }, done: { eq: true } },
    })
    await o.open()
    const remove = (name: string) =>
      o.card(name)!.querySelector<HTMLElement>('[data-part="remove"]')!
    for (const name of ["name", "done"]) {
      remove(name).focus()
      await o.press(remove(name))
      expect(o.latest()).toEqual(name === "name" ? { done: { eq: true } } : {})
      if (name === "name") expect(focused()).toBe(remove("done"))
    }
    expect(focused().textContent).toBe(en["filter.conditions"])
  })

  it("«Reset filter» of the window takes what is not finished too", async () => {
    const o = await start({ filter: { name: { contains: "bolt" } } })
    await o.open()
    await o.press(o.mark("amount")!)
    await o.type("amount", "abc")
    await o.press(
      o.settings()!.querySelector('[data-action="reset-conditions"]')!
    )
    expect(o.latest()).toEqual({})
    expect(o.lines()).toEqual([])
    await o.pause()
    expect(o.latest()).toEqual({})
  })

  it("a list without an address: the same filter, kept beside the list", async () => {
    const o = await start({ isOwn: true })
    await o.open()
    await o.press(o.mark("name")!)
    await o.type("name", "bolt")
    await o.pause()
    expect(o.address()).toEqual({ name: { contains: "bolt" } })
    await o.type("name", "bolts")
    await act(async () => pressEscape())
    expect(o.address()).toEqual({ name: { contains: "bolts" } })
  })
})

// Поле посилання на `Esc` знімає відмову, якої саме не давало (`ref-field.ts`).
it("an editor that has refused nothing does not take the words of the judge away", () => {
  const { result } = renderHook(
    () =>
      useLiveConditions({
        ...{ columns: available, known: available, rowScope: null },
        titleOf: ({ name }) => name,
        filter: new Map(),
        judge: () => new Map(),
        onFilter: () => {},
      }),
    {
      wrapper: ({ children }) =>
        createElement(CatalogProvider, { catalog }, children),
    }
  )
  const line = () => result.current.lines[0]!
  act(() => result.current.add(available.find((c) => c.name === "status")!))
  act(() => result.current.change("status", { items: ["Open"] }))
  expect(line().refusal).toBe("filter.noRoom")
  act(() => result.current.onRefused("status", "status", undefined))
  expect(line().refusal).toBe("filter.noRoom")
})
