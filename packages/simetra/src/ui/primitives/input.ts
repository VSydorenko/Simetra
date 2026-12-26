import { createElement, type ComponentProps, type ReactElement } from "react"

/**
 * A native text, date or date-time input with the look of a control. `numeric`
 * puts the value at the end of the field with digits of one width.
 */
export function TextInput({
  numeric,
  ...props
}: Omit<ComponentProps<"input">, "className"> & {
  numeric?: boolean
}): ReactElement {
  return createElement("input", {
    type: "text",
    ...props,
    className: "simetra-input",
    "data-numeric": numeric || undefined,
  })
}

/**
 * A native multi-line input with the look of a control. `inRow` keeps it as low
 * as a row of a table of lines until it has the focus.
 */
export function TextArea({
  inRow,
  ...props
}: Omit<ComponentProps<"textarea">, "className"> & {
  inRow?: boolean
}): ReactElement {
  return createElement("textarea", {
    ...props,
    "data-in-row": inRow ? "" : undefined,
    className: "simetra-input simetra-input--multiline",
  })
}
