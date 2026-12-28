import { describe, expect, it } from "vitest"
import {
  asKind,
  measureCondition,
  measureFilter,
  type MeasureCondition,
} from "../measure-filter"

const SUM = "00000000-0000-4000-8000-000000000001"

describe("a filter by a measure", () => {
  it.each<MeasureCondition>([
    { kind: "gt", numbers: ["5"] },
    { kind: "lt", numbers: ["-0.5"] },
    { kind: "gte", numbers: ["0"] },
    { kind: "lte", numbers: ["5"] },
    { kind: "eq", numbers: ["5"] },
    { kind: "range", numbers: ["1", "9"] },
  ])("$kind is read back as it was entered", (condition) => {
    expect(measureCondition(measureFilter(SUM, condition)!)).toEqual(condition)
  })

  it("a number that is missing makes no filter", () => {
    for (const numbers of [[], [""], ["1"], ["1", ""]])
      expect(measureFilter(SUM, { kind: "range", numbers })).toBeUndefined()
    expect(measureFilter(SUM, { kind: "gt", numbers: [""] })).toBeUndefined()
  })

  it("what the form cannot say stays a filter in words", () => {
    const leaf = (op: "gt" | "ne" | "isNull", value?: string) => ({
      ...{ attribute: SUM, op },
      ...(value === undefined ? {} : { value }),
    })
    for (const where of [
      leaf("ne", "1"),
      leaf("isNull"),
      { and: [leaf("gt", "1"), leaf("gt", "2")] },
      { not: leaf("gt", "1") },
    ])
      expect(measureCondition({ where } as never)).toBeUndefined()
  })

  it("another comparison keeps the number; a range asks for the second one", () => {
    const five = { kind: "gt", numbers: ["5"] } as const
    expect(asKind(five, "lte")).toEqual({ kind: "lte", numbers: ["5"] })
    expect(asKind(five, "range")).toBeUndefined()
    const range = { kind: "range", numbers: ["1", "9"] } as const
    expect(asKind(range, "gte")).toEqual({ kind: "gte", numbers: ["1"] })
  })
})
