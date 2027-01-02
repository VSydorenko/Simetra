import {
  createElement,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from "react"
import {
  NAMED_PERIODS,
  momentToZonedTime,
  periodDates,
  type PeriodDates,
  type PeriodSelection,
} from "simetra/model"
import { useTimeZone } from "../catalog"
import { DateField } from "../fields/date-time"
import { inputRefusalText, type InputReason } from "../fields/input-refusal"
import { valueText, type MessageKey } from "simetra/ui/model"
import { useTextOptions, useTexts } from "../messages"
import { Field, labelIdOf, type FieldControl } from "../primitives/field"
import { Select } from "../primitives/select"

export interface PeriodPickerProps {
  /** The accessible name of the period. */
  readonly label: string
  /** The element with more words about the period, such as a refusal of it. */
  readonly "aria-describedby"?: string | undefined
  readonly value: PeriodSelection
  /**
   * The dates a named period stands for. They show beside the name, so a person
   * sees a wrong day of a wrong clock.
   */
  readonly resolved?: PeriodDates
  /** A date is given when the field is left or on Enter, never on a key. */
  onChange(value: PeriodSelection): void
  readonly disabled?: boolean
  /**
   * `false` while the dates in the fields are not given out: unfinished or
   * reversed, and `why` says which, once it is known.
   */
  onReady?(ready: boolean, why?: MessageKey): void
}

type Bound = "from" | "to"
const BOUNDS: readonly Bound[] = ["from", "to"]
const BOUND_LABELS = { from: "period.start", to: "period.end" } as const

/** Обидві видимі межі: віддаються лише разом. */
interface Draft extends PeriodDates {
  readonly unfinished: Partial<Record<Bound, InputReason>>
  /** Людина дала межі, які ще не віддано. */
  readonly touched: boolean
}

const NO_DATES: PeriodDates = { from: null, to: null }

const draftOf = (value: PeriodSelection, resolved?: PeriodDates): Draft => ({
  ...("named" in value ? (resolved ?? NO_DATES) : value),
  unfinished: {},
  touched: false,
})

const keyOf = (value: PeriodSelection) =>
  "named" in value ? value.named : JSON.stringify([value.from, value.to])

const isReversed = ({ from, to }: PeriodDates) =>
  // Дати одного запису: порядок тексту — порядок днів.
  from !== null && to !== null && from > to

/** Дати періоду текстом; відкрита межа — «…». Не публічний API. */
export function usePeriodText(): (dates: PeriodDates) => string {
  const options = useTextOptions()
  const dayText = (date: string | null) => {
    const day = valueText({ type: "Date" }, date, {
      ...options,
      timezone: "UTC",
    })
    return day.type === "text" ? day.text : "…"
  }
  return ({ from, to }) => `${dayText(from)} – ${dayText(to)}`
}

/**
 * A period as a label tells it apart: `short` leaves the current year out, `full`
 * does not. A named period stands as its dates today, by the clock of the project.
 */
export function usePeriodLabel(): (period: PeriodSelection) => {
  readonly short: string
  readonly full: string
} {
  const datesText = usePeriodText()
  const timezone = useTimeZone()
  return (period) => {
    const now = new Date().toISOString()
    const dates = periodDates(period, timezone, now)
    const full = datesText(dates)
    const year = momentToZonedTime(now, timezone).local.slice(0, 4)
    // Рік стоїть з краю дати, у кожної мови зі свого: разом із ним іде його
    // роздільник.
    const isThisYear = (date: string | null) =>
      date === null || date.startsWith(year)
    return {
      full,
      short:
        isThisYear(dates.from) && isThisYear(dates.to)
          ? full
              .split(" – ")
              .map((day) =>
                day
                  .replace(`${year}-`, "")
                  .replace(new RegExp(`[./ ]${year}$`), "")
              )
              .join(" – ")
          : full,
    }
  }
}

/**
 * The choice of a period: a name, or two dates with both days included; an empty
 * date is an open bound. It gives dates and names, never moments: what day a
 * name stands for depends on the time zone of the project, so the host tells it
 * with `resolved`.
 */
export function PeriodPicker(props: PeriodPickerProps): ReactElement {
  const { value, resolved, disabled } = props
  const { message } = useTexts()
  const datesText = usePeriodText()
  const id = useId()
  const [given, setGiven] = useState(keyOf(value))
  /** Людина вибрала «Дати», а першої дати ще не дала. */
  const [dates, setDates] = useState(!("named" in value))
  const [draft, setDraft] = useState(() => draftOf(value, resolved))
  const [reversed, setReversed] = useState(false)
  // Подія виходу з поля йде тим самим ходом, що й остання зміна дати, раніше за
  // рендер: межі читаються звідси, а не зі стану.
  const latest = useRef(draft)
  // Не в рендері: рендер, який React відкинув, забрав би набране.
  useLayoutEffect(() => {
    latest.current = draft
  }, [draft])
  const keep = (next: Draft) => {
    latest.current = next
    setDraft(next)
  }
  // Лише інше значення: рівний об'єкт нового рендеру набраного не чіпає.
  if (keyOf(value) !== given) {
    setGiven(keyOf(value))
    setDates(!("named" in value))
    setReversed(false)
    setDraft(draftOf(value, resolved))
  }

  const commit = () => {
    const { from, to, unfinished, touched } = latest.current
    if (!touched || BOUNDS.some((bound) => unfinished[bound] !== undefined))
      return
    const wrong = isReversed({ from, to })
    setReversed(wrong)
    if (wrong) return
    keep({ ...latest.current, touched: false })
    if (keyOf({ from, to }) !== keyOf(value)) props.onChange({ from, to })
  }

  const choose = (name: string | null) => {
    const named = NAMED_PERIODS.find((period) => period === name)
    setReversed(false)
    if (named !== undefined) {
      setDates(false)
      if (keyOf(value) !== named) props.onChange({ named })
      return
    }
    setDates(true)
    const next = draftOf(value, resolved)
    keep(next)
    // Ті самі дні, лише датами. Без них порожні межі означали б «за весь час»,
    // тож період міняє вже перша дата.
    if ("named" in value && resolved !== undefined)
      props.onChange({ from: resolved.from, to: resolved.to })
  }

  const ready = !dates || !draft.touched
  const refusalOf = (name: Bound) => {
    const reason = draft.unfinished[name]
    return reason === undefined
      ? undefined
      : inputRefusalText({ code: "command.invalid", reason })
  }
  const why = ready
    ? undefined
    : reversed
      ? "value.periodReversed"
      : (refusalOf("from") ?? refusalOf("to"))
  const { onReady } = props
  useLayoutEffect(() => onReady?.(ready, why), [onReady, ready, why])

  const errorId = `${id}-error`
  const bound = (name: Bound) => {
    const refusal = refusalOf(name)
    return createElement(Field, {
      key: name,
      label: message(BOUND_LABELS[name]),
      ...(refusal === undefined ? {} : { error: message(refusal) }),
      children: (control: FieldControl) =>
        createElement(DateField, {
          ...control,
          ...(reversed
            ? { "aria-invalid": true, "aria-describedby": errorId }
            : {}),
          disabled,
          value: draft[name],
          onChange: (next, unfinished) => {
            // Попередня відмова була про інші межі.
            setReversed(false)
            const rest = { ...latest.current.unfinished }
            delete rest[name]
            keep({
              ...latest.current,
              [name]: next === null ? null : String(next),
              unfinished:
                unfinished === undefined
                  ? rest
                  : { ...rest, [name]: unfinished },
              touched: true,
            })
          },
        }),
    })
  }

  return createElement(
    "div",
    {
      role: "group",
      "aria-label": props.label,
      "aria-describedby": props["aria-describedby"],
      className: "simetra-period",
    },
    createElement(Field, {
      label: props.label,
      labelBy: "id",
      children: (control: FieldControl) =>
        createElement(Select, {
          ...control,
          "aria-labelledby": labelIdOf(control.id!),
          options: NAMED_PERIODS.map((name) => ({
            value: name,
            label: message(`period.${name}`),
          })),
          value: dates || !("named" in value) ? null : value.named,
          emptyLabel: message("period.dates"),
          onChange: choose,
          ...(disabled === undefined ? {} : { disabled }),
        }),
    }),
    dates
      ? createElement(
          "div",
          {
            className: "simetra-period__dates",
            onBlur: commit,
            onKeyDown: (event: KeyboardEvent) => {
              if (event.key === "Enter") commit()
            },
          },
          BOUNDS.map(bound)
        )
      : resolved === undefined
        ? null
        : createElement(
            "span",
            { className: "simetra-period__resolved" },
            datesText(resolved)
          ),
    // Регіон стоїть завжди: диктор каже зміну наявного, а не новий.
    createElement(
      "div",
      { id: errorId, role: "status", className: "simetra-period__error" },
      dates && reversed ? message("value.periodReversed") : null
    )
  )
}
