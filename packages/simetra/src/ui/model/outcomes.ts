import type { DataErrorCode, DataStateCode } from "simetra/data"
import {
  FILL_REQUIRED,
  FILL_REQUIRED_ON_POST,
  isAboutAnother,
  type CommandErrorCode,
  type MetadataRef,
  type Problem,
  type WriteFate,
} from "simetra/model"
import type { MessageKey } from "./messages"
import { localizedText, type TextOptions } from "./text"

type OutcomeKey = Extract<MessageKey, `outcome.${string}`>

// Закрита таблиця «код → ключ тексту» (UI-3а, Р-475а-7): новий код без рядка
// не компілюється, гілки «інше» немає. Кілька кодів мають один ключ, коли
// людині немає між ними різниці. Чи можна повторити, таблиця не каже: це
// відповідь ядра (`retry`).
const OUTCOMES = {
  "command.forbidden": "outcome.forbidden",
  "command.conflict": "outcome.conflict",
  "command.invalid": "outcome.invalid",
  "command.constraint": "outcome.constraint",
  "command.context": "outcome.serverFault",
  "command.unauthenticated": "outcome.unauthenticated",
  "command.rejected": "outcome.rejected",
  "command.nested": "outcome.serverFault",
  "command.depth": "outcome.serverFault",
  "command.retry-exhausted": "outcome.tryAgain",
  "command.model-mismatch": "outcome.serverFault",
  "command.read-role-missing": "outcome.serverFault",
  "command.privileged-login": "outcome.serverFault",
  "command.unavailable": "outcome.tryAgain",
  "command.timeout": "outcome.tryAgain",
  "command.busy": "outcome.tryAgain",
  "command.stale-client": "outcome.staleClient",
  "command.internal": "outcome.serverFault",
  "invitation.invalid": "outcome.invitationInvalid",
  "invitation.already-member": "outcome.alreadyMember",
  "invitation.rate-limited": "outcome.rateLimited",
  "invitation.not-pending": "outcome.invitationClosed",
  "principal.not-pending": "outcome.memberNotPending",
  "principal.not-machine": "outcome.accessKey",
  "principal.key-limit": "outcome.accessKey",
  "principal.own-session-key": "outcome.accessKey",
  "principal.invalid-key": "outcome.accessKey",
  "data.full-too-large": "outcome.tooMuchData",
  "data.journal-full": "outcome.journalFull",
  "data.key-busy": "outcome.keyBusy",
  "data.mutation-erased": "outcome.erased",
} as const satisfies Record<CommandErrorCode | DataStateCode, OutcomeKey>

// Доля запису старша за код: запис міг чи мусив відбутися, тож порада коду
// («спробуйте ще раз») дала б дубль.
const FATE_OUTCOMES = {
  unknown: "outcome.fateUnknown",
  applied: "outcome.fateApplied",
} as const satisfies Record<Exclude<WriteFate, "not_applied">, MessageKey>

// Помилка викликача кидається синхронно й у стан не осідає: один рядок на
// всю категорію.
const CALLER_OUTCOME: OutcomeKey = "outcome.appFault"

/**
 * The text of an error: the message key and the `params` for `translate`, so an
 * application can name its own refusal (`ctx.reject`) by `reason`.
 */
export interface ConsequenceText {
  readonly key: MessageKey
  readonly params: Readonly<{ code: string; reason?: string }>
}

/**
 * Narrows a value read from the outside (an answer body, a field of a thrown
 * value) to the closed set of codes a state can hold: anything else is
 * `command.internal`.
 */
export function errorCodeOf(value: unknown): CommandErrorCode | DataStateCode {
  return typeof value === "string" && Object.hasOwn(OUTCOMES, value)
    ? (value as keyof typeof OUTCOMES)
    : "command.internal"
}

// Дві причини розміру того самого коду, у яких ввід не винен: порада коду
// «виправте значення» людині нічого не дала б.
const SIZE_OUTCOMES = new Map<string | undefined, OutcomeKey>([
  ["tabular-too-large", "outcome.tabularTooLarge"],
  ["response-too-large", "outcome.dataTooLarge"],
])

/**
 * The text of a refusal over a size limit, when it is one. The server does not
 * cut the data but refuses, so reading again gives the same.
 */
function sizeOutcome(error: {
  readonly code: string
  readonly reason?: string
}): OutcomeKey | undefined {
  return error.code === "command.invalid"
    ? SIZE_OUTCOMES.get(error.reason)
    : undefined
}

/** Whether the refusal says a tabular section is over `TABULAR_LINES_MAX`. */
export function isTabularTooLarge(error: {
  readonly code: string
  readonly reason?: string
}): boolean {
  return sizeOutcome(error) === "outcome.tabularTooLarge"
}

