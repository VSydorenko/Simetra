import type { CommandError } from "simetra/model"
import type { MessageKey } from "simetra/ui/model"

/** `reason` of the refusals only an input gives; the rest is the codec's. */
export const INPUT_REASONS = {
  /** The person has not finished the date, or it is none. */
  unfinished: "date-unfinished",
  /** Every part of the date is there, but there is no such day or time. */
  noSuchDate: "date-nonexistent",
  /** The clock of the zone skipped this local time. */
  nonexistent: "time-nonexistent",
  /** A text was typed into a reference and no row was chosen. */
  notChosen: "ref-not-chosen",
  /** The number breaks a bound its attribute declares. */
  positive: "number-positive",
  nonNegative: "number-non-negative",
  minValue: "number-min",
  maxValue: "number-max",
} as const

export type InputReason = (typeof INPUT_REASONS)[keyof typeof INPUT_REASONS]

const REASON_TEXTS: Readonly<Record<InputReason, MessageKey>> = {
  "date-unfinished": "value.dateUnfinished",
  "date-nonexistent": "value.dateNonexistent",
  "time-nonexistent": "value.timeNonexistent",
  "ref-not-chosen": "ref.notChosen",
  "number-positive": "value.positive",
  "number-non-negative": "value.nonNegative",
  "number-min": "value.minValue",
  "number-max": "value.maxValue",
}

/** The refusal an input gives to its host about the attribute `path`. */
export const inputRefusal = (
  path: string,
  reason: InputReason,
  /** The bound of the number, as the person reads it. */
  bound?: string
): CommandError => ({
  code: "command.invalid",
  reason,
  ...(bound === undefined ? {} : { detail: bound }),
  path,
  pathKind: "attribute",
})

/** The text of a refusal an input gave; `undefined` — it is not one. */
export function inputRefusalText(error: {
  readonly code: string
  readonly reason?: string
}): MessageKey | undefined {
  const { code, reason } = error
  return code === "command.invalid" &&
    reason !== undefined &&
    Object.hasOwn(REASON_TEXTS, reason)
    ? REASON_TEXTS[reason as InputReason]
    : undefined
}
