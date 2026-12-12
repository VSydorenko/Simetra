import { describe, expect, it } from "vitest"
import { MEASURES, measureLogicalName } from "../measure-names"

describe("measureLogicalName", () => {
  it.each([
    [
      "camelCase",
      [
        "quantityOpening",
        "quantityReceipt",
        "quantityExpense",
        "quantityClosing",
      ],
    ],
    [
      "snake_case",
      [
        "quantity_opening",
        "quantity_receipt",
        "quantity_expense",
        "quantity_closing",
      ],
    ],
  ] as const)("%s: <ресурс><Міра> у стилі проєкту", (style, expected) => {
    expect(
      MEASURES.map((m) => measureLogicalName("quantity", m, style))
    ).toEqual(expected)
  })
})
