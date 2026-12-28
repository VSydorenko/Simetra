// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ORG, TASK, key, settle } from "../../data/store/__tests__/core-support"
import {
  answer,
  askedQuestion,
  pressEscape,
  settleFocus,
} from "../../ui/__tests__/dialog.support"
import {
  HOURS,
  OBJECTS_WITH_RIGHTS,
  REPORT,
  besidePanel,
  framed,
  withUse,
  panelTitle,
} from "./frame.support"

// Що рамка дає палітрі й меню «Створити», і коли діє `Ctrl K`. Правила самої
// палітри — у `ui/palette`, справжні клавіші й телефон — в e2e.

beforeEach(() => {
  // Відвідані картки інакше стояли б у палітрі наступного тесту.
  localStorage.clear()
  vi.spyOn(window, "scrollTo").mockReturnValue()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

type Framed = Awaited<ReturnType<typeof framed>>

const OBJECTS = OBJECTS_WITH_RIGHTS.map((entry) => ({
  ...entry,
  search: { fields: ["title"], mode: "contains" as const },
  operationFacts: { create: { right: "create" as const } },
  rights: undefined,
}))

const palette = () =>
  document.querySelector<HTMLElement>(".simetra-dialog--top")
const lines = () =>
  [...document.querySelectorAll<HTMLElement>("[data-line]")].map(
    (one) => one.dataset.line
  )
const settled = () => act(async () => void (await settle()))
async function shortcut(init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    // Та сама клавіша в українській розкладці.
    ...{ key: "л", code: "KeyK", ctrlKey: true },
    ...{ bubbles: true, cancelable: true },
    ...init,
  })
  act(() => void (document.activeElement ?? document.body).dispatchEvent(event))
  await settled()
  await settleFocus()
  return event
}
async function choose(line: string) {
  fireEvent.click(document.querySelector(`[data-line="${line}"]`)!)
  await settled()
  await settleFocus()
}
const type = (text: string) =>
  act(() => {
    fireEvent.change(palette()!.querySelector("input")!, {
      target: { value: text },
    })
  })

