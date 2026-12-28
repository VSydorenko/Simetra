// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react"
import { createElement, Fragment, type ReactElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  S,
  key,
  org,
  settle,
  task,
} from "../../data/store/__tests__/core-support"
import {
  answer as pressAnswer,
  askedQuestion,
  pressEscape,
  settleFocus,
} from "../../ui/__tests__/dialog.support"
import {
  NavigationProvider,
  useNavigation,
  type NavigationAdapter,
} from "simetra/ui"
import { SUBJECT } from "../../data/__tests__/support"
import { AppFrame } from "../frame/app-frame"
import { FrameBar } from "../frame/bar"
import { defineFrame } from "../frame/define"
import { HomeSections } from "../frame/home"
import { usePlace, useSections, type Section } from "../frame/hooks"
import { FrameMenu, type SignOutResult } from "../frame/menu"
import { testCatalog } from "../../data/store/testing/test-runtime"
import {
  HOURS,
  ICONS,
  MENU,
  OBJECTS_WITH_RIGHTS,
  ORG,
  REPORT,
  TASK,
  framed,
  interfaceOf,
  withPrices,
  withUse,
} from "./frame.support"
import { PRICES } from "../../ui/register/__tests__/registers.support"
import { registerReads } from "../../data/store/__tests__/core-support"
import { harness } from "./support"

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(window, "scrollTo").mockReturnValue()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

type Framed = Awaited<ReturnType<typeof framed>>

const names = (frame: ReturnType<typeof defineFrame>) =>
  frame.sections.map(({ subsystem }) => subsystem.name)

describe("defineFrame", () => {
  const catalog = (menu: Parameters<typeof interfaceOf>[0]) => ({
    ...testCatalog(OBJECTS_WITH_RIGHTS),
    interface: interfaceOf(menu),
  })
  const define = (
    menu: string | undefined,
    icons: object = ICONS,
    declared: Parameters<typeof interfaceOf>[0] = MENU
  ) => defineFrame(catalog(declared), { menu, icons: icons as typeof ICONS })

  it.each<[string, () => unknown, string]>([
    ["a menu that is not there", () => define("Nope"), "frame-menu-unknown"],
    ["a menu without sections", () => define("Setup"), "frame-menu-empty"],
    [
      "an icon without a component",
      () => define("Root", { building: ICONS.building }),
      "frame-icon-missing",
    ],
  ])("refuses %s", (_, make, code) => {
    expect(make).toThrow(TypeError)
    expect(make).toThrow(`(shell.${code})`)
  })

  it("the sections: the nested ones of menu in its order; without it every one that is not nested", () => {
    const declared = { ...MENU, Root: ["Empty", "Work"], Alone: [] }
    expect(names(define("Root", ICONS, declared))).toEqual(["Empty", "Work"])
    expect(names(define(undefined, ICONS, declared))).toEqual(["Root", "Alone"])
  })

  it("a catalog without subsystems has no sections", () => {
    expect(names(defineFrame(testCatalog(), { icons: {} }))).toEqual([])
  })
})

/** Права на читання лише названих об'єктів. */
const readable = (made: ReturnType<typeof harness>, ...labels: string[]) => {
  const { fake } = made
  fake.rightsSnapshot = {
    ...fake.rightsSnapshot,
    rights: fake.rightsSnapshot.rights.filter((r) => labels.includes(r.object)),
  }
  fake.rightsVersion = "2".repeat(64)
}
const TASK_LABEL = task.kindLabel

