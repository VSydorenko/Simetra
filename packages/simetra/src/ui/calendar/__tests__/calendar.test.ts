// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useProcessZone } from "../../fields/__tests__/zone.support"
import { Calendar } from "../index"

// Пояс «сьогодні» бібліотека бере з браузера, а ми пишемо в її стан пояс
// проєкту: оновлення бібліотеки не сміє зламати цього мовчки.

useProcessZone("America/New_York")
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  // У Києві вже 26 грудня, у Нью-Йорку ще 25.
  vi.setSystemTime("2026-12-25T23:30:00Z")
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it.each([undefined, "2026-12-05"])(
  "«today» is the day of the project, not of the browser (value %s)",
  (value) => {
    const { container } = render(
      createElement(Calendar, {
        value,
        locale: "uk",
        timezone: "Europe/Kyiv",
        label: "Календар",
        previous: "Попередній місяць",
        next: "Наступний місяць",
        onPick: () => {},
      })
    )
    const today = [...container.querySelectorAll("[data-today]")]
    expect(today.map((day) => day.textContent)).toEqual(["26"])
  }
)
