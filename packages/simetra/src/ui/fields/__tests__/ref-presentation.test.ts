import { describe, expect, it } from "vitest"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { valuesPresentation } from "../ref-presentation"

// Власні реквізити `description` і `code` є завжди: рішення за `presentation`.
const target = (attribute?: string) =>
  catalogEntry({
    attributes: ["description", "code"].map((name) =>
      catalogEntryAttribute({ name, column: name })
    ),
    presentation: attribute === undefined ? undefined : { attribute },
  })

describe("valuesPresentation", () => {
  it.each([
    ["description", target("description"), "Acme"],
    ["code", target("code"), "C-1"],
    ["немає (власний description не береться)", target(), undefined],
  ])("основне представлення: %s", (_, entry, expected) => {
    expect(
      valuesPresentation({ description: "Acme", code: "C-1" }, entry)
    ).toBe(expected)
  })

  // Числовий код чи номер: рядок несе `number` (Integer) або `bigint`.
  it.each([
    [42, "42"],
    [0, "0"],
    [1234567, "1234567"],
    [9007199254740993n, "9007199254740993"],
  ])("числове представлення %s — точний текст", (code, expected) => {
    expect(valuesPresentation({ code }, target("code"))).toBe(expected)
  })

  it.each([[""], ["  "], [" \n\t"], [null], [undefined]])(
    "порожнє основне значення %j — назви немає",
    (description) => {
      expect(
        valuesPresentation({ description, code: "C-1" }, target("description"))
      ).toBeUndefined()
    }
  )
})
