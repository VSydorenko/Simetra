// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { pressEscape, settleFocus } from "../../__tests__/dialog.support"
import { en } from "../../model/messages"
import { field, opened } from "./filter.support"

/** Картка умови: її поле над таблицею — позначка, місце, назва й вид. */

type Opened = Awaited<ReturnType<typeof opened>>

beforeEach(
  () => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
)
const runtimes: Opened["runtime"][] = []
afterEach(() => {
  cleanup()
  for (const one of runtimes.splice(0)) one.dispose()
  vi.useRealTimers()
})

/** Відкриває вікно над вибором, у якому лежить `screen`. */
async function start(
  screen?: object,
  options: Parameters<typeof opened>[0] = {}
) {
  const o = await opened({
    kept:
      screen === undefined
        ? null
        : { kind: "listVariant", format: 4, columns: ["name"], screen },
    ...options,
  })
  runtimes.push(o.runtime)
  await o.open()
  return o
}

type Part = "on-screen" | "left" | "right" | "title" | "empty" | "remove"
const part = (o: Opened, name: string, which: Part) =>
  o.card(name)?.querySelector<HTMLInputElement>(`[data-part="${which}"]`) ??
  null
const focused = () => document.activeElement
/** Поля над таблицею: назва реквізиту й що написано в полі. */
const over = (o: Opened) =>
  [...o.table().querySelectorAll<HTMLElement>("[data-screen-field]")].map(
    (one) => one.dataset.screenField
  )
const titleOver = (o: Opened, name: string) =>
  o.field(name).querySelector(".simetra-screen-field__title")!.textContent
/** Запис чекає паузи: після неї — поля вибору, як вони лежать у тілі. */
const stored = async (o: Opened) => {
  await o.wait(1_000)
  const last = o.written.at(-1)
  return last?.format === 4 ? last.screen : undefined
}
const type = (input: HTMLInputElement, value: string) =>
  act(async () => void fireEvent.change(input, { target: { value } }))
const action = (o: Opened, name: string) =>
  o.settings()!.querySelector<HTMLElement>(`[data-action="${name}"]`)
const esc = async () => {
  act(pressEscape)
  await settleFocus()
}

describe("«on the screen»", () => {
  it("puts an empty field over the table and takes it off; the kind of the card stays its kind", async () => {
    const o = await start()
    await o.press(o.mark("name")!)
    expect(part(o, "name", "on-screen")!.checked).toBe(false)
    expect(part(o, "name", "title")).toBeNull()
    expect(part(o, "name", "left")).toBeNull()
    await o.choose("name", en["filter.starts"])
    expect(await stored(o)).toBeUndefined()
    await o.press(part(o, "name", "on-screen")!)
    expect(over(o)).toEqual(["name"])
    expect(focused()).toBe(part(o, "name", "on-screen"))
    expect(await stored(o)).toEqual({
      fields: ["name"],
      kinds: { name: "starts" },
    })
    expect(o.latest()).toEqual({})
    await esc()
    const input = o.field("name").querySelector("input")!
    expect(input.placeholder).toBe(en["filter.starts"])

    await o.open()
    await o.press(part(o, "name", "on-screen")!)
    expect(over(o)).toEqual([])
    expect((await stored(o))?.fields).toEqual([])
    expect(o.lines()).toEqual(["name"])
  })

  it("a condition in force keeps acting: a label becomes a field and back", async () => {
    const filter = { name: { contains: "bolt" } }
    const o = await start(undefined, { filter })
    expect(o.chip("name")).not.toBeNull()
    await o.press(part(o, "name", "on-screen")!)
    expect(o.chip("name")).toBeNull()
    expect(o.field("name").textContent).toContain("bolt")
    await o.press(part(o, "name", "on-screen")!)
    expect(o.chip("name")).not.toBeNull()
    expect(o.filters()).toEqual([filter])
  })

  it.each<[string, (o: Opened) => Promise<void>]>([
    ["«×»", (o) => o.press(part(o, "name", "remove")!)],
    ["the mark of the list of fields", (o) => o.press(o.mark("name")!)],
  ])("%s takes the card, the condition and the field", async (_, take) => {
    const o = await start(
      { fields: ["name", "gone", "done"] },
      { filter: { name: { contains: "bolt" }, done: { eq: true } } }
    )
    await take(o)
    expect(o.lines()).toEqual(["done"])
    expect(o.mark("name")!.checked).toBe(false)
    expect(over(o)).toEqual(["done"])
    expect(o.latest()).toEqual({ done: { eq: true } })
    expect((await stored(o))?.fields).toEqual(["gone", "done"])
  })

  it("«×» of an empty card takes the field too", async () => {
    const o = await start({ fields: ["name"] })
    await o.press(part(o, "name", "remove")!)
    expect(o.lines()).toEqual([])
    expect(await stored(o)).toEqual({ fields: [] })
  })
})

