import { describe, expect, it } from "vitest"
import type { TableChoice } from "simetra/model"
import { tableBody } from "../list-choice"
import { LIST_LOOK, shownLook } from "../table-look"

/** Поле без значення: у браузері воно є, а в JSON його немає. */
const unset = { stripes: undefined } as unknown as TableChoice["look"]

describe("the look a person chose", () => {
  it("a field without a value leaves the usual one", () => {
    expect(shownLook({ ...LIST_LOOK, stripes: true }, unset).stripes).toBe(true)
  })

  it.each<[string, TableChoice, TableChoice | undefined]>([
    ["nothing but an empty look", { look: {} }, undefined],
    ["nothing but a field without a value", { look: unset }, undefined],
    [
      "widths and a field without a value",
      { widths: { a: 90 }, look: unset },
      { widths: { a: 90 } },
    ],
    [
      "one field of two with a value, turned off",
      { look: { ...unset, lines: false } },
      { look: { lines: false } },
    ],
  ])("%s: the body holds only what is chosen", (_, choice, body) => {
    expect(tableBody(choice)).toStrictEqual(body)
  })
})
