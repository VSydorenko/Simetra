// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react"
import type { AnyRoute, ErrorComponentProps } from "@tanstack/react-router"
import { createElement, Fragment } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useNavigation } from "simetra/ui"
import { failedWrite } from "../../data/__tests__/support"
import {
  S,
  key,
  postedTask,
  settle,
  taskValues,
} from "../../data/store/__tests__/core-support"
import {
  grant,
  readRow,
  snapshotOf,
} from "../../data/store/__tests__/rights-support"
import { answer as pressAnswer } from "../../ui/__tests__/dialog.support"
import type { AppFrameProps } from "../frame/app-frame"
import type { SignOutResult } from "../frame/menu"
import {
  OBJECTS_WITH_RIGHTS,
  TASK,
  besidePanel,
  framed,
  panelTitle,
} from "./frame.support"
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
async function moving(
  props?: Partial<AppFrameProps>,
  options: Pick<
    Parameters<typeof framed>[0] & {},
    "objects" | "before" | "initial"
  > = {}
) {
  let release = () => {}
  let fail: (reason: unknown) => void = () => {}
  const slow = new Promise<void>((resolve, reject) => {
    release = resolve
    fail = reject
  })
  slow.catch(() => {})
  const o = await framed({
    initial: CARD,
    ...options,
    ...(props && { props }),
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

  // Перелік — портал `body`, поза карткою: `inert` його не дістає.
  it("a choice from a list that was already open does not reach the draft", async () => {
    const o = await moving()
    const trigger = o.one("[data-region=card] button[role=combobox]")!
    const shown = trigger.textContent
    await o.step(() => fireEvent.click(trigger))
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((one) => one.textContent !== shown)
    expect(option).toBeDefined()
    await o.start()
    await o.step(() => {
      option!.focus()
      fireEvent.keyDown(option!, { key: "Enter" })
      fireEvent.click(option!)
    })
    expect(o.one("[data-region=card]")!.dataset.draft).toBe("idle")
    expect(trigger.textContent).toBe(shown)
    await o.back()
    expect(trigger.textContent).toBe(shown)
  })

  // Меню «…» — теж портал, і його дія йде повз чернетку полів.
  it("an action of the card menu that was already open does not run", async () => {
    const markable = {
      ...OBJECTS_WITH_RIGHTS[0]!,
      attributes: postedTask.attributes.filter(({ name }) => name !== "posted"),
      operationFacts: { markDeletion: { right: "markDeletion" as const } },
    }
    const o = await moving(undefined, {
      objects: [markable, OBJECTS_WITH_RIGHTS[1]!],
      before({ fake }) {
        fake.insert(TASK, { ...taskValues(4), deletionMark: false })
        grant(
          fake,
          snapshotOf(
            ["read", "markDeletion"].map((action) => readRow(S, { action }))
          )
        )
      },
      initial: `/tasks/${key(4)}`,
    })
    const press = async () => {
      await o.step(() => {
        const more = o.one('[data-action="more"]')!
        more.focus()
        more.click()
      })
      return document.querySelector<HTMLElement>('[role="menuitem"]')!
    }
    const runs = () =>
      o.wire.calls.filter(({ request }) => request.type === "run").length
    const item = await press()
    expect(item.textContent).toBe("Mark for deletion")
    await o.start()
    await o.step(() => item.click())
    await waitFor(() =>
      expect(document.querySelector('[role="menu"]')).toBeNull()
    )
    await o.step(() => {})
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    expect(runs()).toBe(0)
    // Той самий натиск на живій картці запис шле.
    await o.back()
    const again = await press()
    await o.step(() => again.click())
    await waitFor(() => expect(runs()).toBe(1))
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
    const item = o.one('[data-region=frame-menu] a[href="/companies"]')!
    // `fireEvent` натискає й під `inert`, людина — ні.
    expect(blocked(item)).toBe(false)
    await o.step(() => fireEvent.click(item))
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
        route(root, "/x/$shop", {
          validateSearch: (search: object) => search,
          loaderDeps: ({ search }: { search: object }) => ({ ...search }),
          loader: { handler: load, staleReloadMode: "blocking" },
          shouldReload: true,
        }),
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

  // Адресу роутер тримає розкодованою, а шлях показаного — ні.
  it.each(["/x/їжак", "/x/b c", "/x/50%25"])(
    "the search of %s changes: the same page, not being left",
    async (path) => {
      const o = await probe(encodeURI(decodeURI(path)))
      await o.router.load()
      render(o.element)
      await act(async () => void (await settle()))
      o.hold()
      await act(async () => {
        void o.router.navigate({ to: ".", search: { q: "x" } } as never)
        await settle()
      })
      expect(o.router.state.status).toBe("pending")
      await act(async () => {
        o.release()
        await settle()
      })
      expect(o.seen).not.toContain(true)
    }
  )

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

describe("the menu during the move", () => {
  const current = (o: Awaited<ReturnType<typeof framed>>) =>
    o
      .all(".simetra-frame-menu__sections a[aria-current]")
      .map((one) => [one.textContent, one.getAttribute("aria-current")])

  it("shows the new place at once and changes it once", async () => {
    const o = await framed({ initial: CARD })
    const changes: (string | null)[] = []
    const observer = new MutationObserver((records) => {
      for (const { target } of records) changes.push(target.textContent)
    })
    observer.observe(o.one("[data-region=frame-menu]")!, {
      subtree: true,
      attributeFilter: ["aria-current"],
    })
    await o.go("/companies")
    observer.disconnect()
    // Старий пункт гасне разом зі своєю сторінкою у «Відкритих», новий
    // загоряється — і більше нічого.
    expect(changes.sort()).toEqual(["Companies", "Tasks", "t1"])
  })

  it("a slow move: the place is the new one, the frame that of the shown page; «Back» returns the place", async () => {
    let release = () => {}
    const slow = new Promise<void>((go) => (release = go))
    const o = await framed({
      initial: CARD,
      more: (root) => [
        route(root, "/slow-login", {
          loader: () => slow,
          staticData: { simetraFrame: false },
          component: () => null,
        }),
        route(root, "/slow-companies", {
          loader: () => slow,
          staticData: {
            simetraList: "x",
            simetraObject: "Catalog.Organization",
          },
          component: () => null,
        }),
      ],
    })
    const step = (run: () => unknown) =>
      act(async () => {
        run()
        await settle()
      })
    const shown = () => current(o)
    const bar = () => o.one(".simetra-frame-bar__place")!.textContent
    expect(shown()).toEqual([["Tasks", "true"]])
    await step(() => void o.router.navigate({ to: "/slow-companies" }))
    expect(o.router.state.status).toBe("pending")
    expect(o.one("[data-region=card]")).not.toBeNull()
    expect(shown()).toEqual([["Companies", "page"]])
    expect(bar()).toBe("Work title/Companies")
    await step(() => o.router.history.back())
    expect(shown()).toEqual([["Tasks", "true"]])
    expect(bar()).toBe("Tasks/t1")

    await step(() => void o.router.navigate({ to: "/slow-login" }))
    expect(o.router.state.status).toBe("pending")
    expect(o.one("[data-region=card]")).not.toBeNull()
    expect(shown()).toEqual([])
    expect(o.one("[data-region=frame-menu]")).not.toBeNull()
    await step(release)
    expect(o.one("[data-region=frame-menu]")).toBeNull()
  })
})

describe("sign-out", () => {
  it.each<[string, (done: (r: SignOutResult) => void, no: () => void) => void]>(
    [
      ["a refusal", (done) => done({ ok: false, code: "command.forbidden" })],
      ["a broken request", (_, no) => no()],
    ]
  )(
    "the page takes no input while the server answers; %s returns it with the edit",
    async (_, finish) => {
      let done: (result: SignOutResult) => void = () => {}
      let no = () => {}
      const o = await moving({
        onSignOut: () =>
          new Promise((resolve, reject) => {
            done = resolve
            no = () => reject(new Error("network"))
          }),
      })
      await o.step(() =>
        fireEvent.change(o.field(), { target: { value: "mine" } })
      )
      const button = () => o.one("[data-action=user-menu]")
      await o.step(() => fireEvent.click(button()!))
      await o.step(() =>
        fireEvent.click(document.querySelector("[data-do=sign-out]")!)
      )
      // Доки людина не відповіла на питання, нікуди ще не йдемо.
      expect(blocked(o.field())).toBe(false)
      await o.step(() => pressAnswer("Leave"))
      expect(blocked(o.field())).toBe(true)
      expect(blocked(o.one("main [aria-live]"))).toBe(false)
      expect(blocked(button())).toBe(false)
      await o.step(() => finish(done, no))
      expect(o.all("[inert]")).toEqual([])
      expect(o.field().value).toBe("mine")
      expect(o.one(".simetra-frame-menu__refusal")!.textContent).not.toBe("")
    }
  )

  it("a record panel takes no input either, and a refusal returns it with the edit", async () => {
    let done: (result: SignOutResult) => void = () => {}
    const o = await framed({
      initial: "/beside",
      more: (root) => [besidePanel(root)],
      props: { onSignOut: () => new Promise((resolve) => (done = resolve)) },
    })
    const step = (run: () => unknown) =>
      act(async () => {
        run()
        await settle()
      })
    await step(() =>
      fireEvent.change(panelTitle(), { target: { value: "mine" } })
    )
    await step(() => fireEvent.click(o.one("[data-action=user-menu]")!))
    await step(() =>
      fireEvent.click(document.querySelector("[data-do=sign-out]")!)
    )
    await step(() => pressAnswer("Leave"))
    expect(blocked(panelTitle())).toBe(true)
    await step(() => done({ ok: false, code: "command.forbidden" }))
    expect(blocked(panelTitle())).toBe(false)
    expect(panelTitle().value).toBe("mine")
  })
})
