import {
  createElement,
  useId,
  useLayoutEffect,
  useRef,
  type ReactElement,
} from "react"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"

/** The title, the button that keeps everything as it is, the one that acts. */
const TEXTS = {
  exit: ["exit.title", "exit.stay", "exit.leave"],
  discard: ["discard.title", "exit.stay", "discard.confirm"],
  mark: ["mark.title", "mark.stay", "mark.confirm"],
  unmark: ["unmark.title", "unmark.stay", "unmark.confirm"],
} as const satisfies Record<string, readonly MessageKey[]>

const MARKS: ReadonlySet<keyof typeof TEXTS> = new Set(["mark", "unmark"])

/**
 * The question before the card does what cannot be taken back; not exported
 * from `simetra/ui`.
 */
export function QuestionDialog(props: {
  about: keyof typeof TEXTS
  /** What will happen, one sentence each. */
  text: readonly MessageKey[]
  onStay(): void
  onLeave(): void
}): ReactElement {
  const { onStay, onLeave } = props
  const { message } = useTexts()
  const [title, stay, leave] = TEXTS[props.about]
  const id = useId()
  const ref = useRef<HTMLDialogElement>(null)
  // `close()` до того, як React прибере елемент: лише він повертає фокус туди,
  // де той був.
  useLayoutEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  return createElement(
    "dialog",
    {
      ref,
      className: "simetra-dialog",
      "data-region": MARKS.has(props.about) ? "mark-question" : "exit-question",
      "aria-labelledby": `${id}-title`,
      "aria-describedby": `${id}-text`,
      onCancel: onStay,
      // Браузер може закрити вікно й без `cancel` (повторний Esc): перехід не
      // повинен лишитися зупиненим без питання. Подія власного `close()`
      // під повторним відкриттям ефекту — не відповідь.
      onClose: (event: { currentTarget: HTMLDialogElement }) => {
        if (!event.currentTarget.open) onStay()
      },
    },
    createElement(
      "h2",
      { id: `${id}-title`, className: "simetra-dialog__title" },
      message(title)
    ),
    createElement(
      "p",
      { id: `${id}-text`, className: "simetra-dialog__text" },
      props.text.map((key) => message(key)).join(" ")
    ),
    createElement(
      "div",
      { className: "simetra-dialog__actions" },
      createElement(Button, { onClick: onStay }, message(stay)),
      createElement(Button, { onClick: onLeave }, message(leave))
    )
  )
}
