import { createElement, useId, useState, type ReactElement } from "react"
import { isDate } from "simetra/model"
import { DateField } from "../fields/date-time"
import { useTexts } from "../messages"
import { Select } from "../primitives/select"

/**
 * «All records» or «In force on» a date. It stands where a list has its
 * search. The date goes out when the person completes it, not with each digit.
 */
export function SliceSwitch(props: {
  /** The date in force; `undefined` — all records. */
  date: string | undefined
  /** `"today"` follows the day; a date the person typed stays. */
  onChange(at: string | undefined): void
}): ReactElement {
  const { date, onChange } = props
  const { message } = useTexts()
  const labelId = useId()
  return createElement(
    "div",
    { className: "simetra-slice", "data-region": "slice" },
    createElement(
      "span",
      { id: labelId, className: "simetra-hidden-text" },
      message("register.records")
    ),
    createElement(Select, {
      "data-field": "slice",
      "aria-labelledby": labelId,
      options: [
        { value: "all", label: message("register.all") },
        { value: "slice", label: message("register.inForce") },
      ],
      value: date === undefined ? "all" : "slice",
      onChange: (next) => onChange(next === "slice" ? "today" : undefined),
    }),
    date === undefined ? null : createElement(SliceDate, { date, onChange })
  )
}

function SliceDate(props: {
  date: string
  onChange(at: string): void
}): ReactElement {
  const { date, onChange } = props
  const { message } = useTexts()
  const [draft, setDraft] = useState<unknown>(date)
  const [known, setKnown] = useState(date)
  // Інша дата в адресі: недописане до неї не стосується. Поле те саме, тож
  // фокус після `Enter` лишається в ньому.
  if (date !== known) {
    setKnown(date)
    setDraft(date)
  }
  const give = (value: unknown) => {
    if (typeof value !== "string" || !isDate(value)) {
      // Стерте поле — не «без дати»: діє попередня, її й видно.
      if (value === null) setDraft(date)
      return
    }
    if (value !== date) onChange(value)
  }
  return createElement(DateField, {
    "aria-label": message("register.date"),
    value: draft,
    onChange: (value, reason, done) => {
      setDraft(value)
      if (reason === undefined && done === true) give(value)
    },
    onCommit: () => give(draft),
  })
}
