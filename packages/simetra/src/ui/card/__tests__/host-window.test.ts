// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it, vi } from "vitest"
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

// Поле картки у вікні відкриває своє вікно: воно ставить сторожа крізь той
// самий адаптер і, закрившись, не сміє лишити картку без сторожа.
it("still asks the guard of its own host after a window opened from inside is gone", async () => {
  const own = guard("stay")
  const nested = guard("leave")
  const onClose = vi.fn()
  const useExitGuard = vi.fn()
  const adapter: NavigationAdapter = {
    openCard: vi.fn(),
    list: () => undefined,
    newCard: () => undefined,
    useExitGuard,
    leave: (proceed) => proceed(),
    useLeaving: () => false,
  }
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
