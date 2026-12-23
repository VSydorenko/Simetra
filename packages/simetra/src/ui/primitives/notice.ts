import { CircleAlert, TriangleAlert } from "lucide-react"
import { createElement, type ReactElement, type ReactNode } from "react"
import type { RowView } from "simetra/data/react"
import { CopyCodeButton } from "../refusal"

export type NoticeTone = "neutral" | "warning" | "danger"

// Тон видно не лише кольором: у попередження й відмови різні гліфи.
const GLYPHS = {
  neutral: undefined,
  warning: TriangleAlert,
  danger: CircleAlert,
} satisfies Record<NoticeTone, unknown>

// Стан рядка, зміна якого не збережена, — єдине місце, де він дістає тон: і
// список, і картка беруть його звідси.
const STATE_TONES: Partial<Record<RowView["state"], NoticeTone>> = {
  failed: "danger",
  // Не збій: правки цілі, а рішення за людиною.
  conflict: "warning",
}

/** The tone of a row state whose change is not saved; other states have none. */
export function stateTone(state: RowView["state"]): NoticeTone | undefined {
  return STATE_TONES[state]
}

/** The glyph of a tone, for the band and the state cell of a list alike. */
export function ToneGlyph(props: {
  tone: NoticeTone | undefined
  className: string
}): ReactElement | null {
  const Glyph = props.tone === undefined ? undefined : GLYPHS[props.tone]
  return Glyph === undefined
    ? null
    : createElement(Glyph, {
        className: props.className,
        size: "1em",
        "aria-hidden": true,
      })
}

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
  return createElement(
    "div",
    { className: "simetra-notice", "data-tone": props.tone },
    // Місця дітей сталі: живий регіон у тексті не перестворюється, коли
    // з'являються гліф чи дії.
    createElement(ToneGlyph, {
      tone: props.tone,
      className: "simetra-notice__glyph",
    }),
    createElement("div", { className: "simetra-notice__text" }, props.children),
    props.code === undefined
      ? null
      : createElement(CopyCodeButton, { code: props.code }),
    props.actions
  )
}
