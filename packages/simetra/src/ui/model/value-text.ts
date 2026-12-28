import {
  momentToZonedTime,
  ZonedTimeError,
  type CatalogEntryAttribute,
  type ZonedTime,
} from "simetra/model"
import { localizedText, resolveText, type TextOptions } from "./text"

/*
 * Один запис значення мовою інтерфейсу для списку, картки, рядків документа й
 * таблиці результату.
 *
 * Формат — власна таблиця, а не `Intl`: дані мов у Node і браузері різних
 * версій, тож рядок сервера міг би не збігтися з першим кадром браузера.
 */
interface Format {
  /** Between groups of three digits. */
  readonly group: string
  /** What a person may type between the groups. */
  readonly groupInput: string
  readonly decimal: string
  /** A date is `25.12.2026`; without it — `2026-12-25`. */
  readonly isDayFirst: boolean
  /** The months as they stand by a year: «грудень 2026». */
  readonly months: readonly string[]
  /** A quarter by its number, 1–4. */
  readonly quarter: (number: number, year: string) => string
}

// Англійська дата — ISO: `12/25` і `25/12` читають по-різному.
const en: Format = {
  group: ",",
  groupInput: ",",
  decimal: ".",
  isDayFirst: false,
  months: [
    ...["January", "February", "March", "April", "May", "June", "July"],
    ...["August", "September", "October", "November", "December"],
  ],
  quarter: (number, year) => `Q${number} ${year}`,
}

// Нерозривний пробіл: число не ділиться між рядками тексту.
const uk: Format = {
  group: "\u00a0",
  groupInput: "\\s",
  decimal: ",",
  isDayFirst: true,
  months: [
    ...["січень", "лютий", "березень", "квітень", "травень", "червень"],
    ...["липень", "серпень", "вересень", "жовтень", "листопад", "грудень"],
  ],
  quarter: (number, year) =>
    `${["I", "II", "III", "IV"][number - 1]} квартал ${year}`,
}

/** Мова без власного формату читає `en`, як і тексти платформи. */
const formatOf = (locale: string): Format => (locale === "uk" ? uk : en)

/** Whether the language writes the day before the year: what a date input reads by. */
export const isDayFirst = ({ locale }: Pick<TextOptions, "locale">): boolean =>
  formatOf(locale).isDayFirst

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const NUMBER = /^(-?)(\d+)(?:\.(\d+))?$/

/** What the text of a value depends on; a catalog attribute fits as it is. */
export type ValueAttribute = Pick<
  CatalogEntryAttribute,
  "type" | "array" | "pair" | "enumValues" | "scale" | "identifier"
>

/** How a logical type is shown and edited in the slice (P4-D spec §5.3). */
export type FieldKind =
  | "text"
  | "longText"
  | "integer"
  | "decimal"
  | "boolean"
  | "date"
  | "dateTime"
  | "enum"
  | "object"
  | "uuid"
  | "unsupported"

/** The {@link FieldKind} of an attribute: an array and a pair have none of their own. */
export function fieldKind(a: ValueAttribute): FieldKind {
  // Масив і пара — до типу: масив `String` не текстове поле.
  if (a.array === true || a.pair !== undefined) return "unsupported"
  switch (a.type) {
    case "String":
      return "text"
    case "Text":
      return "longText"
    case "Integer":
    case "SmallInt":
      return "integer"
    case "BigInt":
    case "Numeric":
      return "decimal"
    case "Boolean":
      return "boolean"
    case "Date":
      return "date"
    case "DateTime":
      return "dateTime"
    case "Ref":
      return a.enumValues === undefined ? "object" : "enum"
    case "UUID":
      return "uuid"
    default:
      return "unsupported"
  }
}

/**
 * The local time of a moment in `zone`; `undefined` — the value is not a
 * moment. A draft holds such a text after a refusal, and it is shown as it is.
 */
export function zonedTimeOf(
  value: unknown,
  zone: string
): ZonedTime | undefined {
  if (typeof value !== "string") return undefined
  try {
    return momentToZonedTime(value, zone)
  } catch (error) {
    if (
      error instanceof ZonedTimeError &&
      error.code === "zoned-time.invalid-moment"
    )
      return undefined
    throw error
  }
}

/**
 * A local time as it is shown: without the fraction of a second and without
 * zero seconds. The value behind the text keeps every digit.
 */
export function shortClock(local: string): string {
  // Відкидання, не округлення: інакше показ пішов би в наступну секунду чи добу.
  return local
    .replace(/(T\d{2}:\d{2}:\d{2})\.\d+$/, "$1")
    .replace(/(T\d{2}:\d{2}):00$/, "$1")
}

/** The text of a calendar date `YYYY-MM-DD`; any other text stays as it is. */
export const dayText = (
  date: string,
  { locale }: Pick<TextOptions, "locale">
): string => dateText(date, formatOf(locale))

/** What one value of a period covers. */
export type PeriodStep = "day" | "month" | "quarter" | "year"

/**
 * The text of a period by its first day `YYYY-MM-DD`: «27.12.2026», «грудень
 * 2026», «IV квартал 2026», «2026». One for a register and a report.
 */