// Стан запису, у якому дія неможлива, чи правило групи: загальна порада коду
// «виправте значення» не каже, що саме робити.
const STATE_OUTCOMES = new Map<string | undefined, OutcomeKey>([
  ["posted", "outcome.posted"],
  ["not-posted", "outcome.notPosted"],
  ["deletion-marked", "outcome.deletionMarked"],
  ["predefined", "outcome.predefined"],
  ["subordinates-too-many", "outcome.subordinatesTooMany"],
  ["folder.fixed", "outcome.folderFixed"],
  ["folder.parent", "outcome.folderParent"],
  ["folder.lines", "outcome.folderLines"],
  ["folder.attribute", "outcome.folderAttribute"],
])

// Правила платформи, а не застосунку: порада коду «бізнес-правило» хибна.
const PLATFORM_RULE_OUTCOMES = new Map<string | undefined, OutcomeKey>([
  ["choice.mismatch", "outcome.choiceMismatch"],
  [FILL_REQUIRED, "outcome.fillIn"],
  [FILL_REQUIRED_ON_POST, "outcome.fillIn"],
])

function codeOutcome(error: {
  readonly code: CommandErrorCode | DataErrorCode
  readonly reason?: string
  readonly kind?: string
}): OutcomeKey {
  const named =
    sizeOutcome(error) ??
    (error.code === "command.invalid"
      ? STATE_OUTCOMES.get(error.reason)
      : error.code === "command.constraint" && error.kind === "notNull"
        ? "outcome.fillIn"
        : error.code === "command.rejected"
          ? PLATFORM_RULE_OUTCOMES.get(error.reason)
          : // Права бракує не на цей запис, а на підлеглий.
            error.code === "command.forbidden" && error.reason === "subordinate"
            ? "outcome.subordinateForbidden"
            : // Право є, а запису регістра під рукою вже не було.
              error.code === "command.forbidden" && error.reason === "skipped"
              ? "outcome.recordSkipped"
              : undefined)
  if (named !== undefined) return named
  const { code } = error
  // Поза таблицею за типом — лише код викликача; незнайомий рядок із мережі
  // звужує `errorCodeOf`.
  return Object.hasOwn(OUTCOMES, code)
    ? OUTCOMES[code as keyof typeof OUTCOMES]
    : CALLER_OUTCOME
}

/**
 * The message of an error; a text never shows the raw code. The `fate` of a
 * write that is `unknown` or `applied` decides before the code; without it (a
 * read) or with `not_applied` the code decides. `own` is the object of the form
 * that sent the write (its catalog entry fits): a conflict of another object or
 * register then says so instead of «someone else changed this».
 */
export function consequenceText(
  error: {
    readonly code: CommandErrorCode | DataErrorCode
    readonly reason?: string
    /** What kind of data rule a `command.constraint` is about. */
    readonly kind?: string
    readonly fate?: WriteFate
    /** The object or register the refusal is about. */
    readonly object?: MetadataRef
  },
  own?: MetadataRef
): ConsequenceText {
  const { code, reason, fate } = error
  const key =
    fate === undefined || fate === "not_applied"
      ? code === "command.conflict" && isAboutAnother(error.object, own)
        ? "outcome.relatedConflict"
        : codeOutcome(error)
      : FATE_OUTCOMES[fate]
  return {
    key,
    params: { code, ...(reason === undefined ? {} : { reason }) },
  }
}

/**
 * The first reason of a refusal in the words of the application (`message` of
 * `ctx.reject` or `fillCheck`), in the interface language, else in the one
 * there is; `undefined` — it gave none, or the fate of the write is not
 * `not_applied` and matters more.
 */
export function applicationReason(
  error: { readonly code: string; readonly fate?: WriteFate },
  options: Pick<TextOptions, "locale">
): string | undefined {
  if (error.code !== "command.rejected" || error.fate !== "not_applied")
    return undefined
  const [first] = "problems" in error ? (error.problems as Problem[]) : []
  const reason = first?.message
  // Єдина мова причини краща за загальний текст мовою людини.
  return localizedText(reason, options) ?? reason?.uk
}

/**
 * Whether a failed read offers «Retry», alike for a card and a list: an
 * incompatible client (`isStale`) reads nothing, a value it does not know
 * (`command.stale-client`) stays unknown, and data over a size limit reads the
 * same again.
 */
export function offersReadRetry(read: {
  readonly status: string
  readonly error?: { readonly code: string; readonly reason?: string }
  readonly isStale: boolean
}): boolean {
  return (
    read.status === "error" &&
    read.error !== undefined &&
    !read.isStale &&
    read.error.code !== "command.stale-client" &&
    sizeOutcome(read.error) === undefined
  )
}
