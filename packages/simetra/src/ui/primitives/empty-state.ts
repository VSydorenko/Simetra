import { Inbox } from "lucide-react"
import { createElement, type ReactElement, type ReactNode } from "react"

/** The place of content that has nothing to show, with one optional action. */
export function EmptyState(props: {
  title: ReactNode
  children?: ReactNode
  action?: ReactNode
}): ReactElement {
  return createElement(
    "div",
    { className: "simetra-empty" },
    createElement(Inbox, {
      className: "simetra-empty__glyph",
      "aria-hidden": true,
    }),
    createElement("p", { className: "simetra-empty__title" }, props.title),
    props.children,
    props.action
  )
}
