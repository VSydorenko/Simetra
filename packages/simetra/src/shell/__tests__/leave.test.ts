// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import type { AnyRoute, RouterHistory } from "@tanstack/react-router"
import { createElement, useEffect, useReducer, useRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  NavigationProvider,
  useExitQuestion,
  useNavigation,
  type ExitGuard,
  type ExitQuestion,
} from "simetra/ui"
import type { ExitRisk } from "simetra/ui/model"
import { browserHistory, harness, memoryRouter, route } from "./support"

afterEach(cleanup)

/** Екран запису зі справжнім сторожем: ризик ставить тест. */
interface Screen {
  question: ExitQuestion
  /** The risk changes and the screen renders it. */
  risk(next: ExitRisk): void
}

/**
 * Екрани стоять у названому порядку: останній — зверху, і питають його першим.
 */
function stack(names: string[]) {
  const mounted: Record<string, Screen> = {}
  const effects: Record<string, (() => void) | undefined> = {}
  const Record = ({ name }: { name: string }) => {
    const risk = useRef<ExitRisk>("nothing")
    const [, draw] = useReducer((n: number) => n + 1, 0)
    mounted[name] = {
      question: useExitQuestion({ atRisk: () => risk.current }),
      risk: (next) => {
        risk.current = next
        draw()
      },
    }
    // Ефекти екрана йдуть після ефекту сторожа, що повторює вихід.
    useEffect(() => effects[name]?.())
    return null
  }
  let shown = names
  const redraw = { now: () => {} }
  const Page = () => {
    const [, draw] = useReducer((n: number) => n + 1, 0)
    redraw.now = draw
    return createElement(
      "div",
      null,
      shown.map((name) => createElement(Record, { key: name, name }))
    )
  }
  return {
    Page,
    effects,
    risk: (name: string, next: ExitRisk) =>
      act(() => mounted[name]!.risk(next)),
    press: (name: string, answer: "stay" | "leave") =>
      act(() => mounted[name]!.question[answer]()),
    asking: () =>
      Object.keys(mounted).filter((name) => mounted[name]!.question.asking),
    show: (...next: string[]) =>
      act(() => {
        shown = next
        redraw.now()
      }),
  }
}

/** Монтує екрани на одній сторінці справжнього роутера. */
async function screens(...names: string[]) {
  const { app, holder } = harness()
  const { Page, ...held } = stack(names)
  const { router, navigation, element } = memoryRouter({
    app,
    data: holder,
    initial: "/",
    routes: (root: AnyRoute) => [route(root, "/", { component: Page })],
  })
  await router.load()
  render(element)
  const proceed = vi.fn()
  return {
    ...held,
    proceed,
    leave: (then: () => void = proceed) => act(() => navigation.leave(then)),
  }
}

