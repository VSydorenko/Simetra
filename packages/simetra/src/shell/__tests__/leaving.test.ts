// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import type { AnyRoute, ErrorComponentProps } from "@tanstack/react-router"
import { createElement, Fragment } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useNavigation } from "simetra/ui"
import { failedWrite } from "../../data/__tests__/support"
import { key, settle } from "../../data/store/__tests__/core-support"
import { answer as pressAnswer } from "../../ui/__tests__/dialog.support"
import { TASK, framed } from "./frame.support"
import { harness, memoryRouter, route } from "./support"

/*
 * Перехід, що вантажиться: на екрані ще стара сторінка. Роутер справжній, а
 * сторінку, на яку йдуть, тримає завантажувач, доки тест його не відпустить.
 */

beforeEach(() => void vi.spyOn(window, "scrollTo").mockReturnValue())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const CARD = `/tasks/${key(1)}`

/** Рамка зі сторінками, чиї завантажувачі тримає тест. */
async function moving() {
  let release = () => {}
  let fail: (reason: unknown) => void = () => {}
  const slow = new Promise<void>((resolve, reject) => {
    release = resolve
    fail = reject
  })
  slow.catch(() => {})
  const o = await framed({
    initial: CARD,
    more: (root: AnyRoute) => [
      route(root, "/slow", {
        loader: () => slow,
        component: () => createElement("i", { "data-slow": "" }),
        errorComponent: ({ error }: ErrorComponentProps) =>
          createElement("i", {
            "data-code": (error as unknown as { code: string }).code,
          }),
      }),
    ],
  })
  const step = (run: () => unknown) =>
    act(async () => {
      run()
      await settle()
    })
  return {
    ...o,
    step,
    release: () => step(release),
    fail: (code: string) => step(() => fail({ code })),
    /** Починає перехід і доводить, що сторінка справді ще вантажиться. */
    async start() {
      await step(() => void o.router.navigate({ to: "/slow" }))
      expect(o.router.state.status).toBe("pending")
      expect(o.router.state.location.pathname).toBe("/slow")
    },
    back: () => step(() => o.router.history.back()),
    field: () => o.one("input[data-field=title]") as HTMLInputElement,
  }
}

const blocked = (element: Element | null) => {
  if (element === null) throw new Error("the element is not on the page")
  return element.closest("[inert]") !== null
}

describe("the page that is being left", () => {
  it("the card takes no input until «Back» returns it, with the same value", async () => {
    const o = await moving()
    const card = o.field()
    const { value } = card
    expect(value).not.toBe("")
    expect(blocked(card)).toBe(false)
    await o.start()
    expect(blocked(o.field())).toBe(true)
    await o.back()
    expect(o.router.state.location.pathname).toBe(CARD)
    expect(o.field()).toBe(card)
    expect(card.value).toBe(value)
    expect(o.all("[inert]")).toEqual([])
  })

  it("the open menu of a phone closes during the move: the card still takes no input", async () => {
    const o = await moving()
    await o.step(() => fireEvent.click(o.one("[data-action=menu]")!))
    expect(blocked(o.field())).toBe(true)
    await o.start()
    expect(o.one("[data-region=frame-menu]")!.dataset.state).toBe("closed")
    expect(blocked(o.field())).toBe(true)
    await o.back()
    expect(o.all("[inert]")).toEqual([])
  })

  it("a refusal that comes during the move is heard: it stands outside of what is blocked", async () => {
    const o = await moving()
    const type = (value: string) =>
      o.step(() => fireEvent.change(o.field(), { target: { value } }))
    const button = (name: string) =>
      o.all("button").find((one) => one.textContent === name)!
    await type("sent")
    o.wire.replies.push(
      failedWrite({ code: "command.forbidden", fate: "not_applied" })
    )
    o.wire.hold = true
    await o.step(() => fireEvent.click(button("Save")))
    // Правка, новіша за послану: сторож питає, і людина йде посеред запису.
    await type("newer")
    await o.step(() => void o.router.navigate({ to: "/slow" }))
    await o.step(() => pressAnswer("Leave"))
    expect(o.router.state.status).toBe("pending")
    expect(o.one("[data-save-error]")).toBeNull()
    await o.step(() => o.wire.release())
    expect(o.router.state.status).toBe("pending")
    const refusal = o.one("[data-save-error]")
    expect(refusal?.dataset.saveError).toBe("command.forbidden")
    expect(refusal!.closest("[aria-live]")).not.toBeNull()
    expect(blocked(refusal)).toBe(false)
    expect(blocked(o.field())).toBe(true)
    // І дії, що прийшли разом із відмовою.
    for (const one of o.all("[data-region=card] button"))
      expect(blocked(one), one.textContent ?? "").toBe(true)
  })

  it("a page that failed to load: its error with the code, a live menu, and «Back» to a live card", async () => {
    vi.spyOn(console, "error").mockReturnValue()
    vi.spyOn(console, "warn").mockReturnValue()
    const o = await moving()
    await o.start()
    await o.fail("command.unavailable")
    expect(o.one("main [data-code]")?.dataset.code).toBe("command.unavailable")
    expect(o.one("[data-region=card]")).toBeNull()
    expect(blocked(o.one("[data-region=frame-menu] a"))).toBe(false)
    await o.back()
    expect(blocked(o.field())).toBe(false)
  })

  it("a page that never loads: another item of the menu opens", async () => {
    const o = await moving()
    await o.start()
    await o.step(() =>
      fireEvent.click(o.one('[data-region=frame-menu] a[href="/companies"]')!)
    )
    expect(o.router.state.status).toBe("idle")
    expect(o.router.state.location.pathname).toBe("/companies")
    expect(o.one("[data-region=card]")).toBeNull()
    expect(o.one("main [data-count]")).not.toBeNull()
  })
})

