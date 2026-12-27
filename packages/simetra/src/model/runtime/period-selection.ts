/*
 * Період, який вибирає людина: один для звіту й екрана регістра. Дати за
 * назвою рахує лише ця функція: SQL для назв немає, тож сервер і клієнт
 * розходяться хіба що в «зараз».
 */
import { z } from "zod"
import type { ReportPeriodStep } from "./report"
import { momentToZonedTime } from "./zoned-time"

/** Periods that have a name; their dates follow from the current moment. */
export const NAMED_PERIODS = [
  "today",
  "yesterday",
  "thisMonth",
  "previousMonth",
  "thisQuarter",
  "previousQuarter",
  "thisYear",
  "previousYear",
] as const

export type NamedPeriod = (typeof NAMED_PERIODS)[number]

const periodDatesSchema = z.strictObject({
  from: z.iso.date().nullable(),
  to: z.iso.date().nullable(),
})

/** Dates `YYYY-MM-DD`, both included; `null` is an open bound. */
export type PeriodDates = z.infer<typeof periodDatesSchema>

export const periodSelectionSchema = z.union(
  [z.strictObject({ named: z.enum(NAMED_PERIODS) }), periodDatesSchema],
  {
    error: `A period is { "named": <one of ${NAMED_PERIODS.join(", ")}> } or { "from", "to" }: dates YYYY-MM-DD, both included, null is an open bound.`,
  }
)

/** The selected period: a named one or a range of dates. */
export type PeriodSelection = z.infer<typeof periodSelectionSchema>

/** Дата календаря; `month` і `day` поза межами `Date` переносить сам. */
function calendarDate(year: number, month: number, day: number): string {
  // `Date.UTC` читає роки 0–99 як 1900–1999.
  const date = new Date(0)
  date.setUTCFullYear(year, month, day)
  return date.toISOString().slice(0, 10)
}

/**
 * The dates one step of a report covers, both included.
 *
 * @param start The first day of the step, `YYYY-MM-DD`: the value of a group
 *   by `period`.
 */
export function periodStepDates(
  start: string,
  step: ReportPeriodStep
): { from: string; to: string } {
  if (step === "day") return { from: start, to: start }
  const [year, month] = start.split("-").map(Number) as [number, number]
  const months = { month: 1, quarter: 3, year: 12 }[step]
  // Нульовий день місяця — останній день попереднього.
  return { from: start, to: calendarDate(year, month - 1 + months, 0) }
}

/**
 * The dates of a selected period: a range stays as it is, and a name takes the
 * day that `now` has in the time zone of the project.
 *
 * @param zone IANA zone: `timezone` of the catalog, never the zone of a browser.
 * @param now The current moment, ISO date-time with an offset: the time of the
 *   transaction on the server, the own clock on the client.
 * @throws ZonedTimeError for an unknown zone or a text that is not a moment.
 */
export function periodDates(
  period: PeriodSelection,
  zone: string,
  now: string
): PeriodDates {
  if (!("named" in period)) return period
  const [year, month, day] = momentToZonedTime(now, zone)
    .local.slice(0, 10)
    .split("-")
    .map(Number) as [number, number, number]
  const days = (first: number, count: number): PeriodDates => ({
    from: calendarDate(year, month - 1, first),
    to: calendarDate(year, month - 1, first + count - 1),
  })
  // Нульовий день місяця — останній день попереднього.
  const months = (first: number, count: number): PeriodDates => ({
    from: calendarDate(year, first, 1),
    to: calendarDate(year, first + count, 0),
  })
  const quarter = Math.floor((month - 1) / 3) * 3
  switch (period.named) {
    case "today":
      return days(day, 1)
    case "yesterday":
      return days(day - 1, 1)
    case "thisMonth":
      return months(month - 1, 1)
    case "previousMonth":
      return months(month - 2, 1)
    case "thisQuarter":
      return months(quarter, 3)
    case "previousQuarter":
      return months(quarter - 3, 3)
    case "thisYear":
      return months(0, 12)
    case "previousYear":
      return months(-12, 12)
  }
}
