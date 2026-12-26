// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import {
  createBrowserHistory,
  type RouterHistory,
} from "@tanstack/react-router"
import { Profiler, createElement } from "react"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { failedWrite } from "../../data/__tests__/support"
import {
  OBJECTS,
  ORG,
  TASK,
  isPage,
  key,
  seed,
  settle,
} from "../../data/store/__tests__/core-support"
import { createFakeSource } from "../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../data/store/testing/test-runtime"
import { en } from "simetra/ui/model"
import { catalogRights } from "../../model/runtime/__tests__/entries"
import {
  answer,
  askedQuestion as question,
  pressEscape,
  pressMouse,
  settleFocus,
} from "../../ui/__tests__/dialog.support"
import { installStyles } from "../../ui/__tests__/stylesheet"
import { openModeOf } from "../record-window"
import { entityCardRoute, entityListRoute } from "../routes"
import { browserHistory, harness, memoryRouter, route } from "./support"

const task = { kind: "Catalog", name: "Task" } as const

// jsdom не має розкладки: без висоти області список не малює рядків.
beforeAll(() => {
  installStyles("simetra-virtual")
  for (const name of ["clientHeight", "offsetHeight"])
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get: () => 600,
    })
})

let width = 1280
const histories: RouterHistory[] = []
beforeEach(() => {
  width = 1280
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: width <= Number(/^\(max-width: ([\d.]+)px\)$/.exec(query)?.[1]),
  }))
  // jsdom сторінки не прокручує: місце тримає підміна.
  vi.stubGlobal("scrollX", 0)
  vi.stubGlobal("scrollY", 0)
  vi.spyOn(window, "scrollTo").mockImplementation(((to: ScrollToOptions) => {
    vi.stubGlobal("scrollX", to.left)
    vi.stubGlobal("scrollY", to.top)
  }) as typeof window.scrollTo)
})
afterEach(async () => {
  cleanup()
  // Розмонтування повторює зупинений вихід: історія має дійти до кінця.
  await settle()
  for (const history of histories.splice(0)) history.destroy()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** Дає дійти переходам історії jsdom: кожен — таймер, відкіт — ще один. */
const drain = () =>
  act(async () => {
    for (let n = 0; n < 12; n++) {
      await new Promise<void>((done) => setTimeout(done, 0))
      await settle()
    }
  })

const LIST = "/tasks?sort=title&tab=mine"

/** Історія /start (0), список (1); список показано. */
async function onList(
  options: { state?: object; openMode?: "window" | "page" | "panel" } = {}
) {
  const made = harness({
    openMode: options.openMode ?? "window",
    objects: OBJECTS.map((entry) => ({
      ...entry,
      rights: catalogRights(),
      search: { fields: ["title"], mode: "contains" as const },
    })),
  })
  seed(made.fake, 4, 40)
  const o = { ...made, ...screenOf(made, browserHistory("/start")) }
  await drain()
  act(
    () =>
      void o.router.navigate({ to: LIST, state: options.state ?? {} } as never)
  )
  await drain()
  expect(o.place()).toEqual({ href: LIST, index: 1 })
  return o
}

/** The application over the browser history as it is now. */
function screenOf(
  { app, holder }: ReturnType<typeof harness>,
  history: RouterHistory
) {
  histories.push(history)
  const entity = app.object(task)
  /** Сторінка, що вантажиться, доки тест її не відпустить. */
  let arrive = () => {}
  const slow = new Promise<void>((done) => (arrive = done))
  const { router, element } = memoryRouter({
    app,
    data: holder,
    history,
    initial: "",
    routes: (root) => [
      route(root, "/start", { component: () => null }),
      route(root, "/slow", { loader: () => slow, component: () => null }),
      route(root, "/tasks", entityListRoute(entity)),
      route(root, "/tasks/$id", entityCardRoute(entity)),
    ],
  })
  const { container } = render(element)
  return {
    router,
    history,
    container,
    arrive: () => arrive(),
    /** Адреса вкладки й номер запису історії. */
    place: () => ({
      href: window.location.pathname + window.location.search,
      index: (window.history.state as { __TSR_index: number }).__TSR_index,
    }),
    list: () => container.querySelector<HTMLElement>("[data-scroll]")!,
    row: (n: number) =>
      container.querySelector<HTMLElement>(
        `[data-row-key="${key(n)}"] [role="row"]`
      )!,
  }
}
type OnList = Awaited<ReturnType<typeof onList>>

const theWindow = () => screen.queryByRole("dialog", { name: "Task" })
const title = () =>
  theWindow()!.querySelector<HTMLInputElement>('input[data-field="title"]')!
const type = (value: string) =>
  act(() => void fireEvent.change(title(), { target: { value } }))
const press = async (name: string) => {
  const button = [...theWindow()!.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name
  )
  expect(button, name).toBeDefined()
  act(() => void fireEvent.click(button!))
  await drain()
}

async function onRecord(n = 2) {
  const o = await onList()
  await open(o, n)
  expect(title().value).toBe(`t${n}`)
  return o
}
const open = async (o: OnList, n: number, held: object = {}) => {
  act(() => {
    o.row(n).focus()
    fireEvent.click(o.row(n), held)
  })
  await drain()
}

const back = async () => {
  act(() => window.history.back())
  await drain()
}
const escape = async () => {
  act(pressEscape)
  await drain()
}
const pressOutside = async () => {
  const backdrop = document.querySelector(".simetra-dialog__backdrop")!
  act(() => {
    fireEvent.pointerDown(backdrop, { pointerType: "mouse" })
    fireEvent.mouseDown(backdrop)
    fireEvent.click(backdrop)
  })
  await drain()
}
const WAYS: [string, () => Promise<void>][] = [
  ["Esc", escape],
  ["the button", () => press("Close")],
  ["a press outside", pressOutside],
  ["«Back»", back],
]

const OPENED = { href: LIST, index: 2 }
const CLOSED = { href: LIST, index: 1 }

describe("openModeOf", () => {
  it.each([
    ["window", 619, "page"],
    ["window", 620, "window"],
    ["window", 1280, "window"],
    ["panel", 619, "page"],
    ["panel", 1199, "page"],
    ["panel", 1200, "panel"],
    ["page", 1280, "page"],
    [undefined, 1280, "page"],
  ] as const)("%s on %d px opens the %s", (declared, screen, mode) => {
    const fits = (least: number) => screen >= least
    expect(openModeOf({ page: false, fits, declared })).toBe(mode)
    expect(openModeOf({ page: true, fits, declared })).toBe("page")
  })
})

describe("a record in a window over its list", () => {
  it("opens over the list: the address, the rows and the scroll place stay; the history has the object and the key alone", async () => {
    const o = await onList()
    const list = o.list()
    act(() => {
      list.scrollTop = 200
      fireEvent.scroll(list)
    })
    await drain()
    const pages = o.fake.log.filter(isPage).length
    expect(pages).toBeGreaterThan(0)
    await open(o, 14)
    expect(title().value).toBe("t14")
    expect(o.place()).toEqual(OPENED)
    expect(o.router.latestLocation.state).toHaveProperty("simetraRecord", {
      object: TASK,
      key: key(14),
      from: LIST,
    })
    expect(
      Object.keys(window.history.state as object).filter(
        (name) => name !== "key" && !name.startsWith("__")
      )
    ).toEqual(["simetraRecord"])
    await settleFocus()
    expect(document.activeElement).toBe(theWindow())
    // Шлях до списку дає вікно, а не картка в ньому.
    expect(theWindow()!.querySelector('[data-action="list"]')).toBeNull()

    await escape()
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual(CLOSED)
    expect(o.list()).toBe(list)
    expect(list.scrollTop).toBe(200)
    expect(o.fake.log.filter(isPage)).toHaveLength(pages)
  })

  it.each(WAYS)(
    "%s closes an untouched record: the focus is on its row, and the next «Back» leaves the list",
    async (_, close) => {
      const o = await onRecord()
      await close()
      expect(question()).toBeNull()
      expect(theWindow()).toBeNull()
      expect(o.place()).toEqual(CLOSED)
      await settleFocus()
      expect(document.activeElement).toBe(o.row(2))
      await back()
      expect(o.place()).toEqual({ href: "/start", index: 0 })
    }
  )

  it("the page stays where it is when a record opens, closes and comes back; another move goes to its top", async () => {
    const o = await onList()
    const scroll = (top: number) => window.scrollTo({ left: 7, top })
    const place = () => [window.scrollX, window.scrollY]
    scroll(120)
    await open(o, 2)
    expect(theWindow()).not.toBeNull()
    expect(place()).toEqual([7, 120])
    for (const [move, shown] of [
      [escape, false],
      [() => act(() => window.history.forward()), true],
      [back, false],
    ] as const) {
      await move()
      await drain()
      expect(theWindow() !== null).toBe(shown)
      expect(place()).toEqual([7, 120])
    }
    const record = { simetraRecord: { object: TASK, key: key(2) } }
    for (const [name, to] of [
      ["another state alone", { to: ".", search: true, state: { own: 1 } }],
      [
        "another address with a record",
        { to: ".", search: { sort: "-title" }, state: record },
      ],
      ["another page", { to: "/start" }],
    ] as const) {
      scroll(120)
      act(() => void o.router.navigate(to as never))
      await drain()
      expect(place(), name).toEqual([0, 0])
    }
    expect(o.place().href).toBe("/start")
  })

  it("two presses on a row before the window stands make one history entry", async () => {
    const o = await onList()
    act(() => {
      fireEvent.click(o.row(2))
      fireEvent.click(o.row(2))
    })
    await drain()
    expect(title().value).toBe("t2")
    expect(o.place()).toEqual(OPENED)
    await escape()
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual(CLOSED)
  })

  it("a record that is gone says so, and «Back to list» closes the window", async () => {
    const o = await onRecord()
    await act(() => o.events.rowRemoved(TASK, key(2)))
    await drain()
    expect(theWindow()!.textContent).toContain(en["card.unavailable"])
    await press(en["action.openList"])
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual(CLOSED)
  })

  // jsdom зливає два кроки назад в один, браузер іде на обидва: рахуються кроки.
  it("closing twice at once goes back once", async () => {
    const o = await onRecord()
    const steps = vi.spyOn(o.history, "go")
    act(() => {
      pressEscape()
      pressEscape()
    })
    await drain()
    expect(steps).toHaveBeenCalledOnce()
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual(CLOSED)
  })

  it.each([
    ...WAYS.map(([name, way]) => [name, way, CLOSED] as const),
    [
      "«Open on page»",
      () => press("Open on page"),
      { href: `/tasks/${key(2)}`, index: 2 },
    ] as const,
  ])(
    "%s with an entered value asks; «Stay» keeps it, «Leave» goes",
    async (_, close, target) => {
      const o = await onRecord()
      type("mine")
      for (let times = 0; times < 2; times++) {
        await close()
        expect(question()).not.toBeNull()
        expect(o.place()).toEqual(OPENED)
        act(() => answer("Stay"))
        await drain()
        expect(question()).toBeNull()
        expect(title().value).toBe("mine")
      }
      await close()
      act(() => answer("Leave"))
      await drain()
      expect(theWindow()).toBeNull()
      expect(o.place()).toEqual(target)
    }
  )

  it.each(WAYS.slice(0, 3))(
    "%s during a save waits and closes after it",
    async (_, close) => {
      const o = await onRecord()
      type("mine")
      o.wire.hold = true
      await press("Save")
      await close()
      expect(question()).toBeNull()
      expect(title().value).toBe("mine")
      act(() => o.wire.release())
      await drain()
      expect(o.fake.row(TASK, key(2))!.values).toMatchObject({ title: "mine" })
      expect(theWindow()).toBeNull()
      expect(o.place()).toEqual(CLOSED)
    }
  )

  it("a refused save keeps the window with the entered value, and closing asks", async () => {
    const o = await onRecord()
    type("mine")
    o.wire.hold = true
    await press("Save")
    await escape()
    o.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    act(() => o.wire.release())
    await drain()
    expect(title().value).toBe("mine")
    expect(question()).not.toBeNull()
    expect(o.place()).toEqual(OPENED)
  })

  it("«Open on page» is an icon with a name for a reader and a hint for a mouse", async () => {
    await onRecord()
    const button = screen.getByRole("button", { name: "Open on page" })
    expect(button.title).toBe("Open on page")
    expect(button.textContent).toBe("")
  })

  it("«Open on page» takes the place of the window; «Back» returns to the list", async () => {
    const o = await onRecord()
    await press("Open on page")
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual({ href: `/tasks/${key(2)}`, index: 2 })
    expect(
      o.container.querySelector<HTMLElement>('[data-region="card"]')!.dataset
        .key
    ).toBe(key(2))
    await back()
    expect(o.place()).toEqual(CLOSED)
    expect(theWindow()).toBeNull()
  })

  it("the page load after F5 keeps the window; closing it gives the focus to the row", async () => {
    const before = await onRecord()
    cleanup()
    before.history.destroy()
    expect(before.place()).toEqual(OPENED)
    // Нова сторінка над тією самою вкладкою: фокуса до вікна не мав ніхто.
    const o = screenOf(before, createBrowserHistory())
    await drain()
    expect(title().value).toBe("t2")
    await escape()
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual(CLOSED)
    await settleFocus()
    expect(document.activeElement).toBe(o.row(2))
  })

  it("the server HTML has no window, and the page takes it over without a mismatch", async () => {
    const made = harness({ openMode: "window" })
    const routes = (root: Parameters<typeof route>[0]) => [
      route(root, "/tasks", entityListRoute(made.app.object(task))),
    ]
    const options = { app: made.app, data: made.holder, routes }
    const server = memoryRouter({ ...options, initial: "/tasks" })
    await server.router.load()
    const html = renderToString(server.element)
    expect(html).toContain('data-region="list"')

    const history = browserHistory("/tasks")
    histories.push(history)
    history.replace("/tasks", {
      simetraRecord: { object: TASK, key: key(2) },
    })
    history.flush()
    const client = memoryRouter({ ...options, history, initial: "" })
    await client.router.load()
    const container = document.body.appendChild(document.createElement("div"))
    container.innerHTML = html
    const frames: boolean[] = []
    const problems: unknown[] = []
    let page!: Root
    await act(async () => {
      page = hydrateRoot(
        container,
        createElement(
          Profiler,
          { id: "page", onRender: () => frames.push(theWindow() !== null) },
          client.element
        ),
        { onRecoverableError: (error) => problems.push(error) }
      )
    })
    await drain()
    expect(problems).toEqual([])
    expect(frames[0]).toBe(false)
    expect(title().value).toBe("t2")
    act(() => page.unmount())
    container.remove()
  })

  it("the application changed the address under the record: closing keeps the new one", async () => {
    const o = await onRecord()
    act(
      () =>
        void o.router.navigate({
          to: ".",
          search: { sort: "title", tab: "mine", more: 1 },
          state: true,
        } as never)
    )
    await drain()
    expect(o.place().index).toBe(3)
    await escape()
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual({ href: `${LIST}&more=1`, index: 3 })
  })

  it("the row is not among the drawn ones: the focus goes to the list", async () => {
    const o = await onList()
    act(
      () =>
        void o.router.navigate({
          to: ".",
          search: true,
          state: { simetraRecord: { object: TASK, key: key(9) } },
        } as never)
    )
    await drain()
    expect(title().value).toBe("t9")
    expect(o.row(9)).toBeNull()
    await escape()
    expect(theWindow()).toBeNull()
    await settleFocus()
    const grid = o.container.querySelector('[role="grid"]')!
    expect(grid.contains(document.activeElement)).toBe(true)
  })

  it("a link leaves the window in place while its page loads, and Esc does not cancel it", async () => {
    const o = await onRecord()
    act(() => void o.router.navigate({ to: "/slow" } as never))
    await drain()
    expect(o.history.location.pathname).toBe("/slow")
    expect(title().value).toBe("t2")
    await escape()
    act(() => o.arrive())
    await drain()
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual({ href: "/slow", index: 3 })
  })

  it("Esc does not cancel a link that keeps the history state of the window", async () => {
    const o = await onRecord()
    act(() => void o.router.navigate({ to: "/slow", state: true } as never))
    await drain()
    expect(o.router.latestLocation.state).toHaveProperty("simetraRecord")
    await escape()
    act(() => o.arrive())
    await drain()
    expect(o.place()).toEqual({ href: "/slow", index: 3 })
  })

  it("Esc between a move to the list without the record and its frame does not cancel it", async () => {
    const o = await onRecord()
    const target = { to: ".", search: { sort: "-title" }, state: {} }
    await act(async () => {
      void o.router.navigate(target as never)
      // Мить, коли роутер уже знає нову адресу, а React ще не малював.
      for (
        let n = 0;
        n < 50 && "simetraRecord" in o.router.latestLocation.state;
        n++
      )
        await Promise.resolve()
      expect(o.router.latestLocation.search).toEqual({ sort: "-title" })
      expect(theWindow()).not.toBeNull()
      // Новий запис історії вже в браузері: крок назад пішов би з нього.
      o.history.flush()
      pressEscape()
    })
    await drain()
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual({ href: "/tasks?sort=-title", index: 3 })
  })

  it("a pause of the search that ends under the window keeps it open", async () => {
    const o = await onList()
    const input = o.container.querySelector<HTMLInputElement>(
      ".simetra-search input"
    )!
    fireEvent.change(input, { target: { value: "t" } })
    await open(o, 2)
    type("mine")
    // Пауза набору триває 250 мс.
    await act(() => new Promise((done) => setTimeout(done, 300)))
    await drain()
    // Адресу змінює пошук, а не людина: введене на місці, питання немає.
    expect(title().value).toBe("mine")
    expect(question()).toBeNull()
    expect(o.router.latestLocation.search).toMatchObject({
      q: "t",
      tab: "mine",
    })
    expect(o.place().index).toBe(2)
  })
})

describe("a record in a panel beside its list", () => {
  const inPanel = async (n = 2) => {
    const o = await onList({ openMode: "panel" })
    await open(o, n)
    expect(title().value).toBe(`t${n}`)
    return o
  }
  const selected = (o: OnList) =>
    [...o.container.querySelectorAll('[aria-selected="true"]')].map(
      (row) => row.closest<HTMLElement>("[data-row-key]")!.dataset.rowKey
    )
  const search = async (o: OnList, value: string) => {
    const input = o.container.querySelector<HTMLInputElement>(
      ".simetra-search input"
    )!
    act(() => input.focus())
    fireEvent.change(input, { target: { value } })
    await act(() => new Promise((done) => setTimeout(done, 300)))
    await drain()
  }
  const SEARCHED = { q: "t", tab: "mine" }

  it("another row takes the place of the record: the panel stands, its row is selected, and one «Back» closes it", async () => {
    const o = await inPanel()
    const panel = theWindow()
    expect(document.querySelector(".simetra-dialog__backdrop")).toBeNull()
    for (const n of [3, 4]) {
      await open(o, n)
      expect(title().value).toBe(`t${n}`)
      expect(selected(o)).toEqual([key(n)])
      expect(o.place()).toEqual(OPENED)
      await settleFocus()
      expect(document.activeElement).toBe(panel)
    }
    await open(o, 4)
    expect(o.place()).toEqual(OPENED)
    await back()
    expect(theWindow()).toBeNull()
    expect(selected(o)).toEqual([])
    expect(o.place()).toEqual(CLOSED)
  })

  it("another row with an entered value asks: «Stay» keeps the record and its row, «Leave» opens the other", async () => {
    const o = await inPanel()
    type("mine")
    await open(o, 3)
    expect(question()).not.toBeNull()
    act(() => answer("Stay"))
    await drain()
    expect(title().value).toBe("mine")
    expect(selected(o)).toEqual([key(2)])
    expect(o.place()).toEqual(OPENED)

    await open(o, 3)
    act(() => answer("Leave"))
    await drain()
    expect(question()).toBeNull()
    expect(title().value).toBe("t3")
    expect(selected(o)).toEqual([key(3)])
    expect(o.place()).toEqual(OPENED)
    await settleFocus()
    expect(theWindow()!.contains(document.activeElement)).toBe(true)
  })

  it("a search beside the panel keeps the entered value; «Close» asks once, moves once and keeps the search", async () => {
    const o = await inPanel()
    type("mine")
    await search(o, "t")
    expect(title().value).toBe("mine")
    expect(question()).toBeNull()
    await press("Close")
    const moves = vi.fn()
    const off = o.history.subscribe(moves)
    act(() => {
      answer("Leave")
      pressEscape()
    })
    await drain()
    off()
    expect(question()).toBeNull()
    expect(theWindow()).toBeNull()
    expect(moves).toHaveBeenCalledOnce()
    expect(o.router.latestLocation.search).toMatchObject(SEARCHED)
    expect(o.place().index).toBe(2)
    await back()
    expect(o.place()).toEqual(CLOSED)
  })

  it("«Back» after a search closes the panel and returns the list as it was", async () => {
    const o = await inPanel()
    await search(o, "t")
    await open(o, 3)
    expect(o.router.latestLocation.search).toMatchObject(SEARCHED)
    await back()
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual(CLOSED)
  })

  it("the second press of a double one on another row is dropped", async () => {
    const o = await inPanel()
    pressMouse(o.row(3))
    await drain()
    expect(title().value).toBe("t3")
    // `false` — браузер фокуса на рядок не переносить.
    expect(fireEvent.mouseDown(o.row(3), { detail: 2 })).toBe(false)
  })

  it("a panel that closes after a save leaves the focus in the search", async () => {
    const o = await inPanel()
    type("mine")
    o.wire.hold = true
    await press("Save")
    await press("Close")
    const input = o.container.querySelector<HTMLInputElement>(
      ".simetra-search input"
    )!
    act(() => input.focus())
    act(() => o.wire.release())
    await drain()
    expect(theWindow()).toBeNull()
    await settleFocus()
    expect(document.activeElement).toBe(input)
  })

  it("Esc in the list closes nothing and reaches the page; in the panel it closes", async () => {
    const o = await inPanel()
    const reached = vi.fn()
    window.addEventListener("keydown", reached)
    act(() => o.row(3).focus())
    await escape()
    window.removeEventListener("keydown", reached)
    expect(reached).toHaveBeenCalledOnce()
    expect(theWindow()).not.toBeNull()
    act(() => title().focus())
    await escape()
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual(CLOSED)
    await settleFocus()
    expect(document.activeElement).toBe(o.row(2))
  })
})

describe("where a record opens as a page", () => {
  const PAGE = { href: `/tasks/${key(2)}`, index: 2 }

  it.each([{ ctrlKey: true }, { metaKey: true }])(
    "a press with %j",
    async (held) => {
      const o = await onList()
      await open(o, 2, held)
      expect(theWindow()).toBeNull()
      expect(o.place()).toEqual(PAGE)
    }
  )

  it("a narrow screen; a window already open stays when the screen narrows", async () => {
    const o = await onRecord()
    type("mine")
    width = 619
    act(() => void window.dispatchEvent(new Event("resize")))
    await drain()
    expect(title().value).toBe("mine")
    await escape()
    act(() => answer("Leave"))
    await drain()
    await open(o, 2)
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual(PAGE)
  })

  it.each([
    ["page", 1280],
    ["panel", 1199],
  ] as const)(
    "an object with openMode %j on %d px",
    async (openMode, screen) => {
      width = screen
      const o = await onList({ openMode })
      await open(o, 2)
      expect(theWindow()).toBeNull()
      expect(o.place()).toEqual(PAGE)
    }
  )
})

describe("what the history state may not show", () => {
  it.each<[string, unknown]>([
    ["another object", { object: ORG, key: key(2) }],
    ["no key", { object: TASK }],
    ["an empty key", { object: TASK, key: "" }],
    ["a key that is no text", { object: TASK, key: 2 }],
    ["a text", `${TASK}/${key(2)}`],
    ["null", null],
  ])("%s opens no window", async (_, simetraRecord) => {
    const o = await onList({ state: { simetraRecord } })
    expect(o.row(2)).not.toBeNull()
    expect(theWindow()).toBeNull()
  })

  it("a lost right: the window says so and shows no value, the entered one neither", async () => {
    const o = await onRecord()
    type("secret-draft")
    await act(() => o.events.rightsNarrowed({ hold: true }))
    await drain()
    expect(theWindow()!.textContent).toContain(en["state.hidden"])
    for (const value of ["secret-draft", "t2", "body 2"])
      expect(document.body.outerHTML).not.toContain(value)
  })

  it("another user: no value of the previous one, and the record is read anew", async () => {
    const o = await onRecord()
    type("secret-draft")
    // Іншому користувачеві сервер цього рядка не віддає.
    const fake = createFakeSource({ objects: OBJECTS })
    seed(fake, 1, 1)
    const next = createTestRuntime({ fake, catalog: testCatalog(OBJECTS) })
    act(() => o.holder.replace(next.runtime))
    await drain()
    expect(theWindow()).not.toBeNull()
    expect(theWindow()!.querySelector("[data-field]")).toBeNull()
    for (const value of ["secret-draft", "t2", "body 2"])
      expect(document.body.outerHTML).not.toContain(value)
    await escape()
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual(CLOSED)
  })

  it("a removed record leaves «Close»", async () => {
    const o = await onRecord()
    await act(() => o.events.rowRemoved(TASK, key(2)))
    await drain()
    expect(theWindow()!.querySelector("[data-field]")).toBeNull()
    await press("Close")
    expect(question()).toBeNull()
    expect(theWindow()).toBeNull()
    expect(o.place()).toEqual(CLOSED)
  })
})