describe("useLeaving", () => {
  /** Читач стоїть поруч зі сторінкою і переживає кожен перехід. */
  async function probe(initial: string) {
    const { app, holder } = harness()
    const seen: boolean[] = []
    const Probe = () => {
      seen.push(useNavigation().useLeaving())
      return null
    }
    let release = () => {}
    let held = false
    const load = () =>
      held ? new Promise<void>((go) => (release = go)) : undefined
    const { router, element } = memoryRouter({
      app,
      data: holder,
      initial,
      routes: (root) => [
        route(root, "/a", {
          validateSearch: (search: object) => search,
          loaderDeps: ({ search }: { search: object }) => ({ ...search }),
          // Інакше ту саму сторінку роутер перечитує вже після переходу.
          loader: { handler: load, staleReloadMode: "blocking" },
          shouldReload: true,
        }),
        route(root, "/b", { loader: load }),
      ],
      frame: (page) =>
        createElement(Fragment, null, createElement(Probe), page),
    })
    return {
      router,
      element,
      seen,
      hold: () => (held = true),
      release: () => release(),
    }
  }

  it.each<[string, object, boolean]>([
    ["the search", { to: "/a", search: { q: "x" } }, false],
    ["the hash", { to: "/a", hash: "x" }, false],
    [
      "the record over the list",
      { to: "/a", state: { simetraRecord: { object: TASK, key: key(1) } } },
      false,
    ],
    ["another path", { to: "/b" }, true],
  ])("a move that changes %s", async (_, to, leaving) => {
    const o = await probe("/a")
    await o.router.load()
    render(o.element)
    await act(async () => void (await settle()))
    expect(o.seen.at(-1)).toBe(false)
    o.hold()
    await act(async () => {
      void o.router.navigate(to as never)
      await settle()
    })
    expect(o.router.state.status).toBe("pending")
    expect(o.seen.at(-1)).toBe(leaving)
    await act(async () => {
      o.release()
      await settle()
    })
    expect(o.router.state.status).toBe("idle")
    expect(o.seen.at(-1)).toBe(false)
    if (!leaving) expect(o.seen).not.toContain(true)
  })

  // Шлях показаного тут коротший за адресу й без жодного переходу.
  it("an address without a route, once shown, is not being left", async () => {
    vi.spyOn(console, "warn").mockReturnValue()
    const o = await probe("/nowhere")
    await o.router.load()
    render(o.element)
    await act(async () => void (await settle()))
    expect(o.router.state.status).toBe("idle")
    expect(o.seen.at(-1)).toBe(false)
  })

  it("the first page is still loading: nothing is being left", async () => {
    const o = await probe("/a")
    o.hold()
    render(o.element)
    await act(async () => void (await settle()))
    expect(o.router.state.status).toBe("pending")
    expect(o.router.state.resolvedLocation).toBeUndefined()
    await act(async () => {
      o.release()
      await settle()
    })
    expect(o.seen.length).toBeGreaterThan(0)
    expect(o.seen).not.toContain(true)
  })
})