describe("NavigationAdapter.leave", () => {
  it("nothing to lose, or no guard at all: goes at once", async () => {
    const clean = await screens("a", "b")
    clean.leave()
    expect(clean.proceed).toHaveBeenCalledTimes(1)
    const none = await screens()
    none.leave()
    expect(none.proceed).toHaveBeenCalledTimes(1)
  })

  it("an edit: the question is asked and nothing goes; «Stay» forgets, «Leave» goes once", async () => {
    const o = await screens("a")
    o.risk("a", "unsaved")
    o.leave()
    expect(o.asking()).toEqual(["a"])
    expect(o.proceed).not.toHaveBeenCalled()
    o.press("a", "stay")
    // Забутий вихід не вертається й тоді, коли втрачати вже нічого.
    o.risk("a", "nothing")
    expect(o.proceed).not.toHaveBeenCalled()

    o.risk("a", "unsaved")
    o.leave()
    o.press("a", "leave")
    expect(o.proceed).toHaveBeenCalledTimes(1)
  })

  it("the upper one saves, the lower one has an edit: after the save the lower one asks", async () => {
    const o = await screens("b", "a")
    o.risk("a", "saving")
    o.risk("b", "unsaved")
    o.leave()
    // Верхній чекає збереження мовчки, до нижнього черга не дійшла.
    expect(o.asking()).toEqual([])
    o.risk("a", "nothing")
    expect(o.asking()).toEqual(["b"])
    expect(o.proceed).not.toHaveBeenCalled()
    o.press("b", "leave")
    expect(o.proceed).toHaveBeenCalledTimes(1)
  })

  it("the upper one is clean, the lower one saves, meanwhile the upper one gets an edit: the upper one asks", async () => {
    const o = await screens("b", "a")
    o.risk("b", "saving")
    o.leave()
    expect(o.proceed).not.toHaveBeenCalled()
    o.risk("a", "unsaved")
    o.risk("b", "nothing")
    expect(o.asking()).toEqual(["a"])
    expect(o.proceed).not.toHaveBeenCalled()
    o.press("a", "leave")
    expect(o.proceed).toHaveBeenCalledTimes(1)
  })

  it("both save; the upper one is saved and edited again before the lower one: the upper one asks", async () => {
    const o = await screens("b", "a")
    o.risk("a", "saving")
    o.risk("b", "saving")
    o.leave()
    o.risk("a", "nothing")
    o.risk("a", "unsaved")
    o.risk("b", "nothing")
    expect(o.asking()).toEqual(["a"])
    expect(o.proceed).not.toHaveBeenCalled()
    o.press("a", "leave")
    expect(o.proceed).toHaveBeenCalledTimes(1)
  })

  it("a guard that released the exit is not asked again: two edits need two answers, not a circle", async () => {
    const o = await screens("b", "a")
    o.risk("a", "unsaved")
    o.risk("b", "unsaved")
    o.leave()
    expect(o.asking()).toEqual(["a"])
    o.press("a", "leave")
    expect(o.asking()).toEqual(["b"])
    expect(o.proceed).not.toHaveBeenCalled()
    o.press("b", "leave")
    expect(o.asking()).toEqual([])
    expect(o.proceed).toHaveBeenCalledTimes(1)
  })

  it("a second press replaces the first one: only it goes, once", async () => {
    const o = await screens("b", "a")
    const second = vi.fn()
    // Перший вихід тримає нижній екран, другий вихід — верхній.
    o.risk("b", "saving")
    o.leave()
    o.risk("a", "saving")
    o.leave(second)
    o.risk("b", "nothing")
    o.risk("a", "nothing")
    expect(o.proceed).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })

  it("a guard of your own is asked only while its screen is there", async () => {
    // Без `useExitQuestion`: той сам відпускає вихід після розмонтування.
    const guard: ExitGuard = { inApp: () => "stay", unload: () => true }
    const Own = () => {
      useNavigation().useExitGuard(guard)
      return null
    }
    const { app, holder } = harness()
    const { router, navigation, element } = memoryRouter({
      app,
      data: holder,
      initial: "/",
      routes: (root) => [route(root, "/", { component: Own })],
    })
    await router.load()
    const { unmount } = render(element)
    const proceed = vi.fn()
    navigation.leave(proceed)
    expect(proceed).not.toHaveBeenCalled()
    unmount()
    navigation.leave(proceed)
    expect(proceed).toHaveBeenCalledTimes(1)
  })

  it("a guard of your own that lets the tab close without a question still releases the exit by its answer", async () => {
    let answer = () => {}
    const guard: ExitGuard = {
      inApp: (proceed) => {
        answer = proceed
        return "stay"
      },
      unload: () => false,
    }
    const { app, holder } = harness()
    const { router, navigation, element } = memoryRouter({
      app,
      data: holder,
      initial: "/",
      routes: (root) => [
        route(root, "/", {
          component: () => {
            useNavigation().useExitGuard(guard)
            return null
          },
        }),
      ],
    })
    await router.load()
    render(element)
    const proceed = vi.fn()
    navigation.leave(proceed)
    expect(proceed).not.toHaveBeenCalled()
    answer()
    expect(proceed).toHaveBeenCalledTimes(1)
  })

  it("a screen that is gone is not asked; one opened later is", async () => {
    const o = await screens("a")
    o.risk("a", "unsaved")
    o.show("b")
    o.leave()
    expect(o.proceed).toHaveBeenCalledTimes(1)
    o.risk("b", "unsaved")
    o.leave()
    expect(o.asking()).toContain("b")
    expect(o.proceed).toHaveBeenCalledTimes(1)
  })
})

