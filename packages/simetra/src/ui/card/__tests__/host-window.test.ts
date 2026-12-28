// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { pressEscape, settleFocus } from "../../__tests__/dialog.support"
import {
  NavigationProvider,
  useNavigation,
  type ExitGuard,
  type NavigationAdapter,
} from "../../navigation"
import { HostWindow } from "../host-window"

afterEach(cleanup)

const guard = (answer: "leave" | "stay") => ({
  inApp: vi.fn<ExitGuard["inApp"]>(() => answer),
  unload: () => false,
})

function Host(props: { guard: ExitGuard }) {
  useNavigation().useExitGuard(props.guard)
  return null
}

function adapterOf(own: Partial<NavigationAdapter>): NavigationAdapter {
  return {
    openCard: vi.fn(),
    list: () => undefined,
    newCard: () => undefined,
    openReport: () => undefined,
    useExitGuard: vi.fn(),
    leave: (proceed) => proceed(),
    useLeaving: () => false,
    ...own,
  }
}

// Поле картки у вікні відкриває своє вікно: воно ставить сторожа крізь той
// самий адаптер і, закрившись, не сміє лишити картку без сторожа.
it("still asks the guard of its own host after a window opened from inside is gone", async () => {
  const own = guard("stay")
  const nested = guard("leave")
  const onClose = vi.fn()
  const useExitGuard = vi.fn()
  const adapter = adapterOf({ useExitGuard })
  const tree = (over: boolean) =>
    createElement(
      NavigationProvider,
      { adapter },
      createElement(
        HostWindow,
        { label: "Card", onClose },
        createElement(Host, { guard: own }),
        over ? createElement(Host, { guard: nested }) : null
      )
    )
  const view = render(tree(false))
  view.rerender(tree(true))
  view.rerender(tree(false))
  await settleFocus()
  pressEscape()
  expect(own.inApp).toHaveBeenCalledOnce()
  expect(onClose).not.toHaveBeenCalled()
  // Застосунок і далі знає обох: перехід за адресою питає їх сам.
  expect(
    new Set(useExitGuard.mock.calls.map(([one]) => one as unknown))
  ).toEqual(new Set([own, nested]))
  // Довід продовження — справа навігації: власникові вікна він не йде.
  ;(own.inApp.mock.calls[0]![0] as (why?: "saved") => void)("saved")
  expect(onClose.mock.calls).toEqual([[]])
})

describe("вікно зі сторожем над цим", () => {
  const own = guard("stay")
  /** `show` — which guards stand above the one of the host. */
  function inWindow() {
    const openCard = vi.fn<NavigationAdapter["openCard"]>()
    const onClose = vi.fn()
    const adapter = adapterOf({})
    const inside: { adapter?: NavigationAdapter } = {}
    function Own() {
      inside.adapter = useNavigation()
      return createElement(Host, { guard: own })
    }
    const tree = (...above: ExitGuard[]) =>
      createElement(
        NavigationProvider,
        { adapter },
        createElement(
          HostWindow,
          { label: "Card", onClose, openCard },
          createElement(Own),
          above.map((one, key) => createElement(Host, { key, guard: one }))
        )
      )
    const view = render(tree())
    return {
      openCard,
      onClose,
      open: inside.adapter!.openCard,
      show: (...above: ExitGuard[]) =>
        act(async () => view.rerender(tree(...above))),
    }
  }
  const still = () => true

  it("картка, яку відкрито само, чекає останнього з них; натиснуте людиною йде одразу", async () => {
    const o = inWindow()
    const [one, two] = [guard("leave"), guard("leave")]
    await o.show(one, two)
    o.open("Catalog.A", "1", { still })
    o.open("Catalog.B", "2")
    expect(o.openCard.mock.calls).toEqual([["Catalog.B", "2", undefined]])
    o.openCard.mockClear()
    await o.show(one)
    // Інший сторож на тому ж місці — вікно те саме.
    await o.show(two)
    expect(o.openCard).not.toHaveBeenCalled()
    await o.show()
    expect(o.openCard.mock.calls).toEqual([["Catalog.A", "1", { still }]])
    await o.show(one)
    await o.show()
    expect(o.openCard).toHaveBeenCalledTimes(1)
  })

  it("закриття, яке чекало збереження, під ним відкинуто", async () => {
    const o = inWindow()
    await settleFocus()
    pressEscape()
    const proceed = own.inApp.mock.calls.at(-1)![0]
    await o.show(guard("leave"))
    proceed("saved")
    expect(o.onClose).not.toHaveBeenCalled()
    await o.show()
    expect(o.onClose).not.toHaveBeenCalled()
  })
})
