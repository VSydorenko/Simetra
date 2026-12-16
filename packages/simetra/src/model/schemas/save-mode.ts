import { z } from "zod"

/** Save modes of an object card: write on change, or an explicit Save action. */
export const SAVE_MODES = ["autosave", "explicit"] as const

/** Save mode of an object whose kind has no default and which declares none. */
export const DEFAULT_SAVE_MODE = "explicit" satisfies SaveMode

export type SaveMode = (typeof SAVE_MODES)[number]

/**
 * Режим збереження картки об'єкта (спека П2 §5). Поле мають лише види з
 * фактом реєстру `saveMode`: схема не приймає того, чого платформа не читає.
 * Відсутнє поле — типовий режим виду; що це за режим, знає реєстр, а не схема.
 */
export const saveModeSchema = z.enum(SAVE_MODES).meta({
  description:
    "Save mode of the object card: autosave (writes on change) or explicit (a Save action); the kind's default when omitted.",
})
