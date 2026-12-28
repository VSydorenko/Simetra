// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from "@testing-library/react"
import {
  createElement,
  startTransition,
  Suspense,
  use,
  type ReactNode,
} from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ExitRisk } from "simetra/ui/model"
import { useExitQuestion } from "../exit-question"
import {
  NavigationProvider,
  type ExitBy,
  type ExitGuard,
  type NavigationAdapter,
} from "../navigation"
import { useUnsaved } from "../unsaved"

// Форма без чернетки T4: ризик вона знає сама. Повтор із журналом і діалог
// картки перевіряє `card-host.test.ts`, справжню історію — `routes.test.ts`.

afterEach(cleanup)

function moved(guard: ExitGuard, proceed: () => void, by: ExitBy) {
  let answer: "leave" | "stay" | undefined
  act(() => void (answer = guard.inApp(proceed, by)))
  return answer
}

function opened(first: ExitRisk, closed?: () => boolean) {
  const risk = { current: first }
  const guards = new Set<ExitGuard>()
  const adapter: NavigationAdapter = {
    openCard: () => {},
    list: () => undefined,
    newCard: () => undefined,
    openReport: () => undefined,
    useExitGuard: (guard) => void guards.add(guard),
    leave: (proceed: () => void) => proceed(),
    useLeaving: () => false,
  }
  const { result, rerender, unmount } = renderHook(
    // Функція входу нова щокадру: стабільності хук не вимагає.
    () => useExitQuestion({ atRisk: () => risk.current, closed }),
    {
      wrapper: (props: { children: ReactNode }) =>
        createElement(NavigationProvider, { adapter }, props.children),
    }
  )
  const guard = [...guards][0]!
  return {
    risk,
    question: result,
    guards,
    guard,
    unmount,
    rerender,
    /** The form changes its risk and draws a frame. */
    become(next: ExitRisk) {
      risk.current = next
      rerender()
    },
    move: (proceed: () => void, by: ExitBy = "link") =>
      moved(guard, proceed, by),
    exit: (proceed: () => void) => act(() => result.current.exit(proceed)),
  }
}

describe("useExitQuestion — перехід", () => {
  it.each(["link", "history"] as const)(
    "unsaved зупиняє %s і питає; leave повторює його один раз",
    (by) => {
      const o = opened("unsaved")
      const proceed = vi.fn()
      expect(o.move(proceed, by)).toBe("stay")
      expect(o.question.current.asking).toBe(true)
      expect(proceed).not.toHaveBeenCalled()
      act(() => {
        o.question.current.leave()
        o.question.current.leave()
      })
      expect(proceed).toHaveBeenCalledTimes(1)
      expect(o.question.current.asking).toBe(false)
    }
  )

  it("stay забуває перехід: ні leave, ні зникнення ризику його не повторює", () => {
    const o = opened("unsaved")
    const proceed = vi.fn()
    o.move(proceed)
    act(() => o.question.current.stay())
    expect(o.question.current.asking).toBe(false)
    act(() => o.question.current.leave())
    o.become("nothing")
    expect(proceed).not.toHaveBeenCalled()
  })

  it.each([
    ["link", 1],
    ["history", 0],
  ] as const)(
    "saving чекає без питання; після nothing %s повторено разів: %i",
    (by, times) => {
      const o = opened("saving")
      const proceed = vi.fn()
      expect(o.move(proceed, by)).toBe("stay")
      expect(o.question.current.asking).toBe(false)
      o.rerender()
      expect(proceed).not.toHaveBeenCalled()
      o.become("nothing")
      o.become("nothing")
      expect(proceed).toHaveBeenCalledTimes(times)
      act(() => o.question.current.leave())
      expect(proceed).toHaveBeenCalledTimes(times)
    }
  )

  it("saving, що став unsaved, питає про вже зупинений перехід", () => {
    const o = opened("saving")
    o.move(vi.fn())
    o.become("unsaved")
    expect(o.question.current.asking).toBe(true)
  })

  it("nothing пропускає перехід і вкладку; решта питає вкладку", () => {
    const o = opened("nothing")
    const proceed = vi.fn()
    expect(o.move(proceed)).toBe("leave")
    // Дозволений перехід виконує навігація, а не хук.
    expect(proceed).not.toHaveBeenCalled()
    expect(o.guard.unload()).toBe(false)
    o.become("saving")
    expect(o.guard.unload()).toBe(true)
  })

  it("нова atRisk щокадру не міняє сторожа, і він судить за останньою", () => {
    const guards = new Set<ExitGuard>()
    const adapter: NavigationAdapter = {
      openCard: () => {},
      list: () => undefined,
      newCard: () => undefined,
      openReport: () => undefined,
      useExitGuard: (guard) => void guards.add(guard),
      leave: (proceed: () => void) => proceed(),
      useLeaving: () => false,
    }
    // Ризик замкнено в кадрі: перша функція завжди каже `nothing`.
    const { rerender } = renderHook(
      ({ risk }: { risk: ExitRisk }) => useExitQuestion({ atRisk: () => risk }),
      {
        initialProps: { risk: "nothing" },
        wrapper: (props: { children: ReactNode }) =>
          createElement(NavigationProvider, { adapter }, props.children),
      }
    )
    rerender({ risk: "unsaved" })
    expect(guards.size).toBe(1)
    expect(moved([...guards][0]!, () => {}, "link")).toBe("stay")
  })

  it("незакомічений кадр не судить виходу показаного", async () => {
    let guard: ExitGuard | undefined
    const adapter: NavigationAdapter = {
      openCard: () => {},
      list: () => undefined,
      newCard: () => undefined,
      openReport: () => undefined,
      useExitGuard: (next) => void (guard = next),
      leave: (proceed: () => void) => proceed(),
      useLeaving: () => false,
    }
    const rendered: ExitRisk[] = []
    const never = new Promise<never>(() => {})
    function Form({ risk }: { risk: ExitRisk }) {
      useExitQuestion({ atRisk: () => risk })
      rendered.push(risk)
      return null
    }
    function Sibling({ risk }: { risk: ExitRisk }) {
      if (risk === "nothing") use(never)
      return null
    }
    const tree = (risk: ExitRisk) =>
      createElement(
        NavigationProvider,
        { adapter },
        createElement(
          Suspense,
          { fallback: null },
          createElement(Form, { risk }),
          createElement(Sibling, { risk })
        )
      )
    const view = render(tree("unsaved"))
    await act(async () =>
      startTransition(() => void view.rerender(tree("nothing")))
    )
    // Кадр без ризику справді рендерився, але не закомічений.
    expect(rendered.at(-1)).toBe("nothing")
    expect(moved(guard!, () => {}, "link")).toBe("stay")
  })

  it("дозволений перехід забуває зупинений раніше", () => {
    const o = opened("saving")
    const [first, second] = [vi.fn(), vi.fn()]
    o.move(first)
    // Ризик зник, а кадру ще не було.
    o.risk.current = "nothing"
    expect(o.move(second)).toBe("leave")
    o.rerender()
    expect(first).not.toHaveBeenCalled()
  })

  it("закритий вигляд забуває перехід; closed читають у мить повтору", () => {
    let closed = false
    const o = opened("unsaved", () => closed)
    const proceed = vi.fn()
    o.move(proceed)
    closed = true
    o.become("nothing")
    closed = false
    o.rerender()
    expect(proceed).not.toHaveBeenCalled()
  })
})

