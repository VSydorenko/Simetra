/*
 * Момент ↔ місцевий час поясу проєкту: одна пара для поля, показу й усього, що
 * показує чи приймає дату з часом. SQL-двійник — `dateInZone`.
 *
 * Лише `Intl`: прямий бік — `formatToParts`, зворотного в `Intl` немає, тож
 * кандидатів дають два зсуви довкола місцевого часу, а кожного перевіряє прямий
 * бік. Частки секунди переносяться рядком: зсув — цілі секунди, а `Date` губить
 * мікросекунди.
 */
import { isDate, normalDateTime } from "../schemas/value-type"
import type { ReportPeriodStep } from "./report"

/** What the `period` of an information register is truncated to. */
export type RegisterStep = ReportPeriodStep | "second"

/** A moment as the wall clock of a time zone shows it. */
export interface ZonedTime {
  /**
   * `YYYY-MM-DDTHH:MM:SS[.f]`, with as many fraction digits as the moment had.
   * The year is `0000` or `10000` for a moment at the edge of years 1–9999.
   */
  local: string
  /** Offset of the zone at this moment, east of UTC; old dates have seconds. */
  offsetSeconds: number
}

/**
 * The moments a local time of a zone stands for. A moment is an ISO date-time in
 * UTC (`…Z`) with the fraction digits of the local time.
 */
export type ZonedMoment =
  | { kind: "single"; moment: string }
  /** The clock was set back: `moment` is the earlier one and the default. */
  | { kind: "repeated"; moment: string; later: string }
  /** The clock skipped this local time. */
  | { kind: "nonexistent" }
  /** The moment is outside years 1–9999 in UTC. */
  | { kind: "out-of-range" }

const REFUSALS = {
  "zoned-time.unknown-zone":
    'The time zone is unknown. A zone is an IANA name. Pass the `timezone` of the catalog, for example "Europe/Kyiv".',
  "zoned-time.invalid-moment":
    "The text is not a moment. A moment is an ISO date-time of years 1–9999 with an offset. Pass `YYYY-MM-DDTHH:MM:SS[.f]Z` or `±HH:MM`.",
  "zoned-time.invalid-local-time":
    "The text is not a local time. A local time is a calendar date and time without an offset. Pass `YYYY-MM-DDTHH:MM[:SS[.f]]`.",
} as const

/** A call with a zone or a text that cannot be read; `code` is stable. */
export class ZonedTimeError extends Error {
  readonly code: keyof typeof REFUSALS

  constructor(code: keyof typeof REFUSALS) {
    super(`${REFUSALS[code]} [${code}]`)
    this.name = "ZonedTimeError"
    this.code = code
  }
}

const formats = new Map<string, Intl.DateTimeFormat>()

function formatOf(zone: string): Intl.DateTimeFormat {
  const cached = formats.get(zone)
  if (cached !== undefined) return cached
  let format: Intl.DateTimeFormat
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      // `hour12: false` друкує північ як «24».
      hourCycle: "h23",
      era: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
  } catch {
    throw new ZonedTimeError("zoned-time.unknown-zone")
  }
  formats.set(zone, format)
  return format
}

/**
 * Мілісекунди годинника, прочитаного як UTC. `setUTCFullYear`, а не
 * `Date.UTC`: той читає роки 0–99 як 1900–1999.
 */
function clockMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): number {
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  return date.setUTCHours(hour, minute, second)
}

/** Годинник поясу в момент `ms` (цілі секунди). */
function wallMs(ms: number, format: Intl.DateTimeFormat): number {
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {}
  for (const part of format.formatToParts(ms)) parts[part.type] = part.value
  const year = Number(parts.year)
  return clockMs(
    // Рік 0 за астрономічним ліком — це «1 BC».
    parts.era!.startsWith("B") ? 1 - year : year,
    Number(parts.month),
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  )
}

const pad = (value: number, width = 2) => String(value).padStart(width, "0")

/** `YYYY-MM-DDTHH:MM:SS[.f]` годинника `ms`, прочитаного як UTC. */
function clockText(ms: number, fraction: string): string {
  const date = new Date(ms)
  return (
    `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-` +
    `${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:` +
    `${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}` +
    (fraction === "" ? "" : `.${fraction}`)
  )
}

/**
 * Converts a moment (ISO date-time with an offset) to the local time of an IANA
 * zone.
 *
 * @throws ZonedTimeError for an unknown zone or a text that is not a moment.
 */
export function momentToZonedTime(moment: string, zone: string): ZonedTime {
  const format = formatOf(zone)
  const utc = normalDateTime(moment)
  if (utc === undefined) {
    throw new ZonedTimeError("zoned-time.invalid-moment")
  }
  // `normalDateTime` доповнює частку нулями: знаків стільки, скільки дали.
  const fraction = /\.(\d+)/.exec(moment)?.[1] ?? ""
  const seconds = Date.parse(`${utc.slice(0, 19)}Z`)
  const wall = wallMs(seconds, format)
  return {
    local: clockText(wall, fraction),
    offsetSeconds: (wall - seconds) / 1000,
  }
}

