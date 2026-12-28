import {
  createElement,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type ComponentProps,
  type KeyboardEvent,
  type ReactElement,
} from "react"
import { isDate, momentToZonedTime, zonedTimeToMoment } from "simetra/model"
import {
  clockToEdit,
  dateInputText,
  dayOfInput,
  readDateInput,
  shortClock,
  withClock,
  withDay,
  zonedTimeOf,
} from "simetra/ui/model"
import { useCalendarSource, useTimeZone } from "../catalog"
import { useTextOptions, useTexts } from "../messages"
import { TextInput } from "../primitives/input"
import { DateCalendar } from "./date-calendar"
import { isEnter } from "./enter-key"
import { INPUT_REASONS, type InputReason } from "./input-refusal"

/*
 * Дата й дата з часом у поясі проєкту. Момент ↔ місцевий час рахує лише T0,
 * запис і читання — `simetra/ui/model`; тут — пам'ять поля й календар.
 */

/** What a date input holds beside its `value`. */
interface Memory {
  /** The last `value` the input did not give itself. */
  readonly given: unknown
  /** What the input gave last; without `text` it shows the text of the value. */
  readonly own?: {
    readonly value: unknown
    readonly text?: string
    /** The text is refused, so it stays as it was typed. */
    readonly refused?: boolean
  }
}

export type DateInputProps = Omit<
  ComponentProps<typeof TextInput>,
  | "type"
  | "value"
  | "onChange"
  | "onBlur"
  | "onKeyDown"
  | "ref"
  | "placeholder"
  | "inputMode"
> & {
  value: unknown
  /**
   * `reason` — the refusal; `value` is then the typed text. `done: true` — the
   * edit is completed at once, by a day of the calendar.
   */
  onChange(value: unknown, reason?: InputReason, done?: boolean): void
  /**
   * What was typed is completed: the person left the input, pressed `Enter` or
   * closed the window of the date and the time.
   */
  onCommit?: ((this: void) => void) | undefined
}

/**
 * The text input of a date in the interface language. What is typed goes to the
 * host at once, a text that is no date with its refusal, so nothing typed is
 * lost; the words of the refusal wait until the person goes on.
 */
export function DateInput({
  withTime,
  note,
  value,
  text,
  read,
  onChange,
  onCommit,
  "aria-invalid": invalid,
  "aria-describedby": describedBy,
  ...input
}: DateInputProps & {
  /** `"optional"` — a day alone is a value of the input too. */
  withTime: boolean | "optional"
  /** Words under the input about its value, part of its description. */
  note?: string | undefined
  /** The text of a value for the input. */
  text(value: unknown): string
  /**
   * The value of a read text of ISO; `given` is {@link Memory.given}. `moved`
   * is the value a chosen day was put into: its clock is not typed anew.
   */
  read(
    local: string,
    given: unknown,
    moved?: unknown
  ): { value: unknown; reason?: InputReason }
}): ReactElement {
  const options = useTextOptions()
  const { message } = useTexts()
  const source = useCalendarSource()
  const element = useRef<HTMLInputElement>(null)
  const hintId = useId()
  const noteId = useId()
  const [memory, setMemory] = useState<Memory>({ given: value })
  /** Людина ще набирає: слова відмови були б уже на першій цифрі. */
  const [typing, setTyping] = useState(false)
  // Вікно повертає фокус у поле: вихід після вибраного дня правки не завершує.
  const open = useRef(false)
  const complete = () => {
    if (!open.current) return
    open.current = false
    onCommit?.()
  }
  // Вимкнене «Зберегти» фокуса з поля не забирає, а людина чекає пояснення.
  useEffect(() => {
    if (!typing) return
    const onPress = ({ target }: Event) => {
      if (element.current?.contains(target as Node) !== true) setTyping(false)
    }
    document.addEventListener("pointerdown", onPress)
    return () => document.removeEventListener("pointerdown", onPress)
  }, [typing])
  // Значення замінили ззовні: набране вже не про нього.
  if (!Object.is(value, memory.own ? memory.own.value : memory.given))
    setMemory({ given: value })
  const shown = memory.own?.text ?? text(value)

  const give = (typed: string, moved?: unknown, done = false) => {
    const answer = (): ReturnType<typeof read> => {
      if (typed.trim() === "") return { value: null }
      const reading = readDateInput(typed, withTime, options)
      switch (reading.kind) {
        case "read":
          return read(reading.local, memory.given, moved)
        case "unfinished":
          return { value: typed, reason: INPUT_REASONS.unfinished }
        case "nonexistent":
          return { value: typed, reason: INPUT_REASONS.noSuchDate }
      }
    }
    const { value: next, reason } = answer()
    setMemory({
      ...memory,
      own: { value: next, text: typed, refused: reason !== undefined },
    })
    setTyping(true)
    open.current = !done
    if (done) onChange(next, reason, true)
    else if (reason === undefined) onChange(next)
    else onChange(next, reason)
  }
  /** Людина пішла з поля: прочитане стає записом мови, решта лишається. */
  const settle = () => {
    setTyping(false)
    setMemory((now) =>
      now.own !== undefined && now.own.refused !== true
        ? { ...now, own: { value: now.own.value } }
        : now
    )
    complete()
  }
  const pick = (day: string) => {
    const next = withTime ? withDay(shown, day, options) : text(day)
    // Часу за людину не ставимо: лишається його дописати.
    const isShort =
      withTime === true &&
      readDateInput(next, true, options).kind === "unfinished"
    // З часом правку завершує закрите вікно: людина ще може змінити час.
    give(isShort ? `${next} ` : next, value, withTime === false)
  }
  const day = message("value.dayHint")
  const hint = withTime ? `${day} ${message("value.clockHint")}` : day
  const control = createElement(TextInput, {
    ...input,
    ref: element,
    type: "text",
    autoComplete: "off",
    inputMode: "numeric",
    placeholder: hint,
    "aria-invalid": typing ? undefined : invalid,
    "aria-describedby": [
      describedBy,
      note === undefined ? undefined : noteId,
      hintId,
    ]
      .filter((id) => id !== undefined)
      .join(" "),
    value: shown,
    onChange: ({ target }: ChangeEvent<HTMLInputElement>) => give(target.value),
    onBlur: settle,
    // Сполучення клавіш зберігає чи веде геть, а `Esc` закриває вікно запису,
    // коли фокус іще в полі.
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.key === "Enter" ||
        event.key === "Escape"
      )
        setTyping(false)
      if (isEnter(event)) complete()
    },
  })
  return createElement(
    "span",
    { className: "simetra-date", "data-typing": typing ? "" : undefined },
    source === undefined
      ? control
      : createElement(DateCalendar, {
          source,
          input: element,
          value: dayOfInput(shown, options),
          typed: shown,
          disabled: input.disabled === true,
          time:
            withTime === false
              ? undefined
              : {
                  value: clockToEdit(shown),
                  onChange: (clock) => {
                    const next = withClock(shown, clock, options)
                    if (next !== undefined) give(next)
                    return next !== undefined
                  },
                  onClose: settle,
                },
          onPick: pick,
          children: control,
        }),
    createElement(
      "span",
      { id: hintId, className: "simetra-hidden-text" },
      source === undefined ? hint : `${hint}. ${message("calendar.key")}`
    ),
    note === undefined
      ? null
      : createElement(
          "span",
          { id: noteId, className: "simetra-date__note" },
          note
        )
  )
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
 * The editor of a `DateTime`: the local time of the project.
 * It names the zone when the browser lives in another one, and the offset when
 * the shown local time happens twice. With `autotime` a day without a time is a
 * value too: the server gives it the time, and the field says so. `autoday` —
 * an empty field also gets the day from the server.
 */
