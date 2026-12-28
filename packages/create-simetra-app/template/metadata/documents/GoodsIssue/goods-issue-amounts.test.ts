import { describe, expect, it } from "vitest"
import { documentAmount, lineAmount } from "./goods-issue-amounts.ts"

describe("lineAmount", () => {
  it.each([
    ["3", "10.50", "31.50"],
    // Копійка: половина — від нуля, як округлює сама база
    ["0.333", "1.50", "0.50"],
    ["2.500", "0.01", "0.03"],
    [2, 3, "6.00"],
    ["5", "0", "0.00"],
  ])("%s x %s is %s", (quantity, price, amount) => {
    expect(lineAmount(quantity, price)).toBe(amount)
  })

  it.each([
    [null, "1"],
    ["1", null],
    ["1", undefined],
    ["", "1"],
    ["1", "ten"],
  ])("%s x %s has no amount", (quantity, price) => {
    expect(lineAmount(quantity, price)).toBeNull()
  })
})

describe("documentAmount", () => {
  it.each([
    [["31.50", "0.03"], "31.53"],
    [["0.10", null, "0.20"], "0.30"],
    // Недописане у формі: підсумок без рядка виглядав би правильним
    [["0.10", undefined], null],
    [["6"], "6.00"],
    [[], "0.00"],
  ])("of %j is %s", (amounts, total) => {
    expect(documentAmount(amounts)).toBe(total)
  })

  it("is unknown when an amount is not a number", () => {
    expect(documentAmount(["1.00", "ten"])).toBeNull()
  })
})
