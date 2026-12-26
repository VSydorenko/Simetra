import { recordFlags, type CatalogEntry } from "simetra/model"
import type { MessageKey } from "simetra/ui/model"

/** A state of a record a person must see: its column and the word for it. */
export interface RecordFlag {
  readonly name: string
  readonly word: MessageKey
}

const WORDS: Readonly<Record<string, MessageKey>> = {
  posted: "posting.posted",
  published: "state.published",
  invalid: "state.invalid",
}

/** The flags of the records of `entry` with their words, for a list and a card alike. */
export const flagsOf = (entry: CatalogEntry): readonly RecordFlag[] =>
  recordFlags(entry).flatMap(({ logicalName, attribute }) => {
    const word = WORDS[logicalName]
    return word === undefined ? [] : [{ name: attribute.name, word }]
  })
