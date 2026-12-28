import { describe, expect, it } from "vitest"

import {
  ZonedTimeError,
  dayInZone,
  momentToZonedTime,
  periodStart,
  zonedTimeToMoment,
} from "simetra/model"

const KYIV = "Europe/Kyiv"
const LORD_HOWE = "Australia/Lord_Howe"
const KATHMANDU = "Asia/Kathmandu"
const APIA = "Pacific/Apia"
const HAVANA = "America/Havana"
const SANTIAGO = "America/Santiago"

describe("zonedTimeToMoment", () => {
  it.each([
    [KYIV, "2026-12-31T23:30", "2026-12-31T21:30:00Z"],
    [KATHMANDU, "2026-06-01T12:00", "2026-06-01T06:15:00Z"],
    ["UTC", "2026-06-01T12:00:05", "2026-06-01T12:00:05Z"],
    ["UTC", "0001-01-01T00:00", "0001-01-01T00:00:00Z"],
    ["UTC", "0099-03-01T00:00", "0099-03-01T00:00:00Z"],
    ["UTC", "9999-12-31T23:59:59.999999", "9999-12-31T23:59:59.999999Z"],
    [KYIV, "10000-01-01T01:00", "9999-12-31T23:00:00Z"],
    [KYIV, "1969-07-20T23:17:40.123", "1969-07-20T20:17:40.123Z"],
    [KYIV, "2026-06-01T12:00:07.120000", "2026-06-01T09:00:07.120000Z"],
    // Місцевий середній час: зсув із секундами (+2:02:04).
    [KYIV, "1900-01-01T02:02:04", "1900-01-01T00:00:00Z"],
    ["America/New_York", "0000-12-31T19:03:58", "0001-01-01T00:00:00Z"],
  ])("%s %s is the one moment %s", (zone, local, moment) => {
    expect(zonedTimeToMoment(local, zone)).toEqual({ kind: "single", moment })
  })

  it.each([
    [KYIV, "2026-10-25T03:30", "2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z"],
    [
      LORD_HOWE,
      "2026-04-05T01:45",
      "2026-04-04T14:45:00Z",
      "2026-04-04T15:15:00Z",
    ],
  ])("%s %s is repeated, the earlier first", (zone, local, first, later) => {
    expect(zonedTimeToMoment(local, zone)).toEqual({
      kind: "repeated",
      moment: first,
      later,
    })
  })

  it.each([
    [KYIV, "2026-03-29T03:30"],
    // Самоа пропустило весь день.
    [APIA, "2011-12-30T12:00"],
  ])("%s %s does not exist", (zone, local) => {
    expect(zonedTimeToMoment(local, zone)).toEqual({ kind: "nonexistent" })
  })

  it.each([
    [KYIV, "0001-01-01T00:00"],
    ["America/New_York", "9999-12-31T23:30"],
    ["UTC", "10000-01-01T00:00"],
    ["UTC", "275761-01-01T00:00"],
  ])("%s %s is outside the years of a moment", (zone, local) => {
    expect(zonedTimeToMoment(local, zone)).toEqual({ kind: "out-of-range" })
  })

  it.each([
    "",
    "2026-02-30T10:00",
    "2026-06-01",
    "2026-06-01T24:00",
    "2026-06-01T10:60",
    "2026-06-01T10:00Z",
    "2026-06-01T10:00:00.1234567",
  ])("refuses %j as a local time", (local) => {
    expect(() => zonedTimeToMoment(local, KYIV)).toThrow(
      expect.objectContaining({ code: "zoned-time.invalid-local-time" })
    )
  })
})

describe("momentToZonedTime", () => {
  it.each([
    [KYIV, "2026-12-31T22:00:00Z", "2027-01-01T00:00:00", 7200],
    [KYIV, "2026-10-25T01:30:00Z", "2026-10-25T03:30:00", 7200],
    [KYIV, "2026-10-25 03:30:00+03", "2026-10-25T03:30:00", 10800],
    [KATHMANDU, "2026-06-01T06:15:00.5Z", "2026-06-01T12:00:00.5", 20700],
    [KYIV, "1900-01-01T00:00:00Z", "1900-01-01T02:02:04", 7324],
    [KYIV, "1969-07-20T20:17:40.123Z", "1969-07-20T23:17:40.123", 10800],
    ["UTC", "2026-06-01T12:00:07.123456Z", "2026-06-01T12:00:07.123456", 0],
    ["UTC", "0001-01-01T00:00:00Z", "0001-01-01T00:00:00", 0],
    ["America/New_York", "0001-01-01T00:00:00Z", "0000-12-31T19:03:58", -17762],
    [KYIV, "9999-12-31T23:00:00Z", "10000-01-01T01:00:00", 7200],
  ])("%s: %s is %s", (zone, moment, local, offsetSeconds) => {
    expect(momentToZonedTime(moment, zone)).toEqual({ local, offsetSeconds })
  })

  it.each(["", "2026-06-01T10:00", "2026-02-30T10:00Z", "March 7"])(
    "refuses %j as a moment",
    (moment) => {
      expect(() => momentToZonedTime(moment, KYIV)).toThrow(
        expect.objectContaining({ code: "zoned-time.invalid-moment" })
      )
    }
  )
})