describe("useExitQuestion — exit без зміни адреси", () => {
  it("nothing: proceed одразу й один раз", () => {
    const o = opened("nothing")
    const proceed = vi.fn()
    o.exit(proceed)
    o.rerender()
    expect(proceed).toHaveBeenCalledTimes(1)
  })

  it("unsaved: питання; leave кличе proceed один раз", () => {
    const o = opened("unsaved")
    const proceed = vi.fn()
    o.exit(proceed)
    expect(o.question.current.asking).toBe(true)
    expect(proceed).not.toHaveBeenCalled()
    act(() => o.question.current.leave())
    o.become("nothing")
    expect(proceed).toHaveBeenCalledTimes(1)
  })

  it("saving: чекає без питання й кличе proceed сам один раз", () => {
    const o = opened("saving")
    const proceed = vi.fn()
    o.exit(proceed)
    expect(o.question.current.asking).toBe(false)
    expect(proceed).not.toHaveBeenCalled()
    o.become("nothing")
    o.rerender()
    expect(proceed).toHaveBeenCalledTimes(1)
  })

  it("stay забуває proceed", () => {
    const o = opened("unsaved")
    const proceed = vi.fn()
    o.exit(proceed)
    act(() => o.question.current.stay())
    o.become("nothing")
    expect(proceed).not.toHaveBeenCalled()
  })

  it("посилання після зупиненого exit замінює його, і навпаки", () => {
    const o = opened("unsaved")
    const [close, link, again] = [vi.fn(), vi.fn(), vi.fn()]
    o.exit(close)
    o.move(link)
    o.exit(again)
    act(() => o.question.current.leave())
    expect([close, link, again].map((f) => f.mock.calls.length)).toEqual([
      0, 0, 1,
    ])
    o.exit(close)
    o.move(link)
    act(() => o.question.current.leave())
    expect(close).not.toHaveBeenCalled()
    expect(link).toHaveBeenCalledTimes(1)
  })

  it("розмонтування забуває зупинений вихід", () => {
    const o = opened("unsaved")
    const proceed = vi.fn()
    o.exit(proceed)
    const { leave } = o.question.current
    o.unmount()
    leave()
    expect(proceed).not.toHaveBeenCalled()
  })
})

describe("useUnsaved — позначка рамки", () => {
  it("лише unsaved, і з вікна з власним NavigationProvider; зник екран — зникла й вона", () => {
    const adapter: NavigationAdapter = {
      openCard: () => {},
      list: () => undefined,
      newCard: () => undefined,
      openReport: () => undefined,
      useExitGuard: () => {},
      leave: (proceed: () => void) => proceed(),
      useLeaving: () => false,
    }
    let shown: boolean | undefined
    const Mark = () => {
      shown = useUnsaved()
      return null
    }
    const Screen = ({ risk }: { risk: ExitRisk }) => {
      useExitQuestion({ atRisk: () => risk })
      return null
    }
    const tree = (...risks: ExitRisk[]) =>
      createElement(
        NavigationProvider,
        { adapter },
        createElement(Mark),
        risks.map((risk, key) =>
          createElement(
            NavigationProvider,
            { key, adapter },
            createElement(Screen, { risk })
          )
        )
      )
    const { rerender } = render(tree("nothing"))
    const seen = (...risks: ExitRisk[]) => {
      rerender(tree(...risks))
      return shown
    }
    expect(shown).toBe(false)
    expect(seen("saving")).toBe(false)
    expect(seen("unsaved")).toBe(true)
    // Чистий екран поруч чужої позначки не знімає.
    expect(seen("unsaved", "nothing")).toBe(true)
    expect(seen()).toBe(false)
  })
})
