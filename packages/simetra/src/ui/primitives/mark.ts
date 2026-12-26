import { createElement, type ReactElement, type ReactNode } from "react"
import type { EnumValue } from "simetra/model"

/** What a mark means: the words of the metadata, for the platform's own states too. */
export type Tone = NonNullable<EnumValue["tone"]>

/**
 * A dot of the tone before a word. The dot is drawn by the styles, so a screen
 * reader gets the word alone; the word never takes the color.
 */
export function Mark(props: {
  tone: Tone
  children?: ReactNode
}): ReactElement {
  return createElement(
    "span",
    { className: "simetra-mark", "data-tone": props.tone },
    props.children
  )
}
