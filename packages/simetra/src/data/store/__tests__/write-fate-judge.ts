import type { CommandError, WriteFate } from "simetra/model"
import type { MutationState } from "../types"
import type { ModelAttempt } from "./journal-model"

/*
 * Суддя долі запису в моделях журналу (П4-B §7.3, #880). Сервер моделі сам
 * записує, що сталося з кожним `run` спроби: чи застосовано запис і чи
 * дійшла відповідь. З цих фактів, а не з поля `fate` помилки клієнта, суддя
 * виводить стан відмови й дію `retry`; клієнтського `fateOf` і таблиці T0 він
 * не читає — оракул не ділить коду зі стороною під судом, тож таблиця нижче
 * літеральна.
 */

// Коди, де той самий вхід може пройти пізніше без іншої дії (Р-880-7).
const RETRYABLE: ReadonlySet<string> = new Set([
  "command.unavailable",
  "command.timeout",
  "command.busy",
  "command.retry-exhausted",
  "invitation.rate-limited",
])

/** What the model's server did with one `run`. */
export interface RunFact {
  /** The write stands on the server. */
  readonly applied: boolean
  /** The server's answer reached the client. */
  readonly delivered: boolean
}

const facts = new WeakMap<ModelAttempt, RunFact[]>()

const note = (attempt: ModelAttempt | undefined, fact: RunFact) => {
  if (attempt !== undefined)
    facts.set(attempt, [...(facts.get(attempt) ?? []), fact])
}

/** The model's server answered a `run` of `attempt` with `ok`. */
export const answeredOk = (attempt: ModelAttempt | undefined) =>
  note(attempt, { applied: true, delivered: true })

/**
 * The model's server ends a `run` of `attempt` with `error` and records it.
 * `command.unavailable` is the answer that never came — the transport broke,
 * after the write (`applied`) or before it — so the client holds `unknown`;
 * any other refusal comes from a rolled-back transaction — `not_applied`.
 * Returns the error as the client receives it.
 */
export function refusedRun(
  attempt: ModelAttempt | undefined,
  error: CommandError,
  applied = false
): CommandError {
  const lost = error.code === "command.unavailable"
  note(attempt, { applied, delivered: !lost })
  return { ...error, fate: lost ? "unknown" : "not_applied" }
}

/**
 * The oracle runner's own record of a `run` it ended: `delivered` with the
 * fate it put on the wire, or lost.
 */
export const heardRun = (
  attempt: ModelAttempt | undefined,
  applied: boolean,
  delivered: boolean
) => note(attempt, { applied, delivered })

/**
 * The fate the client must hold for the refusal of `attempt`: its last
 * `run`'s — `unknown` without an answer, else `applied` or `not_applied`; no
 * `run` at all — a local refusal, nothing sent (`not_applied`).
 */
const heldFate = (attempt: ModelAttempt): WriteFate =>
  fateOfRun(facts.get(attempt)?.at(-1))

/** The fate the client holds after the last `run` of an attempt (`undefined` — none sent). */
function fateOfRun(last: RunFact | undefined): WriteFate {
  if (last === undefined) return "not_applied"
  if (!last.delivered) return "unknown"
  return last.applied ? "applied" : "not_applied"
}

/** A `run` of one of `attempts` wrote on the server. */
export const appliedIn = (attempts: readonly ModelAttempt[]) =>
  attempts.some((a) => facts.get(a)?.some((f) => f.applied) === true)

/**
 * The state of a refusal (§7.3): a fate other than `not_applied` — `unknown`
 * (the write may stand, the client has no rows); otherwise by the code.
 */
export const judgedState = (
  attempt: ModelAttempt,
  code: string
): Exclude<MutationState, "pending"> =>
  heldFate(attempt) !== "not_applied"
    ? "unknown"
    : code === "command.conflict"
      ? "conflict"
      : "failed"

/** `retry` of a `failed` refusal: nothing written and the code retryable (Р-880-6). */
export const judgedRetry = (attempt: ModelAttempt, code: string) =>
  retryAfter(facts.get(attempt)?.at(-1), code)

/** The same over the last `run` of the attempt as the oracle runner records it. */
export const retryAfter = (last: RunFact | undefined, code: string) =>
  fateOfRun(last) === "not_applied" && RETRYABLE.has(code)

/**
 * A `retry` offered over a write that stands would write it twice: judged
 * before the state of the refusal, so this is the message a client that
 * ignores the fate gets.
 */
export const retryAfterApplied = (
  attempts: readonly ModelAttempt[],
  offered: boolean
) =>
  offered && appliedIn(attempts)
    ? "retry offered after an applied effect"
    : undefined

/** The message of a `run` sent for a call whose earlier `run` wrote. */
export const RUN_AFTER_APPLIED = "a second run after an applied effect"

/** The action fields of a mutation member (host states spec §5.2). */
export interface JudgedActions {
  readonly retry?: unknown
  readonly cancel?: unknown
  readonly dismiss?: unknown
}

/**
 * The actions a row shows for the mutation of `attempt` (§5.2): `retry` —
 * only `failed` with its fields, nothing written and a retryable code;
 * `dismiss` — only `unknown`; `pending` without `removed` has none;
 * `conflict` — `cancel`. Returns the first wrong action.
 */
export function judgeRowActions(
  shown: { readonly state: MutationState } & JudgedActions,
  row: string,
  erased: boolean,
  attempt: ModelAttempt
): string | undefined {
  const { state } = shown
  const result = attempt.result
  if (shown.retry !== undefined) {
    if (erased) return "retry offered after the fields were erased"
    if (state !== "failed") return `retry offered on ${state}`
    const code = result?.ok === false ? result.error.code : undefined
    if (code === undefined || !judgedRetry(attempt, code))
      return `retry offered for ${String(code)}, ${heldFate(attempt)}`
  }
  if ((shown.dismiss !== undefined) !== (state === "unknown"))
    return `dismiss on ${state}`
  if (state === "pending" && row !== "removed" && shown.cancel !== undefined)
    return "cancel offered on a pending row"
  if (state === "conflict" && shown.cancel === undefined)
    return "conflict without cancel"
  return undefined
}