describe("the order", () => {
  it("the fields first as they stand, then the rest; the focus goes with its card", async () => {
    const o = await start(
      { fields: ["due", "name"] },
      { filter: { status: { in: ["Open"] }, name: { contains: "x" } } }
    )
    expect(o.lines()).toEqual(["due", "name", "status"])
    const isOff = (name: string, which: Part) =>
      part(o, name, which)!.getAttribute("aria-disabled") === "true"
    expect([isOff("due", "left"), isOff("due", "right")]).toEqual([true, false])
    expect([isOff("name", "left"), isOff("name", "right")]).toEqual([
      false,
      true,
    ])
    await o.press(part(o, "due", "right")!)
    expect(o.lines()).toEqual(["name", "due", "status"])
    expect(over(o)).toEqual(["name", "due"])
    expect(focused()).toBe(part(o, "due", "right"))
    await o.press(part(o, "status", "on-screen")!)
    await o.press(part(o, "status", "left")!)
    expect(o.lines()).toEqual(["name", "status", "due"])
    expect(focused()).toBe(part(o, "status", "left"))
    expect((await stored(o))?.fields).toEqual(["name", "status", "due"])
  })

  it("a field the place has already given is not touched and not stepped on", async () => {
    const o = await start(
      { fields: ["name", "done", "due", "amount"] },
      { fixed: "done" }
    )
    expect(over(o)).toEqual(["name", "due", "amount"])
    await o.press(part(o, "due", "left")!)
    expect(over(o)).toEqual(["due", "name", "amount"])
    expect((await stored(o))?.fields).toEqual(["due", "done", "name", "amount"])
    await o.press(part(o, "amount", "remove")!)
    expect((await stored(o))?.fields).toEqual(["due", "done", "name"])
    // Поля тут бути не може, тож картка про нього й не питає.
    await o.press(o.mark("done")!)
    expect(part(o, "done", "on-screen")).toBeNull()
    await o.press(part(o, "done", "remove")!)
    expect((await stored(o))?.fields).toEqual(["due", "done", "name"])
  })
})

describe("the kind", () => {
  it("of a field is kept, of another card is not", async () => {
    const o = await start({ fields: ["name"] })
    await o.press(o.mark("amount")!)
    await o.choose("amount", en["filter.eq"])
    await o.wait(1_000)
    expect(o.written).toEqual([])
    await o.choose("name", en["filter.starts"])
    expect(await stored(o)).toEqual({
      fields: ["name"],
      kinds: { name: "starts" },
    })
    await esc()
    await o.typeOver("name", "bo")
    await o.pause()
    expect(o.latest()).toEqual({ name: { starts: "bo" } })
  })

  it("«is empty» without a value is turned on and off in the card", async () => {
    const o = await start({ fields: ["due"], kinds: { due: "empty" } })
    await o.press(part(o, "due", "empty")!)
    expect(o.latest()).toEqual({ due: { empty: true } })
    expect(part(o, "due", "empty")!.checked).toBe(true)
    await o.press(part(o, "due", "empty")!)
    expect(o.latest()).toEqual({})
    expect(part(o, "due", "empty")!.checked).toBe(false)
    expect(over(o)).toEqual(["due"])
    expect(o.written).toEqual([])
  })

  it("«is empty» of a card whose field is taken off is turned on there", async () => {
    const o = await start({ fields: ["due"], kinds: { due: "empty" } })
    await o.press(part(o, "due", "on-screen")!)
    await o.press(part(o, "due", "empty")!)
    expect(o.latest()).toEqual({ due: { empty: true } })
    expect(part(o, "due", "empty")).toBeNull()
    expect(focused()).toBe(part(o, "due", "remove"))
  })
})

