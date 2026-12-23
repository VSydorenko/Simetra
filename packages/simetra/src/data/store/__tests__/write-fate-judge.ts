import type { CommandError, WriteFate } from "simetra/model"
import type { MutationState } from "../types"
import type { ModelAttempt } from "./journal-model"

/*
 * Суддя долі запису в моделях журналу (`docs/architecture/client-write.md` «Помилки»). Сервер моделі сам
 * записує, що сталося з кожним `run` спроби: чи застосовано запис і чи
 * дійшла відповідь. З цих фактів, а не з поля `fate` помилки клієнта, суддя
 * виводить стан відмови й дію `retry`; клієнтського `fateOf` і таблиці T0 він
 * не читає — оракул не ділить коду зі стороною під судом, тож таблиця нижче
 * літеральна.
 */

// Коди, де той самий вхід може пройти пізніше без іншої дії (склад — журнал «Сервер» §5.3 «Повтор»).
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
 * The core model's server ends a `run` of `attempt` with `error` and records
 * it. `command.unavailable` is the answer that never came — the transport
 * broke, after the write (`applied`) or before it; any other refusal is the
 * server's answer, from a rolled-back transaction or after the commit
 * (`applied`: the answer failed to build). The fate on the wire comes from
 * the recorded fact, so the two never disagree. Returns the error as the
 * client receives it.
 */
export function refusedRun(
  attempt: ModelAttempt | undefined,
  error: CommandError,
  applied = false
): CommandError {
  const fact = { applied, delivered: error.code !== "command.unavailable" }
  note(attempt, fact)
  return { ...error, fate: wireFate(fact) }
}

/** The refusal codes of the model servers' answers. */
export const CODE_OF = {
  forbidden: "command.forbidden",
  busy: "command.busy",
  unavailable: "command.unavailable",
  internal: "command.internal",
} as const

/** The oracle runner's own record of a `run` it ended (the fact its wire fate came from). */
export const heardRun = (attempt: ModelAttempt | undefined, fact: RunFact) =>
  note(attempt, fact)

/** The fate a delivered answer carries, or the client's `unknown` for a lost one. */
export function wireFate(fact: RunFact): WriteFate {
  if (!fact.delivered) return "unknown"
  return fact.applied ? "applied" : "not_applied"
}

/**
 * The fate the client must hold for the refusal of `attempt`: its last
 * `run`'s — `unknown` without an answer, else `applied` or `not_applied`.
 * No `run` at all — a local refusal, nothing sent (`not_applied`); a `run`
 * sent without a recorded fact is a gap of the model, judged `unknown`
 * (never toward `retry`).
 */
export const heldFate = (attempt: ModelAttempt): WriteFate =>
  fateOfRun(facts.get(attempt)?.at(-1), attempt.sent)

/**
 * The fate the client holds after the last `run` of an attempt, from the
 * facts alone — not through {@link wireFate}: a server stub that stamps the
 * wrong fate must not pass with the same mistake in the judge.
 */
function fateOfRun(last: RunFact | undefined, sent: boolean): WriteFate {
  if (last === undefined) return sent ? "unknown" : "not_applied"
  if (!last.delivered) return "unknown"
  return last.applied ? "applied" : "not_applied"
}

/** A `run` of one of `attempts` wrote on the server. */
const appliedIn = (attempts: readonly ModelAttempt[]) =>
  attempts.some((a) => facts.get(a)?.some((f) => f.applied) === true)

/**
 * The state of a refusal (`client-write.md` «Помилки»): a fate other than `not_applied` — `unknown`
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

/** `retry` of a `failed` refusal: nothing written and the code retryable. */
export const judgedRetry = (attempt: ModelAttempt, code: string) =>
  heldFate(attempt) === "not_applied" && RETRYABLE.has(code)

/**
 * {@link heldFate} over the `run`s of the attempt as the oracle runner records
 * them (`undefined` — not answered yet).
 */
export const fateAfter = (runs: readonly (RunFact | undefined)[]): WriteFate =>
  fateOfRun(runs.at(-1), runs.length > 0)

/** {@link judgedRetry} over the same `run`s. */
export const retryAfter = (
  runs: readonly (RunFact | undefined)[],
  code: string
) => fateAfter(runs) === "not_applied" && RETRYABLE.has(code)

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

/** The action fields of a mutation member (`client-data.md` «Стани рядка й правило стабільності», «Дії за станом»). */
export interface JudgedActions {
  readonly retry?: unknown
  readonly cancel?: unknown
  readonly dismiss?: unknown
}

/**
 * The actions a row shows for the mutation of `attempt` (`client-data.md` «Стани рядка й правило стабільності», «Дії за станом»): `retry` —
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
