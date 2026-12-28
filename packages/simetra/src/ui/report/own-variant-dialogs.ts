import { createElement, useId, useState, type ReactElement } from "react"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Dialog, Question } from "../primitives/dialog"
import { TextField } from "../primitives/text-field"
import { RefusalText } from "../refusal"
import type { OwnVariants } from "./own-variants"

/** What the person is asked about their variant: its name, or a decision. */
export function OwnVariantDialogs(props: {
  own: OwnVariants
}): ReactElement | null {
  const { own } = props
  const { question, current, dismiss } = own
  const { message } = useTexts()
  if (question === undefined) return null
  switch (question.about) {
    case "create":
    case "rename":
      return createElement(NameDialog, {
        ...{ key: question.about, own },
        title: message(
          question.about === "create" ? "report.saveAs" : "report.renameOwn"
        ),
        initial: question.about === "create" ? "" : (current?.name ?? ""),
        onName: question.about === "create" ? own.create : own.rename,
      })
    case "remove":
      return createElement(Question, {
        "data-region": "own-variant-remove",
        title: message("report.removeOwn"),
        subject: current?.name,
        text: message("report.removeOwnText"),
        ...{ stay: message("action.cancel"), leave: message("action.delete") },
        ...{ onStay: dismiss, onLeave: own.remove },
      })
    case "conflict":
      return createElement(Question, {
        "data-region": "own-variant-conflict",
        title: message("report.ownConflict"),
        subject: current?.name,
        text: message("report.ownConflictText"),
        stay: message("report.saveAsNew"),
        leave: message("report.openNewer"),
        // Обидві відповіді щось роблять: зі зміною на екрані нічия не пропадає.
        onStay: () => own.ask("create"),
        onLeave() {
          dismiss()
          if (current !== undefined) own.open(current.id, current.name)
        },
      })
  }
}

function NameDialog(props: {
  own: OwnVariants
  title: string
  initial: string
  onName(this: void, name: string): void
}): ReactElement {
  const { own, title, initial, onName } = props
  const { message } = useTexts()
  const [name, setName] = useState(initial)
  const headingId = useId()
  const trimmed = name.trim()
  return createElement(
    Dialog,
    { label: title, onClose: own.dismiss },
    createElement(
      "form",
      {
        className: "simetra-drill",
        "data-region": "own-variant-name",
        "aria-labelledby": headingId,
        onSubmit(event: { preventDefault(): void }) {
          event.preventDefault()
          if (trimmed !== "") onName(trimmed)
        },
      },
      createElement("h2", { id: headingId }, title),
      createElement(TextField, {
        label: message("report.ownName"),
        value: name,
        onChange: (event) => setName(event.target.value),
        autoFocus: true,
        error: own.error && createElement(RefusalText, { error: own.error }),
      }),
      createElement(
        "div",
        { className: "simetra-dialog__actions" },
        createElement(
          Button,
          { type: "button", onClick: own.dismiss },
          message("action.cancel")
        ),
        createElement(
          Button,
          {
            ...{ type: "submit", variant: "primary" },
            disabled: trimmed === "" || own.isBusy,
          },
          message("action.save")
        )
      )
    )
  )
}