export function periodText(
  start: string,
  step: PeriodStep,
  { locale }: Pick<TextOptions, "locale">
): string {
  const format = formatOf(locale)
  const [, year, month] = DATE.exec(start) ?? []
  if (year === undefined || step === "day") return dateText(start, format)
  if (step === "year") return year
  const number = Number(month)
  return step === "month"
    ? `${format.months[number - 1]} ${year}`
    : format.quarter(Math.ceil(number / 3), year)
}

/** What the `period` of an information register is truncated to. */
export type RegisterStep = PeriodStep | "second"

/**
 * The text of the `period` of a register record, a moment, by the step it is
 * written with; a text that is no moment stays as it is.
 */
export function momentPeriodText(
  moment: string,
  step: RegisterStep,
  options: Pick<TextOptions, "locale"> & { readonly timezone: string }
): string {
  const zoned = zonedTimeOf(moment, options.timezone)
  if (zoned === undefined) return moment
  const [date = "", clock = ""] = zoned.local.split("T")
  return step === "second"
    ? `${dateText(date, formatOf(options.locale))} ${clock.slice(0, 8)}`
    : periodText(date, step, options)
}

function dateText(date: string, format: Format): string {
  const [, year, month, day] = DATE.exec(date) ?? []
  // Недописане чи відхилене значення чернетки показують як є.
  if (year === undefined) return date
  return format.isDayFirst ? `${day}.${month}.${year}` : date
}

/**
 * The text of a number in the interface language. The number is never read as a
 * `number`, so no digit is lost, and its fraction is only filled up to `scale`,
 * never cut. A text that is not a number stays as it is.
 */
export function numberText(
  attribute: ValueAttribute,
  value: unknown,
  { locale }: Pick<TextOptions, "locale">
): string {
  const text = String(value)
  const [, sign, whole, fraction = ""] = NUMBER.exec(text) ?? []
  if (whole === undefined) return text
  const { group, decimal } = formatOf(locale)
  const digits =
    attribute.identifier === true
      ? whole
      : whole.replace(/\B(?=(\d{3})+$)/g, group)
  const filled = fraction.padEnd(attribute.scale ?? 0, "0")
  return `${sign}${digits}${filled === "" ? "" : `${decimal}${filled}`}`
}

/** A part of a text of {@link numberText} without its digit groups. */
export const withoutGroups = (
  part: string,
  { locale }: Pick<TextOptions, "locale">
): string => part.replaceAll(formatOf(locale).group, "")

/**
 * Reads what {@link numberText} writes, and a number with a decimal point, as
 * the digits of the value; `undefined` — the text is not a number of the
 * language.
 */
// Розряди — лише по три цифри й не від нуля: «1,5» і «0,125» англійською —
// десяткова кома, тобто помилка, а не 15 і не 125.
export function parseNumber(
  text: string,
  { locale }: Pick<TextOptions, "locale">
): string | undefined {
  const trimmed = text.trim()
  if (NUMBER.test(trimmed)) return trimmed
  const { groupInput, decimal } = formatOf(locale)
  const written = new RegExp(
    `^(-?)(\\d+|[1-9]\\d{0,2}(?:${groupInput}\\d{3})+)(?:[.${decimal}](\\d+))?$`
  )
  const [, sign, whole, fraction] = written.exec(trimmed) ?? []
  if (whole === undefined) return undefined
  return `${sign}${whole.replace(/\D/g, "")}${fraction === undefined ? "" : `.${fraction}`}`
}

/** What a value says to a person; the words for all but `text` are the host's. */
export type ValueText =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "empty" }
  /** The client catalog does not know the value. */
  | { readonly type: "unknown" }
  /** The interface shows no values of this type. */
  | { readonly type: "notInSlice" }
  /** A key of an object: its text is the presentation of the target. */
  | { readonly type: "object"; readonly key: string }

export interface ValueTextOptions extends TextOptions {
  /** The time zone of the project: `timezone` of the client catalog. */
  readonly timezone: string
  /** `isUnknownValue` of `simetra/data` over the values of the row. */
  readonly unknown?: boolean
}

/**
 * The text of a value in the interface language, one for every place that shows
 * it: the server and the browser give the same string.
 */
export function valueText(
  attribute: ValueAttribute,
  value: unknown,
  options: ValueTextOptions
): ValueText {
  // Першим: «порожньо» чи «не показується» сховали б, що треба оновити сторінку.
  if (options.unknown === true) return { type: "unknown" }
  const kind = fieldKind(attribute)
  if (kind === "unsupported") return { type: "notInSlice" }
  if (value === null || value === undefined) return { type: "empty" }
  const format = formatOf(options.locale)
  const textOf = (): string => {
    switch (kind) {
      case "integer":
      case "decimal":
        return numberText(attribute, value, options)
      case "boolean":
        return resolveText(value === true ? "value.yes" : "value.no", options)
      case "date":
        return dateText(String(value), format)
      case "dateTime": {
        const zoned = zonedTimeOf(value, options.timezone)
        // День без часу — теж значення: момент йому ще поставить сервер.
        if (zoned === undefined) return dateText(String(value), format)
        const [date = "", clock = ""] = shortClock(zoned.local).split("T")
        return `${dateText(date, format)} ${clock}`
      }
      case "enum": {
        const known = attribute.enumValues?.find((v) => v.name === value)
        return localizedText(known?.title, options) ?? String(value)
      }
      default:
        return String(value)
    }
  }
  return kind === "object"
    ? { type: "object", key: String(value) }
    : { type: "text", text: textOf() }
}