describe("one queue for every exit", () => {
  const histories: RouterHistory[] = []
  afterEach(async () => {
    cleanup()
    await drain()
    for (const history of histories.splice(0)) history.destroy()
    vi.restoreAllMocks()
  })
  /** Дає дійти переходам історії jsdom: кожен — таймер, відкіт — ще один. */
  const drain = () =>
    act(async () => {
      for (let n = 0; n < 12; n++)
        await new Promise<void>((done) => setTimeout(done, 0))
    })

  /** Історія /back (0), сторінка з екранами (1), /forward (2); відкрито сторінку. */
  async function page(...names: string[]) {
    vi.spyOn(window, "scrollTo").mockReturnValue()
    const { app, holder } = harness()
    const { Page, ...held } = stack(names)
    const history = browserHistory("/back")
    histories.push(history)
    const { router, navigation, element } = memoryRouter({
      app,
      data: holder,
      initial: "",
      history,
      routes: (root) => [
        route(root, "/here", { component: Page }),
        ...["/back", "/forward", "/link", "/other", "/login"].map((path) =>
          route(root, path, { component: () => null })
        ),
      ],
    })
    render(element)
    await drain()
    const left = vi.fn()
    const go = async (to: string, options: object = {}) => {
      act(() => void router.navigate({ to, ...options }))
      await drain()
    }
    const o = {
      ...held,
      navigation,
      go,
      left,
      link: () => go("/link"),
      back: async () => {
        act(() => window.history.back())
        await drain()
      },
      forward: async () => {
        act(() => window.history.forward())
        await drain()
      },
      leave: async () => {
        act(() => navigation.leave(left))
        await drain()
      },
      answer: async (name: string, answer: "stay" | "leave") => {
        held.press(name, answer)
        await drain()
      },
      saved: async (name: string) => {
        held.risk(name, "nothing")
        await drain()
      },
      /** Адреса вкладки, місце роутера й скільки разів пішов вихід без адреси. */
      place: () => [
        window.location.pathname,
        router.state.location.pathname,
        left.mock.calls.length,
      ],
      closeTab: () => {
        const event = new Event("beforeunload", { cancelable: true })
        window.dispatchEvent(event)
        return event.defaultPrevented
      },
    }
    await o.go("/here")
    await o.go("/forward")
    await o.back()
    expect(o.place()).toEqual(HERE)
    return o
  }
  const HERE = ["/here", "/here", 0]
  const EXITS = [
    ["link", "link", ["/link", "/link", 0]],
    ["«Back»", "back", ["/back", "/back", 0]],
    ["«Forward»", "forward", ["/forward", "/forward", 0]],
    ["leave", "leave", ["/here", "/here", 1]],
  ] as const

  describe.each(EXITS)("%s", (_, exit, gone) => {
    it("asks from the last mounted down, each one once, and goes once", async () => {
      const o = await page("document", "middle", "window")
      for (const name of ["document", "middle", "window"])
        o.risk(name, "unsaved")
      const pushed = vi.spyOn(window.history, "pushState")
      const moved = vi.spyOn(window.history, "go")
      await o[exit]()
      for (const name of ["window", "middle", "document"]) {
        expect(o.asking()).toEqual([name])
        expect(o.place()).toEqual(HERE)
        // Відкіт зупиненого «Назад» робить сама історія.
        pushed.mockClear()
        moved.mockClear()
        await o.answer(name, "leave")
      }
      expect(o.place()).toEqual(gone)
      expect(pushed.mock.calls.length + moved.mock.calls.length).toBe(
        exit === "leave" ? 0 : 1
      )
    })

    it("«Stay» at the second question: everything stays, and the next exit asks both again", async () => {
      const o = await page("document", "window")
      o.risk("document", "unsaved")
      o.risk("window", "unsaved")
      for (let times = 0; times < 2; times++) {
        await o[exit]()
        expect(o.asking()).toEqual(["window"])
        await o.answer("window", "leave")
        expect(o.asking()).toEqual(["document"])
        await o.answer("document", "stay")
        expect(o.asking()).toEqual([])
        expect(o.place()).toEqual(HERE)
      }
    })

    it("nothing to lose: goes without a question", async () => {
      const o = await page("document", "window")
      await o[exit]()
      expect(o.asking()).toEqual([])
      expect(o.place()).toEqual(gone)
    })

    it("the asking window is closed by its owner: the exit is forgotten", async () => {
      const o = await page("document", "window")
      o.risk("document", "unsaved")
      o.risk("window", "unsaved")
      await o[exit]()
      expect(o.asking()).toEqual(["window"])
      o.show("document")
      await drain()
      expect(o.place()).toEqual(HERE)
      await o[exit]()
      expect(o.asking()).toContain("document")
      await o.answer("document", "leave")
      expect(o.place()).toEqual(gone)
    })

    it.each(EXITS)(
      "a newer exit (%s) takes its place: only that one goes",
      async (_, newer, target) => {
        const o = await page("document", "window")
        o.risk("document", "saving")
        await o[exit]()
        o.risk("window", "unsaved")
        await o[newer]()
        expect(o.asking()).toEqual(["window"])
        // Попередній вихід відпускають, доки новий ще питає.
        await o.saved("document")
        expect(o.place()).toEqual(HERE)
        expect(o.asking()).toEqual(["window"])
        await o.answer("window", "leave")
        expect(o.place()).toEqual(target)
      }
    )
  })

  it.each([EXITS[0], EXITS[3]])(
    "%s waits for a save, then asks the others and the saved one if it was edited",
    async (_, exit, gone) => {
      const o = await page("document", "window")
      o.risk("window", "saving")
      o.risk("document", "saving")
      await o[exit]()
      await o.saved("window")
      expect(o.place()).toEqual(HERE)
      o.risk("window", "unsaved")
      await o.saved("document")
      expect(o.asking()).toEqual(["window"])
      expect(o.place()).toEqual(HERE)
      await o.answer("window", "leave")
      expect(o.place()).toEqual(gone)
    }
  )

  it.each([EXITS[1], EXITS[2]])(
    "%s at a save of the second one is not repeated by itself; the next one asks",
    async (_, exit) => {
      const o = await page("document", "window")
      o.risk("window", "unsaved")
      o.risk("document", "saving")
      await o[exit]()
      await o.answer("window", "leave")
      await o.saved("document")
      expect(o.place()).toEqual(HERE)
      o.risk("document", "unsaved")
      await o[exit]()
      expect(o.asking()).toEqual(["window"])
    }
  )

  it("a save that ends before the browser rolled «Back» back: the next «Back» still asks", async () => {
    const o = await page("document", "window")
    o.risk("window", "saving")
    const pops: string[] = []
    const onPop = () => {
      pops.push(window.location.pathname)
      if (pops.length === 1) o.risk("window", "nothing")
    }
    window.addEventListener("popstate", onPop)
    await o.back()
    window.removeEventListener("popstate", onPop)
    expect(pops).toEqual(["/back", "/here"])
    o.risk("document", "unsaved")
    await o.back()
    expect(o.asking()).toEqual(["document"])
    expect(o.place()).toEqual(HERE)
  })

  it("a link released by a save meets an edit made in the same tick", async () => {
    const o = await page("document", "window")
    o.risk("window", "saving")
    await o.link()
    // Вікно створення віддає ключ у поле документа, щойно запис збережено.
    let given = 0
    o.effects.window = () => {
      if (given++ === 0) o.risk("document", "unsaved")
    }
    await o.saved("window")
    expect(given).toBeGreaterThan(0)
    expect(o.asking()).toEqual(["document"])
    expect(o.place()).toEqual(HERE)
  })

  it.each(EXITS.slice(0, 3))(
    "%s: the application went to the sign-in page past the guards, and the old answer moves nothing",
    async (_, exit) => {
      // Сторож рамки: він стоїть і на сторінці входу.
      const o = await frame()
      await o[exit]()
      expect(o.answers).toHaveLength(1)
      await o.go("/login", { replace: true, ignoreBlocker: true })
      o.answers[0]!()
      await drain()
      expect(o.place()).toEqual(["/login", "/login", 0])
    }
  )

  it("a replaced address of the same page does not cancel the waiting link", async () => {
    const o = await frame()
    await o.link()
    await o.go("/here?q=1", { replace: true, ignoreBlocker: true })
    o.answers[0]!()
    await drain()
    expect(o.place()).toEqual(["/link", "/link", 0])
  })

  it("a guard of your own that is gone releases nothing", async () => {
    const o = await frame()
    await o.leave()
    o.unmount()
    o.answers[0]!()
    expect(o.left).not.toHaveBeenCalled()
  })

  it("every guard learns what moves away", async () => {
    const o = await frame()
    for (const exit of ["link", "back", "forward", "leave"] as const)
      await o[exit]()
    expect(o.by).toEqual(["link", "history", "history", "link"])
  })

  /** Сторож, написаний без `useExitQuestion`: забувати вихід він не вміє. */
  async function frame() {
    const answers: (() => void)[] = []
    const by: string[] = []
    const guard: ExitGuard = {
      inApp(proceed, how) {
        answers.push(proceed)
        by.push(how)
        return "stay"
      },
      unload: () => false,
    }
    const o = await page()
    const Own = () => {
      useNavigation().useExitGuard(guard)
      return null
    }
    const { navigation } = o
    const { unmount } = render(
      createElement(
        NavigationProvider,
        { adapter: navigation },
        createElement(Own)
      )
    )
    return { ...o, answers, by, unmount }
  }

  it("the tab asks when any of the screens objects", async () => {
    const o = await page("document", "window")
    expect(o.closeTab()).toBe(false)
    o.risk("document", "unsaved")
    expect(o.closeTab()).toBe(true)
    o.risk("document", "nothing")
    o.risk("window", "unsaved")
    expect(o.closeTab()).toBe(true)
  })

  it("one of the two screens is gone: the other one is still asked", async () => {
    const o = await page("document", "window")
    o.show("document")
    o.risk("document", "unsaved")
    await o.back()
    expect(o.asking()).toContain("document")
    expect(o.place()).toEqual(HERE)
  })
})
