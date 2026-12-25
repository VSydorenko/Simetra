// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import type { DataRuntime } from "../../../data/runtime/runtime"
import { stubDialog } from "../../__tests__/dialog-stub"
import { useProcessZone } from "../../fields/__tests__/zone.support"
import { ListHost } from "../../list/list-host"
import { CardHost } from "../card-host"
import { openMoment } from "./date-time.support"

// Проєкт у Києві, процес — у Нью-Йорку: пояс середовища показав би інший день.
useProcessZone("America/New_York")
stubDialog()

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

const NEW_YEAR_EVE = "2026-12-31T21:30:00Z"

describe("показ моменту в хостах", () => {
  it("картка: поле лише для читання, рядок табличної частини, «На сервері»", async () => {
    const o = await openMoment(CardHost, NEW_YEAR_EVE, runtimes)
    const text = (selector: string) => o.c.querySelector(selector)?.textContent
    expect(text('[data-field-slot="seen"] [data-field]')).toBe(
      "2026-12-31 23:30"
    )
    expect(text('[data-section="lines"] tbody [data-field]')).toBe(
      "2026-12-31 23:30"
    )
    act(
      () =>
        void fireEvent.change(o.input(), {
          target: { value: "2026-12-30T10:00" },
        })
    )
    await o.foreign({ at: "2026-12-31T22:30:00Z" })
    await o.press("action.save")
    expect(text('[data-server="at"]')).toBe("2027-01-01 00:30")
  })

  describe("список", () => {
    // jsdom не має розкладки: без висоти області віртуалізатор не малює рядків.
    beforeAll(() => {
      Object.defineProperty(HTMLElement.prototype, "clientHeight", {
        configurable: true,
        get: () => 600,
      })
    })

    it("комірка", async () => {
      const List = (props: { object: string }) =>
        createElement(ListHost, { object: props.object })
      const o = await openMoment(List, NEW_YEAR_EVE, runtimes)
      expect(
        o.c.querySelector('[data-row-key] [data-field="at"]')?.textContent
      ).toBe("2026-12-31 23:30")
    })
  })
})
