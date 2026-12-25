import {
  ZonedTimeError,
  momentToZonedTime,
  type ZonedTime,
} from "simetra/model"
import { useTimeZone } from "../catalog"

/*
 * Дата з часом у поясі проєкту. Момент ↔ місцевий час рахує лише T0; тут —
 * текст для людини й для поля браузера.
 */

/**
 * Місцевий час моменту; `undefined` — значення не є моментом. Такий текст
 * тримає чернетка після відмови поля, і його показують як є.
 */
function zonedTimeOf(value: unknown, zone: string): ZonedTime | undefined {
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

/** `гг:хх[:сс[.f]]` без нульового хвоста: секунди й частки — лише ненульові. */
function shortClock(local: string): string {
  const [clock = "", fraction = ""] = local.split(".")
  const digits = fraction.replace(/0+$/, "")
  if (digits !== "") return `${clock}.${digits}`
  return clock.replace(/(T\d{2}:\d{2}):00$/, "$1")
}

/** The text of a `DateTime` in the time zone of the project: `YYYY-MM-DD hh:mm`. */
export function DateTimeText({ value }: { value: unknown }): string {
  const zone = useTimeZone()
  if (value === null || value === undefined) return ""
  const zoned = zonedTimeOf(value, zone)
  return zoned === undefined
    ? String(value)
    : shortClock(zoned.local).replace("T", " ")
}
