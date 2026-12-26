import { createElement, useId, type ReactElement, type ReactNode } from "react"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../messages"

/** What ties a control to the label and the refusal of its field. */
export interface FieldControl {
  /** The id a `<label for>` points at. */
  id?: string
  /** The id of the label of a control that `<label for>` must not press. */
  "aria-labelledby"?: string
  /** The id of the element that tells why the value is refused. */
  "aria-describedby"?: string
  "aria-invalid"?: boolean
  /** Without a value nothing is saved. */
  "aria-required"?: boolean
}

/**
 * What the lack of a value stops: the save, or only the posting of a document,
 * whose draft is saved without it.
 */
export type RequiredFor = "save" | "post"

const REQUIRED_TEXTS = {
  save: "field.required",
  post: "field.requiredOnPost",
} as const satisfies Record<RequiredFor, MessageKey>

/** The mark beside a name: a sign for the eye, words for a hint and a screen reader. */
export function RequiredMark(props: {
  id: string
  required: RequiredFor
}): ReactElement {
  const words = useTexts().message(REQUIRED_TEXTS[props.required])
  return createElement(
    "span",
    {
      className: "simetra-field__required",
      title: words,
      "data-required": props.required,
    },
    createElement("span", { "aria-hidden": true }, "*"),
    createElement(
      "span",
      { id: props.id, className: "simetra-hidden-text" },
      words
    )
  )
}

/** The id of the label of the field whose control has `controlId`. */
export function labelIdOf(controlId: string): string {
  return `${controlId}-label`
}

/**
 * A field: the label, the control and the refusal under it. A function child
 * draws the control and spreads what it gets on it, so the label names the
 * control and the refusal describes it. Any other child is a value to read.
 */
export function Field(props: {
  label: ReactNode
  /** The refusal of the value; `undefined` — there is none. */
  error?: ReactNode
  /** Marks an editable field as required, before any refusal. */
  required?: RequiredFor | undefined
  /**
   * How the label names the control. `"for"` (default) also passes its press
   * on, as a native control expects. `"id"` only names: a press on a `for`
   * label would open the list of a select.
   */
  labelBy?: "for" | "id"
  children: ReactNode | ((control: FieldControl) => ReactNode)
}): ReactElement {
  const { label, error, required, labelBy = "for", children } = props
  const id = useId()
  const errorId = `${id}-error`
  const markId = `${id}-required`
  const labelId = labelIdOf(id)
  const refused = error !== undefined
  const editable = typeof children === "function"
  const byId = editable && labelBy === "id"
  const caption = createElement(
    "label",
    {
      className: "simetra-field__label",
      // Підпис має id і тоді, коли називає через `for`: ним називають те,
      // чого `for` не дістає, як-от перелік поля.
      id: editable ? labelId : undefined,
      // Показ значення не є контролом: `for` вів би в нікуди.
      htmlFor: editable && !byId ? id : undefined,
    },
    label
  )
  return createElement(
    "div",
    { className: "simetra-field" },
    required === undefined || !editable
      ? caption
      : createElement(
          "div",
          { className: "simetra-field__caption" },
          caption,
          // Поза підписом: ім'ям поля лишається назва реквізиту.
          createElement(RequiredMark, { id: markId, required })
        ),
    editable
      ? children({
          id,
          "aria-labelledby": byId ? labelId : undefined,
          "aria-describedby":
            [
              ...(refused ? [errorId] : []),
              ...(required === undefined ? [] : [markId]),
            ].join(" ") || undefined,
          "aria-invalid": refused || undefined,
          "aria-required": required === "save" || undefined,
        })
      : children,
    refused
      ? createElement(
          "div",
          { id: errorId, className: "simetra-field__error" },
          error
        )
      : null
  )
}
