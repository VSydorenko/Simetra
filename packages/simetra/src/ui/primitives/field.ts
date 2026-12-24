import { createElement, useId, type ReactElement, type ReactNode } from "react"

/** What ties a control to the label and the refusal of its field. */
export interface FieldControl {
  /** The id a `<label for>` points at. */
  id?: string
  /** The id of the label of a control that `<label for>` must not press. */
  "aria-labelledby"?: string
  /** The id of the element that tells why the value is refused. */
  "aria-describedby"?: string
  "aria-invalid"?: boolean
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
  /**
   * How the label names the control. `"for"` (default) also passes its press
   * on, as a native control expects. `"id"` only names: a press on a `for`
   * label would open the list of a select.
   */
  labelBy?: "for" | "id"
  children: ReactNode | ((control: FieldControl) => ReactNode)
}): ReactElement {
  const { label, error, labelBy = "for", children } = props
  const id = useId()
  const errorId = `${id}-error`
  const labelId = labelIdOf(id)
  const refused = error !== undefined
  const editable = typeof children === "function"
  const byId = editable && labelBy === "id"
  return createElement(
    "div",
    { className: "simetra-field" },
    createElement(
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
    ),
    editable
      ? children({
          id,
          "aria-labelledby": byId ? labelId : undefined,
          "aria-describedby": refused ? errorId : undefined,
          "aria-invalid": refused || undefined,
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