export function DateTimeField({
  value,
  autotime = false,
  autoday = false,
  "aria-describedby": describedBy,
  ...input
}: DateInputProps & {
  autotime?: boolean
  autoday?: boolean
}): ReactElement {
  const { message } = useTexts()
  const zone = useTimeZone()
  const foreign = useForeignBrowser(zone)
  const noteId = useId()
  const note = [foreign ? zone : undefined, repeatedOffset(value, zone)]
    .filter((part) => part !== undefined)
    .join(", ")
  const options = useTextOptions()
  const text = (shown: unknown) => {
    if (shown === null || shown === undefined) return ""
    const zoned = zonedTimeOf(shown, zone)
    // Відмовлений текст — уже місцевий час: моментом його не читають.
    return dateInputText(zoned?.local ?? String(shown), options)
  }
  const read = (local: string, given: unknown, moved?: unknown) => {
    // Лише день: момент йому поставить сервер.
    if (!local.includes("T")) return { value: local }
    const before = zonedTimeOf(given, zone)
    // Той самий показ — той самий момент: зсуву й часток у тексті немає.
    if (before !== undefined && shortClock(before.local) === local)
      return { value: given }
    // Вибраний день лишає час цілим: часток у показаному тексті немає.
    const clock = (text: string) => text.slice(text.indexOf("T"))
    const source = zonedTimeOf(moved, zone)
    const entered =
      source !== undefined && clock(shortClock(source.local)) === clock(local)
        ? local.slice(0, local.indexOf("T")) + clock(source.local)
        : local
    const found = zonedTimeToMoment(entered, zone)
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
        return { value: entered, reason: INPUT_REASONS.nonexistent }
      case "out-of-range":
        // Без зсуву це не момент: такий текст відхиляє кодек.
        return { value: entered }
    }
  }
  return createElement(
    "div",
    { className: "simetra-date-time" },
    createElement(DateInput, {
      ...input,
      withTime: autotime ? "optional" : true,
      note:
        autotime && typeof value === "string" && isDate(value)
          ? message("value.timeAutomatic")
          : autoday && (value === null || value === undefined)
            ? message("value.dateAutomatic")
            : undefined,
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

/** The editor of a `Date`: a day without a time zone. */
export function DateField(props: DateInputProps): ReactElement {
  const options = useTextOptions()
  return createElement(DateInput, {
    ...props,
    withTime: false,
    text: (value) =>
      value === null || value === undefined
        ? ""
        : dateInputText(String(value), options),
    read: (local) => ({ value: local }),
  })
}
