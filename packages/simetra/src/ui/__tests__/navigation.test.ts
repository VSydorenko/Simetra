// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  NavigationProvider,
  useNavigation,
  type NavigationAdapter,
} from "../navigation"

afterEach(cleanup)

describe("навігація", () => {
  it("useNavigation без провайдера кидає Error", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    function Probe() {
      useNavigation()
      return null
    }
    expect(() => render(createElement(Probe))).toThrow(Error)
    spy.mockRestore()
  })

  it.each(["leave", "useLeaving"] as const)(
    "an adapter of your own without %s is refused with a code",
    (method) => {
      vi.spyOn(console, "error").mockReturnValue()
      const adapter = {
        openCard: () => {},
        list: () => undefined,
        newCard: () => undefined,
        openReport: () => undefined,
        useExitGuard: () => {},
        leave: (proceed: () => void) => proceed(),
        useLeaving: () => false,
        [method]: undefined,
      } as unknown as NavigationAdapter
      const shown = () => render(createElement(NavigationProvider, { adapter }))
      expect(shown).toThrow(TypeError)
      expect(shown).toThrow(`has no ${method}.`)
      expect(shown).toThrow("(ui.navigation-method-missing)")
      vi.restoreAllMocks()
    }
  )

  it("з провайдером віддає той самий адаптер", () => {
    const adapter: NavigationAdapter = {
      openCard: () => {},
      list: () => undefined,
      newCard: () => undefined,
      openReport: () => undefined,
      useExitGuard: () => {},
      leave: (proceed: () => void) => proceed(),
      useLeaving: () => false,
    }
    let got: NavigationAdapter | undefined
    function Probe() {
      got = useNavigation()
      return null
    }
    render(createElement(NavigationProvider, { adapter }, createElement(Probe)))
    expect(got).toBe(adapter)
  })
})
