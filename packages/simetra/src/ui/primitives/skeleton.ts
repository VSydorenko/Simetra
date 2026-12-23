import { createElement, type ReactElement } from "react"

/**
 * The shape of content that is still being read. Hidden from a screen reader:
 * the host status says the loading text.
 */
export function Skeleton(props: { lines?: number }): ReactElement {
  return createElement(
    "div",
    { className: "simetra-skeleton", "aria-hidden": true },
    Array.from({ length: props.lines ?? 3 }, (_, i) =>
      createElement("span", { key: i, className: "simetra-skeleton__bar" })
    )
  )
}