describe("the palette of the frame", () => {
  it("offers «Create» with a route, the sections and, for a text, the lists: the page's own first", async () => {
    const o = await framed({ objects: OBJECTS, initial: "/companies" })
    await shortcut()
    expect(lines()).toEqual([
      `create:${TASK}`,
      "theme:light",
      "theme:dark",
      `section:${TASK}`,
      `section:${ORG}`,
    ])
    type("t")
    expect(lines().filter((one) => one!.startsWith("list:"))).toEqual([
      `list:${ORG}`,
      `list:${TASK}`,
    ])
    await choose(`list:${TASK}`)
    expect(o.router.state.location.pathname).toBe("/tasks")
    expect(o.router.state.location.search).toEqual({ q: "t" })
  })

  it("a report is a line of the sections, never of «Create» or a search in a list", async () => {
    const o = await framed({
      objects: OBJECTS,
      report: true,
      menu: { Root: ["Work"], Work: [{ type: "object", object: REPORT.id }] },
      before: withUse,
    })
    await shortcut()
    expect(lines()).toEqual(["theme:light", "theme:dark", `section:${HOURS}`])
    type("h")
    expect(lines().filter((one) => one!.startsWith("list:"))).toEqual([])
    await choose(`section:${HOURS}`)
    expect(o.router.state.location.pathname).toBe("/hours")
  })

  it("on the page of a record it offers what is created from it, and nothing on a list", async () => {
    const objects = OBJECTS.map((entry) =>
      entry.name === "Task" ? { ...entry, basisOf: [entry.id] } : entry
    )
    const from = () => lines().filter((one) => one!.startsWith("create-from:"))
    const page = await framed({ initial: `/tasks/${key(1)}`, objects })
    expect(from()).toEqual([])
    await shortcut()
    type("Create")
    expect(from()).toHaveLength(1)
    await choose(from()[0]!)
    expect(page.router.state.location).toMatchObject({
      pathname: "/tasks/new",
      state: { simetraNewSource: { object: TASK, key: key(1) } },
    })
    cleanup()
    await framed({ initial: "/tasks", objects })
    await shortcut()
    type("Create")
    expect(from()).toEqual([])
  })

  it("Ctrl K opens and closes it, and does nothing over a window; the focus returns", async () => {
    const o = await framed({ objects: OBJECTS, initial: `/tasks/${key(1)}` })
    const field = o.one("input[data-field=title]") as HTMLInputElement
    field.focus()
    expect((await shortcut()).defaultPrevented).toBe(true)
    expect(palette()!.contains(document.activeElement)).toBe(true)
    await shortcut()
    expect(palette()).toBeNull()
    expect(document.activeElement).toBe(field)

    const own = document.createElement("div")
    own.setAttribute("role", "dialog")
    document.body.append(own)
    await shortcut()
    expect(palette()).toBeNull()
    own.remove()
  })

  it("a choice over an unsaved edit asks; «Stay» keeps the edit", async () => {
    const o = await framed({ objects: OBJECTS, initial: `/tasks/${key(1)}` })
    const field = () => o.one("input[data-field=title]") as HTMLInputElement
    act(() => void fireEvent.change(field(), { target: { value: "mine" } }))
    await shortcut()
    await choose(`section:${ORG}`)
    expect(palette()).toBeNull()
    expect(askedQuestion()).not.toBeNull()
    act(() => answer("Stay"))
    await settled()
    expect(field().value).toBe("mine")
    expect(o.router.state.location.pathname).toBe(`/tasks/${key(1)}`)
  })

  it("opens over a record panel: Esc closes the palette alone, and a choice asks the panel", async () => {
    const o = await framed({
      objects: OBJECTS,
      initial: "/beside",
      more: (root) => [besidePanel(root)],
    })
    act(
      () => void fireEvent.change(panelTitle(), { target: { value: "mine" } })
    )
    await shortcut()
    expect(palette()).not.toBeNull()
    act(pressEscape)
    await settled()
    expect(palette()).toBeNull()
    expect(askedQuestion()).toBeNull()
    expect(panelTitle().value).toBe("mine")

    await shortcut()
    await choose(`section:${ORG}`)
    expect(askedQuestion()).not.toBeNull()
    act(() => answer("Stay"))
    await settled()
    expect(panelTitle().value).toBe("mine")
    expect(o.router.state.location.pathname).toBe("/beside")
  })

  it("search and create can be removed from the bar, the key too", async () => {
    const o = await framed({
      objects: OBJECTS,
      props: { search: false, create: false },
    })
    expect(o.one("[data-action=search]")).toBeNull()
    expect(o.one("[data-action=create-menu]")).toBeNull()
    expect((await shortcut()).defaultPrevented).toBe(false)
    expect(palette()).toBeNull()
  })
})

describe("«Create» of the bar", () => {
  const open = async (o: Framed) => {
    fireEvent.click(o.one("[data-action=create-menu]")!)
    await settled()
    return [...document.querySelectorAll<HTMLElement>("[data-do]")]
  }

  it("opens the new record of the chosen object", async () => {
    const o = await framed({ objects: OBJECTS })
    const items = await open(o)
    expect(items.map((one) => one.dataset.do)).toEqual([TASK])
    fireEvent.click(items[0]!)
    await settled()
    await settleFocus()
    expect(o.router.state.location.pathname).toBe("/tasks/new")
  })

  it("without a selected scope the object is there, disabled, with the reason", async () => {
    const o = await framed({ objects: OBJECTS, selectedScope: {} })
    const [item] = await open(o)
    expect(item!.getAttribute("aria-disabled")).toBe("true")
    expect(item!.textContent).toContain("first choose")
  })
})