describe("the title", () => {
  it("stands in the field as it is typed; written after the pause, without outer spaces", async () => {
    const o = await start({ fields: ["due", "name"] })
    const input = part(o, "due", "title")!
    expect(input.placeholder).toBe("Title over the list: due")
    expect(input.value).toBe("")
    await type(input, "For ")
    expect(input.value).toBe("For ")
    expect(titleOver(o, "due")).toBe("For")
    expect(o.written).toEqual([])
    await type(input, "For the time")
    expect(await stored(o)).toEqual({
      fields: ["due", "name"],
      titles: { due: "For the time" },
    })
    // Порожня — знову назва реквізиту.
    await type(input, " ")
    expect(titleOver(o, "due")).toBe("due")
    expect(await stored(o)).toEqual({ fields: ["due", "name"] })
  })

  it("of another tab takes the place of the one typed and written here", async () => {
    const o = await start({ fields: ["due"] })
    const input = part(o, "due", "title")!
    await type(input, "Here ")
    await o.wait(1_000)
    await o.readKept({
      ...{ kind: "listVariant", format: 4 },
      screen: { fields: ["due"], titles: { due: "There" } },
    })
    expect(input.value).toBe("There")
  })

  it.each<[string, (input: HTMLInputElement) => Promise<void> | void]>([
    ["leaving it", (input) => act(() => input.blur())],
    ["`Enter`", (input) => void fireEvent.keyDown(input, { key: "Enter" })],
    ["closing the window", () => esc()],
  ])("%s does not wait for the pause", async (_, go) => {
    const o = await start({ fields: ["due"] })
    const input = part(o, "due", "title")!
    await act(async () => input.focus())
    await type(input, "Period ")
    await act(async () => go(input))
    expect(o.written).toHaveLength(1)
    expect(o.written[0]).toMatchObject({
      screen: { titles: { due: "Period" } },
    })
    expect(o.filters()).toEqual([{}])
  })
})

describe("«Restore defaults»", () => {
  it("is there while something is chosen and takes only the fields", async () => {
    const filter = { name: { contains: "bolt" } }
    const o = await start(
      { fields: ["name", "due"], titles: { name: "Words" } },
      { filter }
    )
    const note = () =>
      o.settings()!.textContent!.includes(en["filter.usualNote"])
    expect(note()).toBe(true)
    action(o, "usual-fields")!.focus()
    await o.press(action(o, "usual-fields")!)
    expect(over(o)).toEqual([])
    expect(o.latest()).toEqual(filter)
    expect(o.filters()).toEqual([filter])
    expect(note()).toBe(false)
    expect(action(o, "usual-fields")).toBeNull()
    expect(focused()).toBe(action(o, "reset-conditions"))
    await o.wait(1_000)
    expect(o.written).toEqual([
      { kind: "listVariant", format: 4, columns: ["name"] },
    ])
    // Назва пішла разом із вибором.
    await o.press(part(o, "name", "on-screen")!)
    expect(part(o, "name", "title")!.value).toBe("")
  })

  it("is not there for a person who has chosen columns only", async () => {
    const o = await start(undefined, {
      kept: { kind: "listVariant", format: 4, columns: ["name"] },
    })
    expect(action(o, "reset-conditions")).not.toBeNull()
    expect(action(o, "usual-fields")).toBeNull()
  })
})

describe("a field that may not be taken off here", () => {
  const held = async (filter: Record<string, unknown>) => {
    const o = await start(undefined, {
      ...{ kept: undefined, fields: [field("name", "contains")], filter },
    })
    const mark = o.mark("name")!
    expect([mark.checked, mark.disabled]).toEqual([true, true])
    expect(
      document.getElementById(mark.getAttribute("aria-describedby")!)!
        .textContent
    ).toBe(en["filter.fieldHeld"])
    return o
  }

  it("empty: the mark says why, and there is no «×»", async () => {
    const o = await held({})
    expect(part(o, "name", "remove")).toBeNull()
    // Сусідня картка — без поля, тож прибирається як завжди.
    await o.press(o.mark("amount")!)
    await o.press(part(o, "amount", "remove")!)
    expect(o.lines()).toEqual(["name"])
  })

  it("filled: «×» clears the condition by its name, and the focus goes to the value", async () => {
    const o = await held({ name: { contains: "bolt" } })
    const clear = part(o, "name", "remove")!
    expect(clear.getAttribute("aria-label")).toBe("Clear the condition: name")
    await o.press(clear)
    expect(o.latest()).toEqual({})
    expect(o.lines()).toEqual(["name"])
    expect(part(o, "name", "remove")).toBeNull()
    expect(focused()).toBe(o.input("name"))
  })
})

it("nothing of it where the choice is not kept, and for a column only the address names", async () => {
  const filter = { name: { contains: "x" }, hidden: { contains: "y" } }
  const o = await start({ fields: ["name"] }, { filter })
  expect(part(o, "name", "on-screen")).not.toBeNull()
  expect(part(o, "hidden", "on-screen")).toBeNull()
  await o.loseChoice()
  expect(o.lines()).toEqual(["name", "hidden"])
  expect(part(o, "name", "on-screen")).toBeNull()
  expect(part(o, "name", "title")).toBeNull()
  expect(action(o, "usual-fields")).toBeNull()
})