describe("the sections by the rights", () => {
  it("shows the objects that may be read, home first; the nested subsystem holds its own", async () => {
    const o = await framed()
    expect(o.menu()).toEqual([TASK, ORG])
    const links = o.all('[data-region="frame-menu"] a')
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Home", "/"],
      ["Tasks", "/tasks"],
      ["Companies", "/companies"],
    ])
    const nested = o.one(".simetra-frame-section__nested")!
    expect(nested.textContent).toBe("Setup titleCompanies")
    // Розділ без пунктів не показано.
    expect(o.container.textContent).not.toContain("Empty title")
  })

  it("denied: neither the object nor the section left without objects", async () => {
    const o = await framed({
      menu: { Root: ["A", "B"], A: [{ object: task }], B: [{ object: org }] },
      before: (made) => readable(made),
    })
    expect(o.menu()).toEqual([ORG])
    expect(o.container.textContent).not.toContain("A title")
    expect(o.container.textContent).toContain("B title")
  })

  it("asks a scoped object in the selected scope", async () => {
    // У чужому скоупі права немає; без вибраного скоупу питання вирішує сервер.
    const other = await framed({
      selectedScope: { org: "00000000-0000-4000-8000-0000000000b9" },
    })
    expect(other.menu()).toEqual([ORG])
    cleanup()
    const none = await framed({ selectedScope: {} })
    expect(none.menu()).toEqual([TASK, ORG])
  })

  it("an object without a list route, a command and a page are not there", async () => {
    const o = await framed({
      menu: {
        Root: ["Work"],
        Work: [
          { type: "page", page: "board" },
          { type: "command", object: task.id, command: `${task.id}#command:x` },
          { object: org },
        ],
      },
    })
    expect(o.menu()).toEqual([ORG])
  })

  it("awaiting hides what was not shown yet, and keeps what was", async () => {
    vi.useFakeTimers()
    const o = await framed({
      before: ({ fake }) =>
        void (fake.rightsError = { code: "command.unavailable" }),
    })
    const wait = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
        await settle()
      })
    expect(o.runtime.can("read", TASK, { scope: S })).toBe("awaiting-snapshot")
    expect(o.menu()).toEqual([ORG])
    // Бюджет повторів вичерпано: вирішить сервер, пункт показано.
    for (let i = 0; i < 50; i++) await wait(200)
    expect(o.runtime.can("read", TASK, { scope: S })).toBe("server-decides")
    expect(o.menu()).toEqual([TASK, ORG])

    o.fake.rightsError = undefined
    o.fake.holdRights = true
    // Повернення на вкладку читає права знову.
    act(() => {
      o.runtime.suspend()
      o.runtime.resume()
    })
    await wait(20)
    expect(o.runtime.can("read", TASK, { scope: S })).toBe("awaiting-snapshot")
    expect(o.menu()).toEqual([TASK, ORG])

    // Інший рантайм показаного не пам'ятає.
    const next = harness({ objects: OBJECTS_WITH_RIGHTS })
    next.fake.holdRights = true
    act(() => o.holder.replace(next.runtime))
    expect(next.runtime.can("read", TASK, { scope: S })).toBe(
      "awaiting-snapshot"
    )
    expect(o.menu()).toEqual([ORG])
  })

  it("a revoked right takes the item away", async () => {
    const o = await framed()
    expect(o.menu()).toEqual([TASK, ORG])
    await act(() => o.events.accessLost())
    expect(o.menu()).toEqual([ORG])
  })
})

const WITH_REPORT = {
  report: true,
  menu: {
    Root: ["Work"],
    Work: [{ object: task }, { type: "object" as const, object: REPORT.id }],
  },
}

describe("a report in the menu", () => {
  it("stands among the objects and is the place of its page", async () => {
    const o = await framed({ ...WITH_REPORT, before: withUse })
    expect(o.menu()).toEqual([TASK, HOURS])
    await o.go("/hours")
    const link = o.one(`[data-region="frame-menu"] [data-object="${HOURS}"]`)!
    // Показаний звіт лишається собою: натиск на пункт його не міняє.
    expect(link.getAttribute("href")).toMatch(/^\/hours\?view=[0-9a-f]{32}$/)
    expect(link.getAttribute("aria-current")).toBe("page")
    expect(o.one(".simetra-frame-bar__place")!.textContent).toBe(
      "Work title/Hours by task"
    )
  })

  it("is not there without the right to use it", async () => {
    const o = await framed(WITH_REPORT)
    expect(o.menu()).toEqual([TASK])
  })

  it("is not there without a route", async () => {
    const o = await framed({ ...WITH_REPORT, report: false, before: withUse })
    expect(o.menu()).toEqual([TASK])
  })
})

const PRICES_NAME = "InformationRegister.Prices"
const WITH_PRICES = {
  prices: true,
  menu: {
    Root: ["Work"],
    Work: [{ object: task }, { type: "object" as const, object: PRICES.id }],
  },
}

