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

export interface NoticeProps {
  tone: NoticeTone
  /** The text. A live region or a `role` is the caller's, inside it. */
  children?: ReactNode
  /** The code of a refusal: adds a button that copies it for support. */
  code?: string
  /** The buttons at the end of the band. */
  actions?: ReactNode
}

/**
 * A message band: a refusal, a warning or a remark that belongs to the screen.
 * The refusal of one field goes to `error` of `TextField`. It does not close
 * itself and announces nothing. There is no `className` or `style`: the theme
 * tokens change the look.
 */
export function Notice(props: NoticeProps): ReactElement {
  return NoticeBand(props)
}

/**
 * The band of a place that may have nothing to say yet: without a tone it
 * draws none, and its children keep their places.
 */
export function NoticeBand(
  props: Omit<NoticeProps, "tone"> & { tone: NoticeTone | undefined }
): ReactElement {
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
