import {
  createElement,
  useId,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type ComponentProps,
  type FocusEvent,
  type KeyboardEvent,
  type ReactElement,
} from "react"
import {
  ZonedTimeError,
  momentToZonedTime,
  zonedTimeToMoment,
  type ZonedTime,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useTimeZone } from "../catalog"
import { TextInput } from "../primitives/input"

/*
 * Дата й дата з часом у поясі проєкту. Момент ↔ місцевий час рахує лише T0;
 * тут — текст для людини й для поля браузера та пам'ять поля.
 */

/** `reason` of the refusals only a date input gives; the rest is the codec's. */
export const DATE_REASONS = {
  /** The person has not finished the date: the browser gives no text of it. */
  unfinished: "date-unfinished",
  /** The clock of the zone skipped this local time. */
  nonexistent: "time-nonexistent",
} as const

export type DateReason = (typeof DATE_REASONS)[keyof typeof DATE_REASONS]

const REASON_TEXTS: Readonly<Record<DateReason, MessageKey>> = {
  "date-unfinished": "value.dateUnfinished",
  "time-nonexistent": "value.timeNonexistent",
}

/** The text of a refusal a date input gave; `undefined` — it is not one. */
export function dateRefusalText(error: {
  readonly code: string
  readonly reason?: string
}): MessageKey | undefined {
  const { code, reason } = error
  return code === "command.invalid" &&
    reason !== undefined &&
    Object.hasOwn(REASON_TEXTS, reason)
    ? REASON_TEXTS[reason as DateReason]
    : undefined
}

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

// Браузер веде частку секунди в мілісекундах: довший запис лишив би поле
// порожнім. Мікросекунди тримає пам'ять поля.
const inputText = (local: string) =>
  shortClock(local.replace(/(\.\d{3})\d+$/, "$1"))

/** What a date input holds beside its `value`. */
interface Memory {
  /** The last `value` the input did not give itself. */
  readonly given: unknown
  /** What the input gave last: its value and the text it stands for. */
  readonly own?: {
    readonly value: unknown
    readonly text: string
    readonly unfinished: boolean
  }
  /** The host showed a refusal of the field. */
  readonly refused: boolean
  /** A new number is a new DOM element: see {@link DateInput}. */
  readonly mount: number
}

export type DateInputProps = Omit<
  ComponentProps<typeof TextInput>,
  "type" | "value" | "onChange" | "onBlur" | "onKeyDown" | "onKeyUp" | "step"
> & {
  value: unknown
  /** `reason` — the refusal; `value` is then what the draft keeps. */
  onChange(value: unknown, reason?: DateReason): void
}

/**
 * Рідне поле дати, яке не губить недописаного. Недописану дату браузер віддає
 * як `""` з `badInput`, тобто так само, як стерту: `null` замість відмови стер
 * би збережене. Доки дату дописують, поле тримає `""` і не чіпає набраного:
 * повернене значення затерло б його.
 */
export function DateInput({
  type,
  value,
  text,
  read,
  onChange,
  ...input
}: DateInputProps & {
  type: "date" | "datetime-local"
  /** The text of a value for the input. */
  text(value: unknown): string
  /** The value of a finished text; `given` is {@link Memory.given}. */
  read(text: string, given: unknown): { value: unknown; reason?: DateReason }
}): ReactElement {
  const refused = input["aria-invalid"] === true
  const [memory, setMemory] = useState<Memory>({
    given: value,
    refused,
    mount: 0,
  })
  const { own } = memory
  const unfinished = own?.unfinished === true
  // Недописане тримає значення, яке було: «Скасувати» його не міняє, і про
  // скидання каже лише зникла відмова.
  const dropped = unfinished && memory.refused && !refused
  if (
    dropped ||
    !Object.is(value, own === undefined ? memory.given : own.value)
  )
    // Порожнє значення не стирає в WebKit набраних частин: стирає новий елемент.
    setMemory({
      given: value,
      refused,
      mount: memory.mount + (unfinished ? 1 : 0),
    })
  else if (refused !== memory.refused) setMemory({ ...memory, refused })

  const give = (next: string, isUnfinished: boolean) => {
    const answer: ReturnType<typeof read> = isUnfinished
      ? { value, reason: DATE_REASONS.unfinished }
      : next === ""
        ? { value: null }
        : read(next, memory.given)
    setMemory({
      ...memory,
      own: { value: answer.value, text: next, unfinished: isUnfinished },
    })
    if (answer.reason === undefined) onChange(answer.value)
    else onChange(answer.value, answer.reason)
  }
  // Доки `value` лишається `""`, браузер події зміни не дає: ні коли порожнє
  // поле дописують частково, ні коли стирають останню частину недописаного.
  const settle = ({ value: next, validity }: HTMLInputElement) => {
    if (next === "" && validity.badInput !== unfinished)
      give(next, validity.badInput)
  }
  return createElement(TextInput, {
    ...input,
    key: memory.mount,
    type,
    // Секунди не губляться: `step` за замовчуванням ховав би їх у списку.
    ...(type === "datetime-local" ? { step: "any" } : {}),
    value: own === undefined ? text(value) : own.text,
    onChange: ({ target }: ChangeEvent<HTMLInputElement>) =>
      give(target.value, target.value === "" && target.validity.badInput),
    onBlur: ({ currentTarget }: FocusEvent<HTMLInputElement>) =>
      settle(currentTarget),
    // Сполучення клавіш зберігає чи веде геть, коли фокус іще в полі.
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.key === "Enter"
      )
        settle(event.currentTarget)
    },
    // Стерту всю дату видно одразу, доки фокус у полі: інакше відмова тримала б
    // «Зберегти» вимкненим. Лише для недописаного, бо інакше відмову давала б
    // уже перша цифра.
    onKeyUp: (event: KeyboardEvent<HTMLInputElement>) => {
      if (unfinished) settle(event.currentTarget)
    },
  })
}

