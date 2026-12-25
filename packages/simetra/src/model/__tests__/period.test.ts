import { describe, expect, it } from "vitest"
import {
  dateInZone,
  firstInstantOf,
  lastInstantOf,
  qualifiedDayStartFrom,
  truncatedPeriodExpression,
} from "simetra/model"

describe("truncatedPeriodExpression", () => {
  it("truncates in project timezone", () => {
    expect(truncatedPeriodExpression("period", "month", "Europe/Kyiv")).toBe(
      "date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date"
    )
  })

  it("quotes the column like quote_ident", () => {
    expect(truncatedPeriodExpression("Period", "day", "UTC")).toBe(
      `date_trunc('day', ("Period" AT TIME ZONE 'UTC'))::date`
    )
  })

  it("escapes quote in timezone", () => {
    expect(truncatedPeriodExpression("period", "year", "A'B")).toBe(
      "date_trunc('year', (period AT TIME ZONE 'A''B'))::date"
    )
  })
})

describe("day expressions", () => {
  it("builds the schema-qualified start of a date in the zone", () => {
    expect(qualifiedDayStartFrom("$1", "'Europe/Kyiv'")).toBe(
      "(($1)::pg_catalog.timestamp AT TIME ZONE 'Europe/Kyiv')"
    )
  })

  it("builds the date of an instant in the zone", () => {
    expect(dateInZone("now()", "'Europe/Kyiv'")).toBe(
      "(now() AT TIME ZONE 'Europe/Kyiv')::date"
    )
  })

  // Значення на переходах часу доводить `report-access.db.test.ts`.
  it("takes the first of two midnights and ends a date before the next one", () => {
    const start = (date: string) => {
      const midnight = `((${date})::pg_catalog.timestamp AT TIME ZONE 'UTC')`
      return `(${midnight} - greatest((${midnight} - interval '1 microsecond') AT TIME ZONE 'UTC' + interval '1 microsecond' - (${date})::timestamp, interval '0'))`
    }
    expect(firstInstantOf("$1", "'UTC'")).toBe(start("$1"))
    expect(lastInstantOf("$1", "'UTC'")).toBe(
      `(${start("$1 + 1")} - interval '1 microsecond')`
    )
  })
})
