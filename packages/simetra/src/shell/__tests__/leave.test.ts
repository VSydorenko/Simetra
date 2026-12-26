// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import type { AnyRoute } from "@tanstack/react-router"
import { createElement, useReducer, useRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  useExitQuestion,
  useNavigation,
  type ExitGuard,
  type ExitQuestion,
} from "simetra/ui"
import type { ExitRisk } from "simetra/ui/model"
import { harness, memoryRouter, route } from "./support"

afterEach(cleanup)

/** Екран запису зі справжнім сторожем: ризик ставить тест. */
interface Screen {
  question: ExitQuestion
  /** The risk changes and the screen renders it. */
  risk(next: ExitRisk): void
}

/** Монтує екрани у названому порядку на одній сторінці справжнього роутера. */
async function screens(...names: string[]) {
  const { app, holder } = harness()
  const mounted: Record<string, Screen> = {}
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
    proceed,
    leave: (then: () => void = proceed) => act(() => navigation.leave(then)),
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

  it("the first one saves, the second one has an edit: after the save the second one asks", async () => {
    const o = await screens("a", "b")
    o.risk("a", "saving")
    o.risk("b", "unsaved")
    o.leave()
    // Перший чекає збереження мовчки, до другого черга не дійшла.
    expect(o.asking()).toEqual([])
    o.risk("a", "nothing")
    expect(o.asking()).toEqual(["b"])
    expect(o.proceed).not.toHaveBeenCalled()
    o.press("b", "leave")
    expect(o.proceed).toHaveBeenCalledTimes(1)
  })

  it("the first one is clean, the second one saves, meanwhile the first one gets an edit: the first one asks", async () => {
    const o = await screens("a", "b")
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

  it("both save; the first one is saved and edited again before the second one: the first one asks", async () => {
    const o = await screens("a", "b")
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
    const o = await screens("a", "b")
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
    const o = await screens("a", "b")
    const second = vi.fn()
    // Перший вихід тримає другий екран, другий вихід — перший.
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