const LOCAL_TIME =
  /^(\d{4,6})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/

const DAY_MS = 86_400_000

/**
 * Converts a local time of an IANA zone (`YYYY-MM-DDTHH:MM[:SS[.f]]`, the value
 * of a `datetime-local` input) to the moment or moments it stands for.
 *
 * @throws ZonedTimeError for an unknown zone or a text that is not a local time.
 */
export function zonedTimeToMoment(local: string, zone: string): ZonedMoment {
  const format = formatOf(zone)
  const match = LOCAL_TIME.exec(local)
  if (match === null) {
    throw new ZonedTimeError("zoned-time.invalid-local-time")
  }
  const [year, month, day, hour, minute, second] = match
    .slice(1, 7)
    .map((part) => Number(part ?? 0)) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  // Далі року 10000 моменту років 1–9999 немає, а `Date` має свою межу.
  if (year > 10_000) return { kind: "out-of-range" }
  const wall = clockMs(year, month, day, hour, minute, second)
  // `Date` мовчки переносить 30 лютого в березень, а 24:00 — на наступний день:
  // чинний текст повертається з годинника тим самим.
  const [, y, mo, d, h, mi, s = "00"] = match
  if (
    clockText(wall, "") !== `${pad(Number(y), 4)}-${mo}-${d}T${h}:${mi}:${s}`
  ) {
    throw new ZonedTimeError("zoned-time.invalid-local-time")
  }
  const offsetAt = (ms: number) => wallMs(ms, format) - ms
  const candidates = [
    ...new Set(
      [wall - DAY_MS, wall + DAY_MS].map((probe) => wall - offsetAt(probe))
    ),
  ]
    .filter((candidate) => wallMs(candidate, format) === wall)
    .sort((a, b) => a - b)
  if (candidates.length === 0) return { kind: "nonexistent" }
  const fraction = match[7] ?? ""
  const [moment, later] = candidates
    .filter((candidate) => {
      const utcYear = new Date(candidate).getUTCFullYear()
      return utcYear >= 1 && utcYear <= 9999
    })
    .map((candidate) => `${clockText(candidate, fraction)}Z`)
  if (moment === undefined) return { kind: "out-of-range" }
  return later === undefined
    ? { kind: "single", moment }
    : { kind: "repeated", moment, later }
}

/**
 * The first instant of a calendar day (`YYYY-MM-DD`) of an IANA zone, `later`
 * days after `date`; `undefined` outside years 1–9999. The same instant as
 * `firstInstantOf` gives in SQL: midnight may be skipped or come twice.
 *
 * @throws ZonedTimeError for an unknown zone or a text that is not a date.
 */
export function zonedDayStart(
  date: string,
  zone: string,
  later = 0
): string | undefined {
  const format = formatOf(zone)
  if (!isDate(date)) throw new ZonedTimeError("zoned-time.invalid-local-time")
  const [year, month, day] = date.split("-").map(Number) as [
    number,
    number,
    number,
  ]
  const wall = clockMs(year, month, day + later, 0, 0, 0)
  const offsetAt = (ms: number) => wallMs(ms, format) - ms
  // `AT TIME ZONE` Postgres: зсув після переходу, коли він дає саме північ (з
  // двох півночей — друга), інакше зсув до нього (півночі немає).
  const after = wall - offsetAt(wall + DAY_MS)
  const midnight =
    wallMs(after, format) === wall ? after : wall - offsetAt(wall - DAY_MS)
  // Що годинник дня вже показав перед північчю: північ, що повторилась,
  // відступає на це до першої миті дня.
  const passed = wallMs(midnight - 1_000, format) + 1_000 - wall
  const start = midnight - Math.max(passed, 0)
  const utcYear = new Date(start).getUTCFullYear()
  return utcYear >= 1 && utcYear <= 9999
    ? `${clockText(start, "")}Z`
    : undefined
}

/**
 * The last microsecond of a calendar day (`YYYY-MM-DD`) of an IANA zone, for a
 * bound that includes the day; `undefined` when the next day starts outside
 * years 1–9999. The same instant as `lastInstantOf` gives in SQL.
 *
 * @throws ZonedTimeError as {@link zonedDayStart}.
 */
export function zonedDayEnd(date: string, zone: string): string | undefined {
  // Від початку наступного дня: доба переходу часу має 23 чи 25 годин.
  const next = zonedDayStart(date, zone, 1)
  return next === undefined
    ? undefined
    : `${clockText(Date.parse(next) - 1_000, "999999")}Z`
}

/**
 * The calendar day `YYYY-MM-DD` of a moment in a zone.
 * @throws ZonedTimeError as {@link momentToZonedTime}.
 */
export function dayInZone(moment: string, zone: string): string {
  return momentToZonedTime(moment, zone).local.slice(0, 10)
}
