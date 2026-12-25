// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import { FieldView } from "../field"
import { inZone, useProcessZone } from "./zone.support"

useProcessZone("America/New_York")
afterEach(cleanup)

const AT = catalogEntryAttribute({ name: "at", column: "at", type: "DateTime" })

describe("показ DateTime у поясі проєкту", () => {
  it.each<[string, unknown, string]>([
    ["31 грудня за Києвом", "2026-12-31T21:30:00Z", "2026-12-31 23:30"],
    ["уже 1 січня", "2026-12-31T22:30:00+00:00", "2027-01-01 00:30"],
    ["ненульові секунди", "2026-07-15T10:00:10Z", "2026-07-15 13:00:10"],
    ["частка без нулів", "2026-07-15T10:00:07.12Z", "2026-07-15 13:00:07.12"],
    [
      "нульовий хвіст частки",
      "2026-07-15T10:00:07.120000Z",
      "2026-07-15 13:00:07.12",
    ],
    [
      "частка на нульовій секунді",
      "2026-07-15T10:00:00.000456Z",
      "2026-07-15 13:00:00.000456",
    ],
    ["нульова частка", "2026-07-15T10:00:00.000Z", "2026-07-15 13:00"],
    ["null", null, ""],
    ["текст без зсуву — не момент", "2026-03-29T03:30", "2026-03-29T03:30"],
  ])("%s", (_, value, expected) => {
    const { container } = render(
      inZone(createElement(FieldView, { attribute: AT, value }))
    )
    expect(container.textContent).toBe(expected)
  })
})

describe("DateTime без CatalogProvider", () => {
  it.each([
    ["показ", FieldView, "2026-07-15T10:00:00Z"],
    ["показ порожнього", FieldView, null],
  ])("%s — помилка з кодом", (_, component, value) => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    expect(() =>
      render(createElement(component, { attribute: AT, value }))
    ).toThrow(/\(ui\.time-zone-missing\)$/)
    spy.mockRestore()
  })
})
