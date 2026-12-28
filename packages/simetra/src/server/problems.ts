import {
  PLATFORM_PROBLEM_PREFIXES,
  PROBLEMS_MAX,
  REJECT_MESSAGE_MAX,
  isPlainObject,
  problemSchema,
  rejectMessageSchema,
  type CommandError,
  type MetadataRef,
  type ObjectOperation,
  type Problem,
  type Shortage,
} from "simetra/model"

/*
 * Відмова `command.rejected`: одна форма для порожніх реквізитів, `fillCheck`,
 * `ctx.reject` і відмов ядра, яким відоме місце. Місце й слова несе лише
 * `problems`: друга копія нагорі дала б клієнтові два шляхи показу.
 */

/** Повтори того самого місця з тими самими словами людині нічого не додають. */
function distinct(problems: readonly Problem[]): Problem[] {
  const seen = new Set<string>()
  return problems.filter(({ code, path, message }) => {
    const key = JSON.stringify([code, path, message?.uk, message?.en])
    return seen.size !== seen.add(key).size
  })
}

/** Відмова з непорожнім переліком; `reason` — код першої. */
export function rejection(
  { kind, name }: MetadataRef,
  operation: ObjectOperation | undefined,
  problems: readonly Problem[],
  shortage?: Shortage
): CommandError {
  const all = distinct(problems)
  return {
    code: "command.rejected",
    reason: all[0]!.code,
    object: { kind, name },
    ...(operation === undefined ? {} : { operation }),
    ...(shortage === undefined ? {} : { shortage }),
    problems: all.slice(0, PROBLEMS_MAX),
    ...(all.length > PROBLEMS_MAX ? { problemsTruncated: true as const } : {}),
  }
}

/**
 * Відмова фази `ctx.run`: місць немає. Фаза — не команда людини, і форма
 * зовнішнього документа того самого виду поставила б чужу причину біля свого
 * поля.
 */
export function nestedError(error: CommandError): CommandError {
  if (error.problems === undefined) return error
  return {
    ...error,
    problems: distinct(
      error.problems.map(({ code, message }) => ({
        code,
        ...(message === undefined ? {} : { message }),
      }))
    ),
  }
}

/** Чому причину застосунку не можна надіслати; `text` значень не повторює. */
export interface ProblemDefect {
  defect: "code" | "message" | "path"
  text: string
}

// Перевіряється і йде далі одна копія: геттер хука прочитано один раз.
const copy = (value: unknown): unknown =>
  isPlainObject(value) ? { ...value } : value

/** Причина застосунку — перевірена копія. Кидає лише геттер самого входу. */
export function problemOf(raw: {
  code: unknown
  path: unknown
  message: unknown
}): Problem | ProblemDefect {
  const { shape } = problemSchema
  const code = shape.code.safeParse(raw.code)
  if (
    !code.success ||
    PLATFORM_PROBLEM_PREFIXES.some((p) => code.data.startsWith(p))
  )
    return {
      defect: "code",
      text:
        "got a code it cannot send. " +
        "A code is a constant of 1 to 64 characters of a-z 0-9 . - that names the rule and holds no values, " +
        `and the prefixes ${PLATFORM_PROBLEM_PREFIXES.join(" ")} belong to the platform. ` +
        'Name the rule, for example "price-missing".',
    }
  const path = shape.path.safeParse(raw.path)
  if (!path.success)
    return {
      defect: "path",
      text:
        "got a path that is no text. " +
        "The path names an attribute, a cell or a tabular section. " +
        "Pass its name, or omit path when the reason is about the whole object.",
    }
  const message =
    raw.message === undefined
      ? undefined
      : rejectMessageSchema.safeParse(copy(raw.message))
  if (message?.success === false)
    return {
      defect: "message",
      text:
        "got a message it cannot send. " +
        `The message is { uk?, en? } with at least one language, each not blank and at most ${REJECT_MESSAGE_MAX} characters. ` +
        "Shorten the text to one sentence, or omit message.",
    }
  return {
    code: code.data,
    ...(path.data === undefined ? {} : { path: path.data }),
    ...(message === undefined ? {} : { message: message.data }),
  }
}
