import {
  createElement,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react"
import { Field, type FieldControl } from "./field"
import { TextInput } from "./input"

/**
 * The properties of a native `<input>` and the label and the refusal of the
 * field. `id` and the ARIA links belong to the component.
 */
export interface TextFieldProps extends Omit<
  ComponentProps<"input">,
  "className" | "style" | keyof FieldControl
> {
  label: ReactNode
  /** Why the value is refused, under the field; `undefined` — it is not. */
  error?: ReactNode
}

/**
 * A labelled one-line input for a form of the application: a sign-in, a
 * search, a filter. An attribute of an object takes `FieldEditor` instead. It
 * keeps no state and checks nothing itself. There is no `className` or
 * `style`: the theme tokens change the look.
 */
export function TextField({
  label,
  error,
  ...input
}: TextFieldProps): ReactElement {
  return createElement(Field, {
    label,
    error,
    children: (control) => createElement(TextInput, { ...input, ...control }),
  })
}