describe("a register in the menu", () => {
  it("is the place of its page, and the date in force stands in the address", async () => {
    const o = await framed({ ...WITH_PRICES, before: withPrices })
    expect(o.menu()).toEqual([TASK, PRICES_NAME])
    await o.go("/prices")
    const link = o.one(
      `[data-region="frame-menu"] [data-object="${PRICES_NAME}"]`
    )!
    expect(link.getAttribute("aria-current")).toBe("page")
    expect(o.one(".simetra-frame-bar__place")!.textContent).toBe(
      "Work title/Prices"
    )
    const source = () =>
      registerReads(o.fake, PRICES_NAME).at(-1)?.register?.source
    expect(source()).toBe("records")
    await o.go("/prices?at=2026-12-01")
    expect(source()).toMatchObject({
      virtualTable: "sliceLast",
      at: "2026-12-01T23:59:59.999999Z",
    })
  })

  it("is not there without the right to read it", async () => {
    const o = await framed(WITH_PRICES)
    expect(o.menu()).toEqual([TASK])
  })

  it("is not there without a route", async () => {
    const o = await framed({
      ...{ ...WITH_PRICES, prices: false, before: withPrices },
    })
    expect(o.menu()).toEqual([TASK])
  })
})

describe("the place and the current item", () => {
  it.each<
    [string, [string, string | null][], string, string | undefined | null]
  >([
    // Адреса; поточні пункти меню; смуга; адреса посилання у смузі
    ["/", [["Home", "page"]], "Home", undefined],
    ["/tasks", [["Tasks", "page"]], "Work title/Tasks", undefined],
    ["/my-tasks", [["Tasks", "page"]], "Work title/Tasks", undefined],
    ["/companies", [["Companies", "page"]], "Work title/Companies", undefined],
    [`/tasks/${key(1)}`, [["Tasks", "true"]], "Tasks/t1", "/tasks"],
    ["/tasks/new", [["Tasks", "true"]], "Tasks/New record", "/tasks"],
    ["/own", [], "", undefined],
    ["/nowhere", [], "", undefined],
  ])("%s", async (initial, current, place, list) => {
    const o = await framed({ initial })
    expect(
      o
        .all(".simetra-frame-menu__sections a[aria-current]")
        .map((a) => [a.textContent, a.getAttribute("aria-current")])
    ).toEqual(current)
    const bar = o.one('[data-region="frame-bar"] .simetra-frame-bar__place')!
    expect(bar.textContent).toBe(place)
    expect(bar.querySelector("a")?.getAttribute("href")).toBe(list)
  })

  it("the name in the bar is read by the card alone and goes with the row", async () => {
    // Лише смуга: «Відкриті» в меню мають власний вигляд.
    const o = await framed({
      initial: `/tasks/${key(1)}`,
      frame: (frame, page) =>
        createElement(Fragment, null, createElement(FrameBar, { frame }), page),
    })
    const here = () => o.one(".simetra-frame-bar__here")?.textContent
    expect(here()).toBe("t1")
    // Смуга читає вигляд самої картки: без рамки їх стільки ж.
    const alone = await framed({
      initial: `/tasks/${key(1)}`,
      frame: (_, page) => page,
    })
    // Після розриву каналу ядро перечитує кожен видимий вигляд об'єкта.
    const views = async (made: typeof o) => {
      const from = made.events.viewRequests(TASK).length
      await act(async () => {
        await made.events.channelLost(TASK)
        await made.events.channelRejoined(TASK)
      })
      return made.events.viewRequests(TASK).length - from
    }
    const shown = await views(alone)
    expect(shown).toBeGreaterThan(0)
    expect(await views(o)).toBe(shown)
    await act(() => o.events.accessLost())
    expect(o.one('[data-region="frame-bar"]')!.textContent).not.toContain("t1")
  })

  it("a slow move to a card of another object: neither the old name nor a read of the old key", async () => {
    const o = await framed({ initial: `/tasks/${key(1)}` })
    const bar = () => o.one(".simetra-frame-bar__place")!.textContent
    expect(bar()).toContain("t1")
    o.fake.hold = () => true
    let moved: Promise<void> | undefined
    await act(async () => {
      moved = o.router.navigate({ to: `/companies/${S}` })
      await settle()
    })
    // Картка ще стара, а смуга вже каже нове місце.
    expect(o.one("[data-region=card]")!.dataset.object).toBe(TASK)
    expect(bar()).toBe("Companies")
    const asked = o.events
      .viewRequests(ORG)
      .map(({ query }) => JSON.stringify(query))
    expect(asked.length + o.fake.pending.length).toBeGreaterThan(0)
    expect(asked.filter((text) => text.includes(key(1)))).toEqual([])
    // Кинута навігація дійшла б за секунду, коли `window` тесту вже нема.
    o.fake.hold = undefined
    await act(async () => {
      o.fake.deliverAll()
      await moved
    })
    expect(o.one("[data-region=card]")!.dataset.object).toBe(ORG)
  })

  it("the object in the bar opens the list with the address it was left with", async () => {
    const o = await framed({ initial: "/my-tasks?q=x" })
    await act(async () => {
      o.navigation.openCard(TASK, key(1))
      await settle()
    })
    expect(o.router.state.location.pathname).toBe(`/tasks/${key(1)}`)
    await act(async () => {
      fireEvent.click(o.one("[data-place=list]")!)
      await settle()
    })
    expect(o.router.state.location.href).toBe("/my-tasks?q=x")
  })
})

