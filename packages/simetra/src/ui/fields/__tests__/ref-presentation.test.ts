import type { RowView } from "simetra/data/react"
import { describe, expect, it } from "vitest"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { refPresentation } from "../ref-presentation"

const KEY = "00000000-0000-4000-8000-0000000000aa"
const row = (values: Record<string, unknown>): RowView => ({
  key: KEY,
  version: 1,
  values,
  state: "synced",
  stale: false,
  staleFields: [],
  fields: {},
})
// Власні реквізити `description` і `code` є завжди: рішення за `presentation`.
const target = (attribute?: string) =>
  catalogEntry({
    attributes: ["description", "code"].map((name) =>
      catalogEntryAttribute({ name, column: name })
    ),
    presentation: attribute === undefined ? undefined : { attribute },
  })

describe("refPresentation", () => {
  it.each([
    ["description", target("description"), "Acme"],
    ["code", target("code"), "C-1"],
    ["ключ (власний description не береться)", target(), KEY],
  ])("основне представлення: %s", (_, entry, expected) => {
    expect(
      refPresentation(row({ description: "Acme", code: "C-1" }), entry)
    ).toBe(expected)
  })

  // Числовий код чи номер: рядок несе `number` (Integer) або `bigint`.
  it.each([
    [42, "42"],
    [0, "0"],
    [1234567, "1234567"],
    [9007199254740993n, "9007199254740993"],
  ])("числове представлення %s — точний текст", (code, expected) => {
    expect(refPresentation(row({ code }), target("code"))).toBe(expected)
  })

  it("порожнє основне значення — ключ", () => {
    expect(
      refPresentation(
        row({ description: "", code: "C-1" }),
        target("description")
      )
    ).toBe(KEY)
    expect(refPresentation(row({ code: null }), target("code"))).toBe(KEY)
  })

  it("рядок, якого немає чи прибрано, — порожній текст", () => {
    expect(refPresentation(null, target("description"))).toBe("")
    expect(
      refPresentation({ key: KEY, state: "removed" }, target("description"))
    ).toBe("")
  })
})
