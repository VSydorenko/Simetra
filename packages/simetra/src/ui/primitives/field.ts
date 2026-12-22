import { createElement, useId, type ReactElement, type ReactNode } from "react"

/** What ties a control to the label and the refusal of its field. */
export interface FieldControl {
  /** The id a `<label for>` points at. */
  id?: string
  /** The id of the element that tells why the value is refused. */
  "aria-describedby"?: string
  "aria-invalid"?: boolean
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
  children: ReactNode | ((control: FieldControl) => ReactNode)
}): ReactElement {
  const { label, error, children } = props
  const id = useId()
  const errorId = `${id}-error`
  const refused = error !== undefined
  const editable = typeof children === "function"
  return createElement(
    "div",
    { className: "simetra-field" },
    createElement(
      "label",
      {
        className: "simetra-field__label",
        // Показ значення не є контролом: `for` вів би в нікуди.
        htmlFor: editable ? id : undefined,
      },
      label
    ),
    editable
      ? children({
          id,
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
