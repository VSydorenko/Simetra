import { z } from "zod"
import { rejectMessageSchema } from "./reject-message"

/** The most problems one refusal carries; the rest is dropped (`problemsTruncated`). */
export const PROBLEMS_MAX = 100

/** A required attribute is empty, and the database does not fill it. */
export const FILL_REQUIRED = "fill.required"

/** An attribute with `requiredOnPost` is empty in a document to post. */
export const FILL_REQUIRED_ON_POST = "fill.required-on-post"

/**
 * The prefixes of the problem codes the platform gives. A code of an
 * application never starts with one of them, so nobody takes its rule for one
 * of the platform.
 */
export const PLATFORM_PROBLEM_PREFIXES = [
  "value.",
  "fill.",
  "choice.",
  "constraint.",
  "storage.",
] as const

/**
 * One reason a write is refused. A refusal lists them all at once
 * (`CommandError.problems`), and a person sees each at its own place.
 */
// Схема не судить зарезервовані префікси: дротом ідуть і коди платформи, а
// код застосунку звіряє T3 там, де знає, хто його дав.
export const problemSchema = z.strictObject({
  /**
   * What is wrong, as a constant: small Latin letters, digits, `.` and `-`, up
   * to 64 characters. It goes to the journal, so it is never built from values.
   * A code of an application has no prefix of `PLATFORM_PROBLEM_PREFIXES`.
   */
  code: z.string().regex(/^[a-z0-9.-]{1,64}$/),
  /**
   * The place in the object of the refusal: an attribute (`contract`), a cell
   * by the position of its line from zero (`lines.2.price`) or a whole tabular
   * section (`lines`). In `fillCheck` the position is that in
   * `candidate.rows("lines")`. Absent when the problem is about the whole object.
   */
  path: z.string().optional(),
  /**
   * The reason in the words of the application, under the rules of the
   * `message` of `ctx.reject`. The platform gives no text.
   */
  message: rejectMessageSchema.optional(),
})

export type Problem = z.infer<typeof problemSchema>