describe("time zone", () => {
  it("is refused when unknown, in both directions", () => {
    for (const call of [
      () => momentToZonedTime("2026-06-01T10:00:00Z", "Europe/Nowhere"),
      () => zonedTimeToMoment("2026-06-01T10:00", "Europe/Nowhere"),
    ]) {
      expect(call).toThrow(ZonedTimeError)
      expect(call).toThrow(
        expect.objectContaining({ code: "zoned-time.unknown-zone" })
      )
    }
  })

  // Кожен момент довкола переходу повертається зі свого місцевого часу.
  it.each([
    [KYIV, "2026-03-29T01:00:00Z"],
    [KYIV, "2026-10-25T01:00:00Z"],
    ["America/New_York", "2026-03-08T07:00:00Z"],
    ["America/New_York", "2026-11-01T06:00:00Z"],
    [LORD_HOWE, "2026-04-04T15:00:00Z"],
    [LORD_HOWE, "2026-10-03T15:30:00Z"],
    [APIA, "2011-12-30T10:00:00Z"],
  ])("%s round-trips the moments around %s", (zone, transition) => {
    const center = Date.parse(transition)
    for (let step = -100; step <= 100; step++) {
      const moment = new Date(center + step * 15 * 60_000)
        .toISOString()
        .replace(".000Z", "Z")
      const back = zonedTimeToMoment(
        momentToZonedTime(moment, zone).local,
        zone
      )
      expect(
        back.kind === "single"
          ? [back.moment]
          : back.kind === "repeated"
            ? [back.moment, back.later]
            : []
      ).toContain(moment)
    }
  })
})

describe("dayInZone", () => {
  it.each([
    ["2026-12-31T22:30:00Z", "Europe/Kyiv", "2027-01-01"],
    ["2026-12-31T22:30:00Z", "UTC", "2026-12-31"],
    ["2027-01-01T02:00:00.000456Z", "America/New_York", "2026-12-31"],
  ])("%s in %s is %s", (moment, zone, day) => {
    expect(dayInZone(moment, zone)).toBe(day)
  })
})

// Очікування — значення бази: рівність доводить `day-expressions.db.test.ts`.
describe("periodStart", () => {
  it.each([
    // Північ двічі: база бере другу, тож період може бути пізніший за мить.
    [HAVANA, "day", "2020-11-01T04:30:00Z", "2020-11-01T05:00:00Z"],
    [HAVANA, "day", "2020-11-01T12:00:00Z", "2020-11-01T05:00:00Z"],
    [HAVANA, "month", "2020-11-20T12:00:00Z", "2020-11-01T05:00:00Z"],
    // Півночі немає: мить переходу.
    [HAVANA, "day", "2025-03-09T12:00:00Z", "2025-03-09T05:00:00Z"],
    [SANTIAGO, "day", "2024-09-08T12:00:00Z", "2024-09-08T04:00:00Z"],
    [KYIV, "day", "2026-03-29T12:00:00Z", "2026-03-28T22:00:00Z"],
    [KYIV, "day", "2026-10-25T12:00:00Z", "2026-10-24T21:00:00Z"],
    // Місяць, квартал і рік — за годинником поясу, а не UTC.
    [KYIV, "month", "2026-06-30T21:00:00Z", "2026-06-30T21:00:00Z"],
    [KYIV, "month", "2026-06-30T20:59:59Z", "2026-05-31T21:00:00Z"],
    [KYIV, "quarter", "2026-05-10T12:00:00Z", "2026-03-31T21:00:00Z"],
    [KYIV, "quarter", "2026-12-15T12:00:00Z", "2026-09-30T21:00:00Z"],
    [KYIV, "year", "2026-12-31T22:30:00Z", "2026-12-31T22:00:00Z"],
    [HAVANA, "year", "2026-01-01T04:59:59Z", "2025-01-01T05:00:00Z"],
    // Секунда не ходить через місцевий час: година настає двічі.
    [KYIV, "second", "2026-10-25T00:30:07.5Z", "2026-10-25T00:30:07Z"],
    [KYIV, "second", "2026-10-25T01:30:07.999999Z", "2026-10-25T01:30:07Z"],
    [KYIV, "second", "2026-10-25 03:30:07+03", "2026-10-25T00:30:07Z"],
    ["UTC", "year", "0001-07-01T00:00:00Z", "0001-01-01T00:00:00Z"],
    ["UTC", "quarter", "9999-12-31T23:59:59.999999Z", "9999-10-01T00:00:00Z"],
    // У поясі це вже рік 10000, а мить — ще в роках 1–9999.
    [KYIV, "year", "9999-12-31T23:30:00Z", "9999-12-31T22:00:00Z"],
  ] as const)("%s, %s: %s starts at %s", (zone, step, moment, start) => {
    expect(periodStart(moment, step, zone)).toBe(start)
  })

  it.each([
    [KYIV, "day"],
    [HAVANA, "year"],
  ] as const)("%s, %s: a start before year 1 is undefined", (zone, step) => {
    expect(periodStart("0001-01-01T00:00:00Z", step, zone)).toBeUndefined()
  })

  it.each(["second", "day"] as const)(
    "%s: refuses a text and a zone it cannot read",
    (step) => {
      expect(() => periodStart("2026-06-01T10:00", step, KYIV)).toThrow(
        expect.objectContaining({ code: "zoned-time.invalid-moment" })
      )
      expect(() =>
        periodStart("2026-06-01T10:00:00Z", step, "Europe/Nowhere")
      ).toThrow(expect.objectContaining({ code: "zoned-time.unknown-zone" }))
    }
  )
})
