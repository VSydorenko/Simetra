import { CircleAlert, TriangleAlert } from "lucide-react"
import { createElement, type ReactElement, type ReactNode } from "react"
import { CopyCodeButton } from "../refusal"

export type NoticeTone = "neutral" | "warning" | "danger"

// Тон видно не лише кольором: у попередження й відмови різні гліфи.
const GLYPHS = {
  neutral: undefined,
  warning: TriangleAlert,
  danger: CircleAlert,
} satisfies Record<NoticeTone, unknown>

/**
 * A message band: the text, the code to copy and the actions.
 */
export function Notice(props: {
  /** `undefined` draws no band: a place that has nothing to say yet. */
  tone: NoticeTone | undefined
  children?: ReactNode
  code?: string
  actions?: ReactNode
}): ReactElement {
  const Glyph = props.tone === undefined ? undefined : GLYPHS[props.tone]
  return createElement(
    "div",
    { className: "simetra-notice", "data-tone": props.tone },
    // Місця дітей сталі: живий регіон у тексті не перестворюється, коли
    // з'являються гліф чи дії.
    Glyph === undefined
      ? null
      : createElement(Glyph, {
          className: "simetra-notice__glyph",
          size: "1em",
          "aria-hidden": true,
        }),
    createElement("div", { className: "simetra-notice__text" }, props.children),
    props.code === undefined
      ? null
      : createElement(CopyCodeButton, { code: props.code }),
    props.actions
  )
}
