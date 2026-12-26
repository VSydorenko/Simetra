import { Ban, CircleCheck, Globe, type LucideIcon } from "lucide-react"
import {
  recordFlags,
  type CatalogEntry,
  type RecordFlagName,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"

/** A state of a record a person must see: its column, the word and the glyph. */
export interface RecordFlag {
  readonly name: string
  readonly word: MessageKey
  readonly glyph: LucideIcon
}

const LOOKS: Readonly<Record<RecordFlagName, Omit<RecordFlag, "name">>> = {
  posted: { word: "posting.posted", glyph: CircleCheck },
  published: { word: "state.published", glyph: Globe },
  invalid: { word: "state.invalid", glyph: Ban },
}

/** The flags of the records of `entry`, for a list and a card alike. */
export const flagsOf = (entry: CatalogEntry): readonly RecordFlag[] =>
  recordFlags(entry).map(({ flag, attribute }) => ({
    name: attribute.name,
    ...LOOKS[flag],
  }))
