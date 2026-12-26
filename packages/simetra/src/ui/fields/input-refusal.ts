import type { CommandError } from "simetra/model"
import type { MessageKey } from "simetra/ui/model"

/** `reason` of the refusals only an input gives; the rest is the codec's. */
export const INPUT_REASONS = {
  /** The person has not finished the date: the browser gives no text of it. */
  unfinished: "date-unfinished",
  /** The clock of the zone skipped this local time. */
  nonexistent: "time-nonexistent",
  /** A text was typed into a reference and no row was chosen. */
  notChosen: "ref-not-chosen",
} as const

export type InputReason = (typeof INPUT_REASONS)[keyof typeof INPUT_REASONS]

const REASON_TEXTS: Readonly<Record<InputReason, MessageKey>> = {
  "date-unfinished": "value.dateUnfinished",
  "time-nonexistent": "value.timeNonexistent",
  "ref-not-chosen": "ref.notChosen",
}

/** The refusal an input gives to its host about the attribute `path`. */
export const inputRefusal = (
  path: string,
  reason: InputReason
): CommandError => ({
  code: "command.invalid",
  reason,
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
