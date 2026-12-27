import { isDate } from "simetra/model"
import { dayText, isDayFirst, shortClock } from "./value-text"
import type { TextOptions } from "./text"

/*
 * Запис дати в полі вводу: той самий, що дає `valueText`, і його читання. Без
 * `Intl`: сервер і браузер пишуть і читають однаково.
 */

/** What a typed date is: a local text of ISO, or why it is none. */
export type DateReading =
  | { readonly kind: "read"; readonly local: string }
  /** Something is still missing, or it is no date at all. */
  | { readonly kind: "unfinished" }
  /** Every part is there, but no calendar or clock has them. */
  | { readonly kind: "nonexistent" }

const UNFINISHED: DateReading = { kind: "unfinished" }
const NONEXISTENT: DateReading = { kind: "nonexistent" }

const two = (digits: string) => digits.padStart(2, "0")

/** День `РРРР-ММ-ДД` за частинами тексту; рік — лише чотири цифри. */
function readDay(
  text: string,
  options: Pick<TextOptions, "locale">
): string | undefined {
  const dayFirst = isDayFirst(options)
  // Цифри підряд — порядок мови: на телефоні роздільника може не бути.
  const solid = dayFirst ? /^(\d{2})(\d{2})(\d{4})$/ : /^(\d{4})(\d{2})(\d{2})$/
  const parts =
    // Запис ISO читається будь-якою мовою.
    /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text) ??
    (dayFirst ? /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(text) : null) ??
    solid.exec(text)
  if (parts === null) return undefined
  const [, first = "", month = "", last = ""] = parts
  const [year, day] = first.length === 4 ? [first, last] : [last, first]
  return `${year}-${two(month)}-${two(day)}`
}

const CLOCK = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,6}))?)?$/
const SOLID_CLOCK = /^(\d{2})(\d{2})(\d{2})?$/

// Час одразу за повною датою: на цифровій клавіатурі телефона пропуску немає.
const GLUED = /^(\d{8}|\d{1,2}\.\d{1,2}\.\d{4}|\d{4}-\d{2}-\d{2})(\d{4}|\d{6})$/

/** Набране, поділене на дату, час і зайве. */
function partsOf(text: string): (string | undefined)[] {
  const typed = text.trim()
  const glued = GLUED.exec(typed)
  return glued === null ? typed.split(/[T\s]+/) : glued.slice(1)
}

/**
 * Reads what a person typed into a date input: the text of the interface
 * language, `YYYY-MM-DD`, or the digits alone in the order of the language.
 * With `withTime` the clock is a must: a day alone is not finished; with
 * `"optional"` a day alone is read as a day. A typed fraction of a second is
 * kept.
 */
export function readDateInput(
  text: string,
  withTime: boolean | "optional",
  options: Pick<TextOptions, "locale">
): DateReading {
  const [date = "", clock, ...rest] = partsOf(text)
  const day = readDay(date, options)
  if (day === undefined || rest.length > 0) return UNFINISHED
  if (!isDate(day)) return NONEXISTENT
  if (clock === undefined && withTime !== true)
    return { kind: "read", local: day }
  if (withTime === false) return UNFINISHED
  const time =
    clock === undefined ? null : (CLOCK.exec(clock) ?? SOLID_CLOCK.exec(clock))
  if (time === null) return UNFINISHED
  const [, hours = "", minutes = "", seconds, fraction] = time
  if (
    Number(hours) > 23 ||
    Number(minutes) > 59 ||
    (seconds !== undefined && Number(seconds) > 59)
  )
    return NONEXISTENT
  const local = `${day}T${two(hours)}:${minutes}`
  // Набрану частку показ відкинув би, а значення мусить її тримати.
  const digits = fraction?.replace(/0+$/, "") ?? ""
  if (digits !== "")
    return { kind: "read", local: `${local}:${seconds}.${digits}` }
  return {
    kind: "read",
    local: shortClock(seconds === undefined ? local : `${local}:${seconds}`),
  }
}

const LOCAL = /^(\d{4}-\d{2}-\d{2})(?:T(.+))?$/

/**
 * The text of a local date or time of ISO in a date input: `25.12.2026 14:30`.
 * The seconds are there when they are not zero, their fraction never. Any other
 * text stays as it is.
 */
export function dateInputText(
  local: string,
  options: Pick<TextOptions, "locale">
): string {
  const parts = LOCAL.exec(shortClock(local))
  if (parts === null) return local
  const [, day = "", clock] = parts
  const date = dayText(day, options)
  return clock === undefined ? date : `${date} ${clock}`
}

// Без дня час упізнає лише двокрапка: самі цифри — це недописаний день. Цифр
// обабіч неї — скільки є: інакше стерта чи дописана цифра зробила б із часу
// день.
const CLOCK_ALONE = /^\d*:[\d:.,]*$/

/** Набране як день, час і зайве; відсутнє — порожнє. */
function dayAndClock(text: string): [string, string, ...string[]] {
  const [date = "", clock, ...rest] = partsOf(text) as string[]
  return clock === undefined && CLOCK_ALONE.test(date)
    ? ["", date]
    : [date, clock ?? "", ...rest]
}

/** The day `YYYY-MM-DD` a typed text starts with, for a calendar; `undefined` — none. */
export function dayOfInput(
  text: string,
  options: Pick<TextOptions, "locale">
): string | undefined {
  const [date = ""] = partsOf(text)
  const read = readDateInput(date, false, options)
  return read.kind === "read" ? read.local : undefined
}

const withColons = (digits: string) => digits.replace(/(\d{2})(?=\d)/g, "$1:")

/** The typed text with another day: the clock stays. */
export function withDay(
  text: string,
  day: string,
  options: Pick<TextOptions, "locale">
): string {
  const [, clock, ...rest] = dayAndClock(text)
  const date = dateInputText(day, options)
  return [date, clock.replace(SOLID_CLOCK, withColons), ...rest]
    .join(" ")
    .trimEnd()
}

/** Час набраного тексту, також без дня; порожній — його немає. */
function clockOfInput(text: string): string {
  return dayAndClock(text)[1]
}

/** Набрані самі цифри — запис із двокрапкою, навіть недописаний. */
const writtenClock = (clock: string) =>
  /^\d{1,2}$/.test(clock)
    ? `${clock}:`
    : /^\d{3,6}$/.test(clock)
      ? withColons(clock)
      : clock

/**
 * The clock a popup opens with. One that does not read and was written from
 * digits comes back as those digits: a `0` put in front then finishes `915`.
 */
export function clockToEdit(text: string): string {
  const clock = clockOfInput(text)
  const digits = clock.replaceAll(":", "")
  return !CLOCK.test(clock) && writtenClock(digits) === clock ? digits : clock
}

/**
 * The typed text with another clock, digits alone written with colons: what
 * stands for the day stays as it was typed, a readable day in the form of the
 * language. `undefined` — the text would not give this clock back, so it is no
 * clock.
 */
export function withClock(
  text: string,
  clock: string,
  options: Pick<TextOptions, "locale">
): string | undefined {
  const [date, , ...rest] = dayAndClock(text)
  const written = writtenClock(clock.trim())
  const day = dayOfInput(date, options)
  const next = [
    day === undefined ? date : dateInputText(day, options),
    written,
    ...rest,
  ]
    .filter((part) => part !== "")
    .join(" ")
  return written === "" || clockOfInput(next) === written ? next : undefined
}