/** `UTC+3`, `UTC-3:30`; секунди має лише старий місцевий час. */
function offsetText(seconds: number): string {
  const rest = Math.abs(seconds)
  const pad = (n: number) => String(n).padStart(2, "0")
  const [h, m, s] = [
    Math.floor(rest / 3600),
    Math.floor(rest / 60) % 60,
    rest % 60,
  ]
  return (
    `UTC${seconds < 0 ? "-" : "+"}${h}` +
    (m === 0 && s === 0 ? "" : `:${pad(m)}`) +
    (s === 0 ? "" : `:${pad(s)}`)
  )
}

/** Зсув моменту, чий місцевий час настає двічі: інакше два записи однакові. */
function repeatedOffset(value: unknown, zone: string): string | undefined {
  const zoned = zonedTimeOf(value, zone)
  return zoned !== undefined &&
    zonedTimeToMoment(zoned.local, zone).kind === "repeated"
    ? offsetText(zoned.offsetSeconds)
    : undefined
}

interface TemporalZone {
  equals(other: TemporalZone): boolean
}
interface WithTemporal {
  // Типів `Temporal` у складі TypeScript ще немає.
  Temporal?: {
    ZonedDateTime: new (nanoseconds: bigint, zone: string) => TemporalZone
  }
}

/**
 * Чи два імені — один пояс. Рушій без `Temporal` зводить імена до одного
 * (`Europe/Kyiv` → `Europe/Kiev`), рушій із ним може лишати їх як є, і тоді
 * рівність імен знає `Temporal`.
 */
function isSameZone(browser: string, project: string): boolean {
  const resolved = (timeZone: string) =>
    new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone
  // Пояс проєкту — першим і без перехоплення: невідомий рушію — помилка.
  const expected = resolved(project)
  try {
    if (resolved(browser) === expected) return true
  } catch (error) {
    // Браузер, що не знає свого поясу, називає `Etc/Unknown`, і сам рушій це
    // ім'я відхиляє: пояс тоді інший.
    if (error instanceof RangeError) return false
    throw error
  }
  const { Temporal } = globalThis as WithTemporal
  if (Temporal === undefined) return false
  const { ZonedDateTime } = Temporal
  return new ZonedDateTime(0n, browser).equals(new ZonedDateTime(0n, project))
}

const never = () => () => {}

/** Чи пояс браузера інший; сервер і кадр гідратації кажуть «ні». */
const useForeignBrowser = (zone: string): boolean =>
  useSyncExternalStore(
    never,
    () =>
      !isSameZone(new Intl.DateTimeFormat().resolvedOptions().timeZone, zone),
    () => false
  )

/**
 * The editor of a `DateTime`: a native input over the local time of the project.
 * It names the zone when the browser lives in another one, and the offset when
 * the shown local time happens twice.
 */
export function DateTimeField({
  value,
  "aria-describedby": describedBy,
  ...input
}: DateInputProps): ReactElement {
  const zone = useTimeZone()
  const foreign = useForeignBrowser(zone)
  const noteId = useId()
  const note = [foreign ? zone : undefined, repeatedOffset(value, zone)]
    .filter((part) => part !== undefined)
    .join(", ")
  const text = (shown: unknown) => {
    if (shown === null || shown === undefined) return ""
    const zoned = zonedTimeOf(shown, zone)
    // Відмовлений текст — уже місцевий час: моментом його не читають.
    return inputText(zoned === undefined ? String(shown) : zoned.local)
  }
  const read = (local: string, given: unknown) => {
    const before = zonedTimeOf(given, zone)
    // Той самий показ — той самий момент: поле не бачить мікросекунд і зсуву.
    if (before !== undefined && inputText(before.local) === inputText(local))
      return { value: given }
    const found = zonedTimeToMoment(local, zone)
    switch (found.kind) {
      case "single":
        return { value: found.moment }
      case "repeated":
        // Правка лишає зсув запису, доки він чинний для нового часу.
        return {
          value:
            momentToZonedTime(found.later, zone).offsetSeconds ===
            before?.offsetSeconds
              ? found.later
              : found.moment,
        }
      case "nonexistent":
        return { value: local, reason: DATE_REASONS.nonexistent }
      case "out-of-range":
        // Без зсуву це не момент: такий текст відхиляє кодек.
        return { value: local }
    }
  }
  return createElement(
    "div",
    { className: "simetra-date-time" },
    createElement(DateInput, {
      ...input,
      type: "datetime-local",
      value,
      text,
      read,
      "aria-describedby":
        [describedBy, note === "" ? undefined : noteId]
          .filter((id) => id !== undefined)
          .join(" ") || undefined,
    }),
    note === ""
      ? null
      : createElement(
          "span",
          { id: noteId, className: "simetra-date-time__zone" },
          note
        )
  )
}

const dateText = (value: unknown) =>
  value === null || value === undefined ? "" : String(value)

/** The editor of a `Date`: a day without a time zone. */
export const DateField = (props: DateInputProps): ReactElement =>
  createElement(DateInput, {
    ...props,
    type: "date",
    text: dateText,
    read: (text) => ({ value: text }),
  })
