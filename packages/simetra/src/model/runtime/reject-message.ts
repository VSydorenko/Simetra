import type { z } from "zod"
import {
  localizedStringSchema,
  type LocalizedString,
} from "../schemas/localized-string"

/** The longest text of `ctx.reject` in one language, in UTF-16 code units. */
export const REJECT_MESSAGE_MAX = 500

/**
 * The text an application gives a refusal of `ctx.reject`: one language is
 * enough, and every given one is not blank and at most
 * {@link REJECT_MESSAGE_MAX} long.
 */
export const rejectMessageSchema: z.ZodType<LocalizedString> =
  localizedStringSchema.refine(
    (message) =>
      Object.values(message).every(
        (text) =>
          text === undefined ||
          (text.trim() !== "" && text.length <= REJECT_MESSAGE_MAX)
      ),
    {
      message: `every given language needs a text that is not blank and has at most ${REJECT_MESSAGE_MAX} characters`,
    }
  )
