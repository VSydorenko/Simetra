import {
  createElement,
  useId,
  useLayoutEffect,
  useRef,
  type ReactElement,
} from "react"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"

/** The exit question of the card host; not exported from `simetra/ui`. */
export function ExitDialog(props: {
  onStay(): void
  onLeave(): void
}): ReactElement {
  const { onStay, onLeave } = props
  const { message } = useTexts()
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
      "data-region": "exit-question",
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
      message("exit.title")
    ),
    createElement(
      "p",
      { id: `${id}-text`, className: "simetra-dialog__text" },
      message("exit.text")
    ),
    createElement(
      "div",
      { className: "simetra-dialog__actions" },
      createElement(Button, { onClick: onStay }, message("exit.stay")),
      createElement(Button, { onClick: onLeave }, message("exit.leave"))
    )
  )
}