describe("AppFrame", () => {
  const count = (o: Framed) => o.one("[data-count]")?.dataset.count
  const press = (o: Framed, selector: string) =>
    act(async () => {
      fireEvent.click(o.one(selector)!)
      await settle()
    })

  it("is there while the holder has a runtime, without a navigation; the page keeps its state", async () => {
    const o = await framed({
      props: { notice: createElement("i", { "data-strip": "" }) },
    })
    await press(o, "[data-count]")
    act(() => o.holder.replace(undefined))
    expect(o.one("[data-region=frame-menu]")).toBeNull()
    expect(o.one("[data-region=frame-bar]")).toBeNull()
    expect(o.one("[data-strip]")).not.toBeNull()
    expect(count(o)).toBe("1")
    act(() =>
      o.holder.replace(harness({ objects: OBJECTS_WITH_RIGHTS }).runtime)
    )
    expect(o.one("[data-region=frame-menu]")).not.toBeNull()
    expect(o.one("[data-region=frame-bar]")).not.toBeNull()
    expect(count(o)).toBe("1")
    await act(async () => void (await settle()))
  })

  it("is not there on a route with simetraFrame: false", async () => {
    const o = await framed({ initial: "/login" })
    expect(o.one("[data-count]")).not.toBeNull()
    expect(o.one("[data-region=frame-menu]")).toBeNull()
    await o.go("/own")
    expect(o.one("[data-region=frame-menu]")).not.toBeNull()
  })

  it("names the user only in the runtime of the subject", async () => {
    const user = { subject: SUBJECT, name: "Myroslava Savchuk" }
    const shown = (o: Framed) =>
      o.one(".simetra-frame-menu__user")!.textContent!
    expect(shown(await framed({ props: { user } }))).toBe("MSMyroslava Savchuk")
    cleanup()
    const other = { ...user, subject: "user-2" }
    expect(shown(await framed({ props: { user: other } }))).toBe("UUser")
  })

  describe("sign-out", () => {
    const CARD = `/tasks/${key(1)}`
    const field = (o: Framed) =>
      o.one("input[data-field=title]") as HTMLInputElement
    const answer = (name: string) =>
      act(async () => {
        pressAnswer(name)
        await settle()
      })
    const asked = () => askedQuestion() !== null
    const button = (o: Framed) => o.one("[data-action=user-menu]")!
    const item = () => document.querySelector<HTMLElement>("[data-do=sign-out]")
    /** «Вийти» — пункт меню користувача: діє, щойно меню зникло. */
    const pressSignOut = async (o: Framed) => {
      await press(o, "[data-action=user-menu]")
      await act(async () => {
        fireEvent.click(item()!)
        await settle()
      })
    }
    const refusal = (o: Framed) => o.one(".simetra-frame-menu__refusal")!

    it("an edit: nothing is sent before the answer; «Stay» keeps the edit, «Leave» sends once", async () => {
      const onSignOut = vi.fn(() => Promise.resolve({ ok: true }))
      const o = await framed({ initial: CARD, props: { onSignOut } })
      act(() => void fireEvent.change(field(o), { target: { value: "mine" } }))
      await pressSignOut(o)
      expect(asked()).toBe(true)
      expect(onSignOut).toHaveBeenCalledTimes(0)
      await answer("Stay")
      expect(asked()).toBe(false)
      expect(field(o).value).toBe("mine")
      expect(onSignOut).toHaveBeenCalledTimes(0)

      await pressSignOut(o)
      await answer("Leave")
      expect(onSignOut).toHaveBeenCalledTimes(1)
    })

    it.each<[string, () => Promise<SignOutResult>, string, string]>([
      [
        "a code",
        () => Promise.resolve({ ok: false, code: "command.forbidden" }),
        "command.forbidden",
        "You do not have permission to do this.",
      ],
      [
        "a broken request",
        () => Promise.reject(new Error("network")),
        "command.internal",
        "",
      ],
    ])(
      "a refusal (%s) stands by the button; the session and the edit stay, and it can be repeated",
      async (_, onSignOut, code, text) => {
        const o = await framed({ initial: CARD, props: { onSignOut } })
        act(
          () => void fireEvent.change(field(o), { target: { value: "mine" } })
        )
        await pressSignOut(o)
        await answer("Leave")
        expect(refusal(o).dataset.code).toBe(code)
        expect(refusal(o).textContent).toContain(text)
        expect(refusal(o).textContent).not.toBe("")
        expect(o.holder.current()).toBe(o.runtime)
        expect(field(o).value).toBe("mine")
        expect(button(o).getAttribute("aria-busy")).toBeNull()
        // Новий натиск прибирає стару відмову.
        await pressSignOut(o)
        expect(refusal(o).textContent).toBe("")
      }
    )

    // На телефоні до кнопки дістаються лише через відкрите меню.
    it("from the open menu: the question can be answered, «Stay» keeps the edit and sends nothing", async () => {
      const onSignOut = vi.fn(() => Promise.resolve({ ok: true }))
      const o = await framed({ initial: CARD, props: { onSignOut } })
      act(() => void fireEvent.change(field(o), { target: { value: "mine" } }))
      await press(o, "[data-action=menu]")
      expect(o.one("[data-region=frame-menu]")!.dataset.state).toBe("open")
      await pressSignOut(o)
      expect(asked()).toBe(true)
      expect(askedQuestion()!.closest("[inert]")).toBeNull()
      await answer("Stay")
      expect(asked()).toBe(false)
      expect(field(o).value).toBe("mine")
      expect(onSignOut).toHaveBeenCalledTimes(0)
    })

    it("Esc in the question over the open menu closes the question alone", async () => {
      const o = await framed({ initial: CARD })
      act(() => void fireEvent.change(field(o), { target: { value: "mine" } }))
      await press(o, "[data-action=menu]")
      await pressSignOut(o)
      await settleFocus()
      expect(askedQuestion()!.contains(document.activeElement)).toBe(true)
      await act(async () => {
        pressEscape()
        await settle()
      })
      expect(asked()).toBe(false)
      expect(o.one("[data-region=frame-menu]")!.dataset.state).toBe("open")
      expect(field(o).value).toBe("mine")
    })

    it("the button is busy while the request runs and takes no second press", async () => {
      let finish: (result: SignOutResult) => void = () => {}
      const onSignOut = vi.fn(
        () => new Promise<SignOutResult>((done) => (finish = done))
      )
      const o = await framed({ props: { onSignOut } })
      await pressSignOut(o)
      expect(button(o).getAttribute("aria-busy")).toBe("true")
      await pressSignOut(o)
      expect(onSignOut).toHaveBeenCalledTimes(1)
      await act(async () => finish({ ok: true }))
      expect(button(o).getAttribute("aria-busy")).toBeNull()
    })
  })

  // Клавіатуру, вигляд і порядок Tab на телефоні судить e2e; тут — лише те,
  // чого з браузера не видно відразу: що стає недоступним і чи вертається.
  describe("the open menu", () => {
    const opened = async (initial = "/") => {
      const o = await framed({
        initial,
        frame: (frame, page) =>
          createElement(
            Fragment,
            null,
            createElement(AppFrameWithLive, { frame, page })
          ),
      })
      o.one("[data-action=menu]")!.focus()
      await press(o, "[data-action=menu]")
      expect(state(o)).toBe("open")
      return o
    }
    const state = (o: Framed) =>
      o.one("[data-region=frame-menu]")!.dataset.state
    const inert = (o: Framed, selector: string) =>
      o.one(selector)!.closest("[inert]") !== null

    // Вікно платформи Esc далі не пускає, а чуже може.
    it.each([
      ["div", "dialog"],
      ["div", "alertdialog"],
      ["dialog", undefined],
    ])(
      "Esc in a window of the application (%s, %s) is not for the menu",
      async (tag, role) => {
        const o = await opened()
        const own = document.createElement(tag)
        if (role !== undefined) own.setAttribute("role", role)
        o.container.append(own)
        fireEvent.keyDown(own, { key: "Escape" })
        expect(state(o)).toBe("open")
      }
    )

    it("takes the focus to the item of the page, to the first one on a page out of the menu", async () => {
      await opened("/companies")
      expect(document.activeElement?.textContent).toBe("Companies")
      cleanup()
      await opened("/own")
      expect(document.activeElement?.textContent).toBe("Home")
    })

    it("takes the focus; the page is inert, but not the live regions, the notice and the button", async () => {
      const o = await opened()
      expect(document.activeElement?.textContent).toBe("Home")
      expect(inert(o, "[data-count]")).toBe(true)
      expect(inert(o, ".simetra-frame-bar__place")).toBe(true)
      for (const kept of [
        "[data-live]",
        "[data-strip]",
        "[data-action=menu]",
        "[data-region=frame-menu]",
        // `inert` не дає елементові натисків, а натиск поза меню його закриває.
        ".simetra-frame-scrim",
      ])
        expect(inert(o, kept), kept).toBe(false)
    })

    it.each<[string, (o: Framed) => void]>([
      [
        "Esc",
        () => fireEvent.keyDown(document.activeElement!, { key: "Escape" }),
      ],
      [
        "a press outside",
        (o) => fireEvent.click(o.one(".simetra-frame-scrim")!),
      ],
      [
        "a link of the same page",
        (o) => fireEvent.click(o.one("[data-home]")!),
      ],
      ["a navigation", (o) => void o.router.navigate({ to: "/own" })],
    ])(
      "%s closes it: the page is back, the focus is on the button",
      async (_, close) => {
        const o = await opened()
        await act(async () => {
          close(o)
          await settle()
        })
        expect(state(o)).toBe("closed")
        expect(o.all("[inert]")).toEqual([])
        expect(document.activeElement).toBe(o.one("[data-action=menu]"))
      }
    )
  })
})

