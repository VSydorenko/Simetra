import { createElement, type ReactElement } from "react"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../messages"
import { Question } from "../primitives/dialog"

/** The title, the button that keeps everything as it is, the one that acts. */
const TEXTS = {
  exit: ["exit.title", "exit.stay", "exit.leave"],
  discard: ["discard.title", "exit.stay", "discard.confirm"],
  mark: ["mark.title", "mark.stay", "mark.confirm"],
  unmark: ["unmark.title", "unmark.stay", "unmark.confirm"],
  remove: ["remove.title", "remove.stay", "remove.confirm"],
} as const satisfies Record<string, readonly MessageKey[]>

const REGIONS: Partial<Record<keyof typeof TEXTS, string>> = {
  mark: "mark-question",
  unmark: "mark-question",
  remove: "remove-question",
}

/**
 * The question before the card does what cannot be taken back; not exported
 * from `simetra/ui`.
 */
export function QuestionDialog(props: {
  about: keyof typeof TEXTS
  /** Which card asks, when several may ask in a row; for `remove` — what goes. */
  subject?: string
  /** What will happen, one sentence each. */
  text: readonly MessageKey[]
  onStay(this: void): void
  onLeave(this: void): void
}): ReactElement {
  const { message } = useTexts()
  const [title, stay, leave] = TEXTS[props.about]
  return createElement(Question, {
    "data-region": REGIONS[props.about] ?? "exit-question",
    title: message(title),
    subject: props.subject,
    text: props.text.map((key) => message(key)).join(" "),
    stay: message(stay),
    leave: message(leave),
    onStay: props.onStay,
    onLeave: props.onLeave,
  })
}
