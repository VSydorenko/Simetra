import type { CommandError } from "simetra/model"
import type { Key, MutationResult, ServerRow } from "../types"

/*
 * Модель запису ядра (план М5a Б, Р-ЖМ-1…Р-ЖМ-4): власний журнал викликів
 * моделі й спроб, які вони дали. `model.test.ts` лише генерує кроки, викликає
 * API ядра й передає сюди факти (виклик, `run`, відповідь сервера, `settled`,
 * дію користувача); очікуване модуль бере зі своїх записів і тексту спеки, а
 * діагностику ядра лише судить.
 */

/** One attempt of a mutation as the model tracks it. */
export interface ModelAttempt {
  id: string
  readonly key: Key
  /** The stored scope of the key at the start; `undefined` — no row. */
  readonly scope: string | null | undefined
  /** The length of the read log when the attempt started. */
  readonly startedAt: number
  /** The core sent its `run` (a closed runtime sends nothing). */
  sent: boolean
  /** Cancelled or dismissed by the model while unsettled. */
  cancelled: boolean
  /** Unsettled at `close` or started after it: never `ok: true`. */
  mustFail: boolean
  /** The key (or its pair) was purged after the start: no row in `settled`. */
  purged: boolean
  /** What the model's server answered: `ok` or the refusal code. */
  answer?: "ok" | CommandError["code"]
  /** The version the server wrote for an `ok` answer of a live attempt. */
  runVersion?: number
  result?: MutationResult
}

/** A mutation in the journal as the model tracks it. */
export interface ModelEntry {
  readonly key: Key
  /** The one field the mutation writes (`title` or `notes`). */
  readonly field: string
  attempt: ModelAttempt
  /** A purge or `removed` erased its fields: no `retry`. */
  erased: boolean
  /** The number of checks before the entry was created. */
  readonly created: number
}

/** What the write model reads from the run it judges. */
export interface WriteModelDeps {
  /** The stored scope of the task key now; `undefined` — no row. */
  readonly storedScope: (key: Key) => string | null | undefined
  /** The length of the fake read log now. */
  readonly logLength: () => number
  /** The runtime is closed. */
  readonly closed: () => boolean
  /** The task row of the fake server at a version (a moment of its clock). */
  readonly serverRow: (key: Key, at: number) => ServerRow | undefined
  /** A violation seen outside a step: the step check fails with it. */
  readonly violation: (message: string) => void
}

export function createWriteModel(deps: WriteModelDeps) {
  // Журнал моделі: мутація ключа, доки її не прибрав успіх, дія чи `close`.
  const journal = new Map<Key, ModelEntry>()
  const attempts: ModelAttempt[] = []
  const attemptById = new Map<string, ModelAttempt>()
  // Спроба, чий `run` порт чекає синхронно під час виклику (старі профілі).
  let sending: ModelAttempt | undefined

  /** Starts tracking an attempt; `sending` links it to the `run` it sends. */
  const begin = (key: Key) => {
    const attempt: ModelAttempt = {
      id: "",
      key,
      scope: deps.storedScope(key),
      startedAt: deps.logLength(),
      sent: false,
      cancelled: false,
      mustFail: deps.closed(),
      purged: false,
    }
    sending = attempt
    return attempt
  }

  /** The attempt the `run` now arriving belongs to (old profiles). */
  const takeSending = () => {
    const attempt = sending
    sending = undefined
    return attempt
  }

  /** Records the mutation a call returned and watches its `settled`. */
  const track = (
    attempt: ModelAttempt,
    mutation: { id: string; settled: Promise<MutationResult> }
  ) => {
    sending = undefined
    attempt.id = mutation.id
    attempts.push(attempt)
    attemptById.set(mutation.id, attempt)
    if (deps.closed() && attempt.sent)
      deps.violation(`${mutation.id}: sent after close`)
    void mutation.settled.then((result) => settled(attempt, result))
  }

  const settled = (attempt: ModelAttempt, result: MutationResult) => {
    attempt.result = result
    const at = `${attempt.key} ${attempt.id}`
    if (result.ok && attempt.mustFail)
      deps.violation(`${at}: settled ok after close`)
    // Скасована спроба нічого не пише й рядків не віддає.
    if (
      result.ok &&
      attempt.cancelled &&
      result.rows.some((r) => r !== undefined)
    )
      deps.violation(`${at}: a cancelled attempt settled with a row`)
    if (result.ok && attempt.purged && result.rows[0] !== undefined)
      deps.violation(`${at}: settled with a row of a key purged in flight`)
    if (!attempt.mustFail && !attempt.cancelled) {
      // Результат — той, що дав сервер моделі, без автоповтору й підміни.
      const answer = result.ok ? "ok" : result.error.code
      if (attempt.answer !== answer)
        deps.violation(
          `${at}: settled ${answer}, the server answered ${String(attempt.answer)}`
        )
    }
    if (result.ok && result.rows[0] !== undefined) {
      const row = result.rows[0]
      const server = deps.serverRow(attempt.key, row.version)
      for (const [field, value] of Object.entries(row.values)) {
        if (!Object.is(server?.values[field], value))
          deps.violation(`${at}: settled ${field} ≠ server at ${row.version}`)
      }
    }
    // Успіх прибирає мутацію з журналу; відмова лишає її (§6.5).
    const entry = journal.get(attempt.key)
    if (result.ok && entry?.attempt === attempt) journal.delete(attempt.key)
  }

  /** The model forgets the `run` link, as after a call that returned nothing. */
  const unsend = () => {
    sending = undefined
  }

  return {
    journal,
    attempts,
    attemptById,
    begin,
    takeSending,
    track,
    unsend,
  }
}
