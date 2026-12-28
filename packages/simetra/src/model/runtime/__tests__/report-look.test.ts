import { expect, it } from "vitest"
import { fittingReportLook, type ReportLook } from "../catalog-report"
import { catalogEntryAttribute } from "./entries"

// Вигляд лежить на пристрої довше за оголошення: зайве відпадає, решта діє.

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const [CLIENT, DAY, SUM, GONE] = [id(1), id(2), id(3), id(4)]
const report = {
  measures: [
    {
      ...{ id: SUM, name: "sum" },
      formula: { type: "number" as const, value: "1" },
    },
  ],
}
const columns = new Map([
  [CLIENT, catalogEntryAttribute({ name: "client", type: "UUID" })],
  [DAY, catalogEntryAttribute({ name: "day", type: "Date" })],
])
type Rule = NonNullable<ReportLook["format"]>[number]
const rule = (attribute: string, op: Rule["when"]["op"], value: string) => ({
  when: { attribute, op, value },
  style: "red" as const,
})

it("keeps the rules and the fields the report still takes", () => {
  const good = [rule(SUM, "lt", "0"), rule(DAY, "eq", "2026-12-01")]
  const view = { palette: "green", layout: "steps", total: "top" } as const
  expect(
    fittingReportLook(report, columns, {
      view,
      screen: [GONE, DAY],
      format: [
        ...good,
        rule(GONE, "eq", "1"),
        // Поле стало іншого типу; оператора для нього немає.
        rule(DAY, "eq", "soon"),
        rule(CLIENT, "contains", "a"),
        rule(SUM, "lt", "many"),
      ],
    })
  ).toEqual({ view, screen: [DAY], format: good })
})

it("adds nothing the person has not changed", () => {
  expect(fittingReportLook(report, columns, {})).toEqual({})
})
