import { describe, expect, it } from "vitest"
import type { CatalogEntryReport } from "simetra/model"
import { settingsBy } from "../open-report"
import { CLIENT, PRODUCT, QUANTITY, RECORDER, REPORT } from "./sheet-examples"

// Звіт за іменами метаданих: хибне ім'я мусить кинути, а не показати весь звіт.

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const held = (attribute: string, value: string) => ({
  where: { attribute, op: "eq" as const, value },
})
const variant = (
  n: number,
  name: string,
  filters?: CatalogEntryReport["variants"][number]["filters"]
): CatalogEntryReport["variants"][number] => ({
  ...{ id: id(n), name, period: { named: "thisMonth" }, filters },
  parts: [{ rows: [{ groups: [{ field: PRODUCT }] }] }],
  ...{ measures: [QUANTITY], screen: [], format: [] },
  view: { palette: "blue", layout: "steps", total: "bottom" },
})
const ENTRY: CatalogEntryReport = {
  ...REPORT,
  variants: [
    variant(1, "all"),
    variant(2, "own", [held(CLIENT, id(5)), held(PRODUCT, id(6))]),
  ],
}

describe("settingsBy", () => {
  it("takes the variant, the period and the filters by name", () => {
    const document = { type: "Document.Sale", id: id(8) }
    expect(
      settingsBy(ENTRY, {
        variant: "own",
        period: { from: "2026-01-01", to: null },
        filters: { client: [id(7), id(9)], recorder: document },
      })
    ).toEqual({
      ...{ variant: id(2), measures: [QUANTITY] },
      period: { from: "2026-01-01", to: null },
      parts: ENTRY.variants[1]!.parts,
      // Свій відбір варіанта за цим полем замінено, а не поставлено поруч.
      filters: [
        held(PRODUCT, id(6)),
        { where: { attribute: CLIENT, op: "in", value: [id(7), id(9)] } },
        { where: { attribute: RECORDER, op: "eq", value: document } },
      ],
    })
    expect(settingsBy(ENTRY, {}).variant).toBe(id(1))
    expect(settingsBy(ENTRY, { filters: { client: null } }).filters).toEqual([
      { where: { attribute: CLIENT, op: "isNull" } },
    ])
  })

  it.each([
    ["ui.report-variant-unknown", { variant: "none" }],
    ["ui.report-field-unknown", { filters: { buyer: id(1) } }],
    ["ui.report-field-unknown", { filters: { period: "2026-01-01" } }],
    // Загублене значення показало б весь звіт.
    ["ui.report-start-invalid", { filters: { client: undefined } }],
    ["ui.report-start-invalid", { period: { from: "01.01.2026", to: null } }],
  ])("%s", (code, options) => {
    expect(() => settingsBy(ENTRY, options)).toThrow(code)
  })
})