function AppFrameWithLive(props: {
  frame: Parameters<typeof useSections>[0]
  page: ReactElement
}) {
  return createElement(
    AppFrame,
    {
      frame: props.frame,
      onSignOut: () => Promise.resolve({ ok: true }),
      notice: createElement("button", { "data-strip": "" }),
    },
    props.page,
    createElement("div", { role: "status", "data-live": "" })
  )
}

/** Адаптер застосунку, написаний до появи `leave`. */
function WithoutLeave(props: { children: ReactElement }) {
  const adapter = { ...useNavigation(), leave: undefined }
  return createElement(
    NavigationProvider,
    { adapter: adapter as unknown as NavigationAdapter },
    props.children
  )
}

describe("the menu of the user", () => {
  it("a theme and a density show at once and the menu stays; Esc closes it alone", async () => {
    localStorage.clear()
    const o = await framed()
    const click = (target: Element) =>
      act(async () => {
        fireEvent.click(target)
        await settle()
      })
    await click(o.one("[data-action=menu]")!)
    const button = o.one("[data-action=user-menu]")!
    act(() => button.focus())
    await click(button)
    const option = (value: string) =>
      document.querySelector(`[role=menuitemradio][data-value=${value}]`)!
    expect(option("system").getAttribute("aria-checked")).toBe("true")
    await click(option("dark"))
    await click(option("compact"))
    const { dataset } = document.documentElement
    expect([dataset.theme, dataset.density]).toEqual(["dark", "compact"])
    expect(option("dark").getAttribute("aria-checked")).toBe("true")
    const popup = document.querySelector("[role=menu]")!
    expect(popup.closest("[inert]")).toBeNull()

    await act(async () => {
      fireEvent.keyDown(popup, { key: "Escape" })
      await settle()
    })
    expect(document.querySelector("[role=menu]")).toBeNull()
    expect(o.one("[data-region=frame-menu]")!.dataset.state).toBe("open")
    expect(document.activeElement).toBe(button)
    localStorage.clear()
  })
})

