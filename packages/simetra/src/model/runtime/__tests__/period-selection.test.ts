import { describe, expect, it } from "vitest"
import {
  NAMED_PERIODS,
  periodDates,
  periodSelectionSchema,
  type NamedPeriod,
} from "../period-selection"

const KYIV = "Europe/Kyiv"

function all(now: string, zone = KYIV) {
  return Object.fromEntries(
    NAMED_PERIODS.map((named) => {
      const { from, to } = periodDates({ named }, zone, now)
      return [named, `${from}..${to}`]
    })
  )
}

describe("periodDates", () => {
  it("resolves every name inside a year", () => {
    expect(all("2026-08-15T09:00:00Z")).toEqual({
      today: "2026-08-15..2026-08-15",
      yesterday: "2026-08-14..2026-08-14",
      thisMonth: "2026-08-01..2026-08-31",
      previousMonth: "2026-07-01..2026-07-31",
      thisQuarter: "2026-07-01..2026-09-30",
      previousQuarter: "2026-04-01..2026-06-30",
      thisYear: "2026-01-01..2026-12-31",
      previousYear: "2025-01-01..2025-12-31",
    } satisfies Record<NamedPeriod, string>)
  })

  // У Києві вже 1 січня, в UTC ще 31 грудня: усі назви йдуть за поясом проєкту.
  it("takes the day of the project zone and crosses the year back", () => {
    expect(all("2026-12-31T22:30:00Z")).toEqual({
      today: "2027-01-01..2027-01-01",
      yesterday: "2026-12-31..2026-12-31",
      thisMonth: "2027-01-01..2027-01-31",
      previousMonth: "2026-12-01..2026-12-31",
      thisQuarter: "2027-01-01..2027-03-31",
      previousQuarter: "2026-10-01..2026-12-31",
      thisYear: "2027-01-01..2027-12-31",
      previousYear: "2026-01-01..2026-12-31",
    })
    expect(all("2026-12-31T22:30:00Z", "America/New_York").today).toBe(
      "2026-12-31..2026-12-31"
    )
  })

  it("knows the last day of February in both kinds of years", () => {
    const previousMonth = (now: string) => all(now).previousMonth
    expect(previousMonth("2028-03-31T09:00:00Z")).toBe("2028-02-01..2028-02-29")
    expect(previousMonth("2027-03-31T09:00:00Z")).toBe("2027-02-01..2027-02-28")
  })

  it("keeps a range as it is, open bounds included", () => {
    for (const range of [
      { from: "2026-12-31", to: "2026-12-31" },
      { from: null, to: "2026-12-31" },
      { from: null, to: null },
    ])
      expect(periodDates(range, KYIV, "2026-08-15T09:00:00Z")).toEqual(range)
  })

  it("refuses an unknown zone and a text that is not a moment", () => {
    expect(() =>
      periodDates({ named: "today" }, "Nowhere/City", "2026-08-15T09:00:00Z")
    ).toThrow(expect.objectContaining({ code: "zoned-time.unknown-zone" }))
    expect(() => periodDates({ named: "today" }, KYIV, "2026-08-15")).toThrow(
      expect.objectContaining({ code: "zoned-time.invalid-moment" })
    )
  })
})

describe("periodSelectionSchema", () => {
  it("accepts a name or a range and refuses the rest with the rule", () => {
    for (const ok of [
      { named: "previousQuarter" },
      { from: "2026-01-01", to: null },
    ])
      expect(periodSelectionSchema.parse(ok)).toEqual(ok)
    for (const bad of [
      { named: "lastWeek" },
      { from: "2026-01-01" },
      { named: "today", from: null, to: null },
    ])
      expect(
        periodSelectionSchema.safeParse(bad).error?.issues[0]?.message
      ).toMatch(/^A period is /)
    // Дату з хибним днем називає сама схема дати.
    expect(
      periodSelectionSchema.safeParse({ from: "2026-02-30", to: null }).success
    ).toBe(false)
  })
})
