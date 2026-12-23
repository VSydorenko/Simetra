import { createElement, type ComponentProps, type ReactElement } from "react"

/**
 * A native checkbox with the role and the look of a switch; without the
 * stylesheet it is an ordinary checkbox.
 */
export function Switch(
  props: Omit<ComponentProps<"input">, "className" | "role" | "type">
): ReactElement {
  return createElement("input", {
    ...props,
    type: "checkbox",
    role: "switch",
    className: "simetra-switch",
  })
}