describe("the collapsed menu", () => {
  it("a press collapses it and the next visit finds it so; the links keep their names", async () => {
    localStorage.clear()
    const o = await framed()
    const region = () => o.one('[data-region="frame-menu"]')!
    expect(region().hasAttribute("data-collapsed")).toBe(false)
    const button = () => o.one('[data-action="collapse-menu"]')!
    fireEvent.click(button())
    expect(region().hasAttribute("data-collapsed")).toBe(true)
    expect(button().textContent).toBe("Expand the menu")
    const link = o.one(`[data-object="${TASK}"]`)!
    expect([link.textContent, link.title]).toEqual(["Tasks", "Tasks"])
    cleanup()
    const again = await framed()
    expect(again.one("[data-collapsed]")).not.toBeNull()
    localStorage.clear()
  })
})

describe("the frame in parts", () => {
  it("an adapter of your own without leave is refused before the first press of «Sign out»", async () => {
    vi.spyOn(console, "error").mockReturnValue()
    vi.spyOn(console, "warn").mockReturnValue()
    const o = await framed({
      frame: (frame) =>
        createElement(
          WithoutLeave,
          null,
          createElement(FrameMenu, {
            frame,
            onSignOut: () => Promise.resolve({ ok: true }),
          })
        ),
    }).catch((error: unknown) => error)
    const shown = o instanceof Error ? o.message : (o as Framed).container
    expect(typeof shown === "string" ? shown : shown.textContent).toContain(
      "(ui.navigation-method-missing)"
    )
  })

  it("the parts without AppFrame: one menu, one bar, the same sections at home", async () => {
    const o = await framed({
      frame: (frame, page) =>
        createElement(
          Fragment,
          null,
          createElement(FrameMenu, {
            frame,
            onSignOut: () => Promise.resolve({ ok: true }),
          }),
          createElement(FrameBar, { frame }),
          createElement(HomeSections, { frame }),
          page
        ),
      before: (made) => readable(made, TASK_LABEL),
    })
    const home = o
      .all("[data-region=home] [data-object]")
      .map((link) => link.dataset.object)
    expect(home).toEqual([TASK, ORG])
    expect(home).toEqual(o.menu())
    expect(o.one(".simetra-frame-bar__place")!.textContent).toBe("Home")
    expect(o.one("[data-action=menu]")).toBeNull()
    // Без рантайму розділів немає: кожна відповідь була б «вирішить сервер».
    act(() => o.holder.replace(undefined))
    expect(o.one("[data-region=home]")).toBeNull()
    expect(o.menu()).toEqual([])
  })

  it("only the hooks: titles, addresses and the place", async () => {
    const lines = (section: Section): unknown[] => [
      section.title,
      ...section.items.map((item) =>
        item.type !== "subsystem"
          ? [item.title, item.to, item.href, item.current]
          : lines(item)
      ),
    ]
    let seen: unknown
    const Own = ({ frame }: { frame: Parameters<typeof useSections>[0] }) => {
      const { page, section, object } = usePlace(frame)
      seen = [useSections(frame).map(lines), page, section, object?.title]
      return null
    }
    await framed({
      initial: "/companies",
      frame: (frame, page) =>
        createElement(Fragment, null, createElement(Own, { frame }), page),
    })
    expect(seen).toEqual([
      [
        [
          "Work title",
          ["Tasks", "/tasks", "/tasks", undefined],
          ["Setup title", ["Companies", "/companies", "/companies", "page"]],
        ],
      ],
      "list",
      "Work title",
      "Companies",
    ])
  })
})
