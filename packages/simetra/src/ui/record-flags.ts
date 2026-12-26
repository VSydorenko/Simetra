import { createElement, type ReactElement } from "react"
import {
  recordFlags,
  type CatalogEntry,
  type RecordFlagName,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "./messages"

/** How a state of a record looks: the word and the tone of the dot before it. */
export interface RecordMark {
  readonly word: MessageKey
  readonly tone: "green" | "amber" | "gray"
}

/** A state of a record a person must see: its column and its look. */
export interface RecordFlag extends RecordMark {
  readonly name: string
  /** The look of a record without the state; absent — nothing is shown. */
  readonly without?: RecordMark
}

/** The look of a record marked for deletion. */
export const DELETION_MARK: RecordMark = {
  word: "state.deletionMarked",
  tone: "amber",
}

const LOOKS: Readonly<Record<RecordFlagName, Omit<RecordFlag, "name">>> = {
  posted: {
    word: "posting.posted",
    tone: "green",
    without: { word: "posting.notPosted", tone: "gray" },
  },
  published: { word: "state.published", tone: "green" },
  invalid: { word: "state.invalid", tone: "gray" },
}

/** The flags of the records of `entry`, for a list and a card alike. */
export const flagsOf = (entry: CatalogEntry): readonly RecordFlag[] =>
  recordFlags(entry).map(({ flag, attribute }) => ({
    name: attribute.name,
    ...LOOKS[flag],
  }))

/** A state of a record in a list: a dot of its tone and the word. */
export function MarkText({ word, tone }: RecordMark): ReactElement {
  const { message } = useTexts()
  return createElement(
    "span",
    { className: "simetra-mark", "data-tone": tone },
    message(word)
  )
}
