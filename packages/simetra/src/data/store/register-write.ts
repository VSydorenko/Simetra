import type { CatalogEntryRegister, CommandError } from "simetra/model"
import { DataError, what } from "../errors"
import { bareRefusal } from "./bare-refusal"
import { closedError, closedMutation, nextMutationId } from "./closed-mutation"
import { registerPackage } from "./command-package"
import {
  outside,
  outsideStatus,
  recordAction,
  recordExit,
  trackedMutation,
  type Outside,
} from "./mutation-status"
import type { CoreRunResult, StoreSource } from "./source"
import { NO_WRITE_FACTS, admitWrite } from "./sync/write-admission"
import type {
  ClosedError,
  CloseReason,
  CoreLogEntry,
  Mutation,
  MutationResult,
  MutationStatus,
  ObjectName,
  RegisterWriteOperation,
} from "./types"
import { fateAtClose, fateOf, notSent, type SendTrace } from "./write-fate"

/*
 * Запис регістра з клієнта (`docs/superpowers/specs/2026-12-22-register-record-write-design.md`
 * §5.5). Запис регістра не має ні id, ні версії, тож журнал рядків, черга ключа
 * й оптимізм його не беруть: тут лише спроба в польоті, її осідання й закриття.
 * Набраного модуль не тримає — його тримає форма, тож «Повторити» немає.
 */

/** Відмова, яка чекає людини. */
type RefusedState = "conflict" | "failed" | "unknown"

type Refusal = Extract<MutationStatus, { state: RefusedState }>

interface Attempt {
  readonly id: string
  readonly outside: Outside
  readonly trace: { -readonly [K in keyof SendTrace]: SendTrace[K] }
  readonly resolve: (result: MutationResult) => void
  result: MutationResult | undefined
  /** Відмова з діями; доки її не закрили, вона стала. */
  refusal: Refusal | undefined
}

export interface RegisterWrites {
  write(
    register: ObjectName,
    operations: readonly RegisterWriteOperation[]
  ): Mutation
  /** Settles every attempt in flight; a later answer changes nothing. */
  close(reason: CloseReason): void
}

/** Доля раніше за код: запис, що міг дійти, не «конфлікт» і не «відмова». */
const stateOf = (error: CommandError): RefusedState =>
  fateOf(error) !== "not_applied"
    ? "unknown"
    : error.code === "command.conflict"
      ? "conflict"
      : "failed"

export function createRegisterWrites(deps: {
  readonly source: Pick<StoreSource, "run">
  readonly entryOf: (register: ObjectName) => CatalogEntryRegister | undefined
  readonly closed: () => CloseReason | undefined
  readonly isStale: (register: ObjectName) => boolean
  /** A server refusal `stale-client`; called outside any `commit`. */
  readonly staleClient: (register: ObjectName) => void
  /**
   * Puts «composition not confirmed» on every view of the register and starts
   * the reads of the visible ones, before it returns.
   */
  readonly reread: (register: ObjectName) => void
  readonly log: (entry: CoreLogEntry) => void
}): RegisterWrites {
  const unsettled = new Set<Attempt>()
  const listeners = new Set<() => void>()
  let closedBy: CloseReason | undefined

  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (error) {
        deps.log({ kind: "listener-failed", error })
      }
    }
  }

  const closeErrorOf = (
    attempt: Attempt,
    reason: CloseReason
  ): ClosedError => ({
    ...closedError(reason),
    fate: fateAtClose(attempt.trace),
  })

  /**
   * Відмова більше не чекає людини: стан лишає від неї код і долю, бо текст і
   * шляхи описують набране (`client-write.md` «Відмова стирається разом із
   * вмістом»). Розв'язаний `settled` тримає свій результат цілим.
   */
  function strip(attempt: Attempt, { error }: Refusal) {
    attempt.result = Object.freeze({ ok: false, error: bareRefusal(error) })
    attempt.refusal = undefined
  }

  function statusOf(attempt: Attempt): MutationStatus {
    if (attempt.refusal !== undefined) {
      if (closedBy === undefined) return attempt.refusal
      // Закриття гасить і відмову, що чекала людини. Реєстру таких відмов
      // модуль не тримає: стан читають звідси, тож вихід записано тут.
      recordExit(attempt.outside, {
        state: "dropped",
        error: closeErrorOf(attempt, closedBy),
      })
      strip(attempt, attempt.refusal)
    }
    return outsideStatus(attempt.outside, attempt.result, notify)
  }

  /** Дія людини над відмовою; дія зі старого знімка нічого не міняє. */
  const act = (attempt: Attempt) => (): boolean => {
    if (closedBy !== undefined || attempt.refusal === undefined) return false
    strip(attempt, attempt.refusal)
    recordAction(attempt.outside)
    notify()
    return true
  }

  function refusalOf(attempt: Attempt, error: CommandError): Refusal {
    const base = { id: attempt.id, error }
    const state = stateOf(error)
    // «Повторити» й «Перезаписати» немає: значень модуль не тримає, а базу
    // нового запису дає лише форма з перечитаного вигляду.
    switch (state) {
      case "conflict":
        return { ...base, state, cancel: act(attempt), overwrite: undefined }
      case "failed":
        return { ...base, state, cancel: act(attempt), retry: undefined }
      case "unknown":
        return { ...base, state, dismiss: act(attempt) }
    }
  }

  function settle(attempt: Attempt, result: MutationResult) {
    unsettled.delete(attempt)
    attempt.result = Object.freeze(result)
    attempt.resolve(attempt.result)
    notify()
  }

  function refuse(attempt: Attempt, error: CommandError) {
    attempt.refusal = Object.freeze(refusalOf(attempt, error))
    settle(attempt, { ok: false, error })
  }

  function onAnswer(
    attempt: Attempt,
    register: ObjectName,
    result: CoreRunResult
  ) {
    attempt.trace.answered = result.ok ? "applied" : fateOf(result.error)
    // Закрито: `settled` уже осів, а виглядів більше немає.
    if (!unsettled.has(attempt)) return
    // Вимога й читання — до осідання: форма бере нову базу з вигляду, щойно
    // `settled` розв'язано, і старого складу як готового бачити не сміє.
    if (result.ok || stateOf(result.error) !== "failed") deps.reread(register)
    // Слухач вигляду міг закрити ядро.
    if (!unsettled.has(attempt)) return
    if (!result.ok) {
      refuse(attempt, result.error)
      if (
        result.error.code === "command.stale-client" &&
        stateOf(result.error) === "failed"
      )
        deps.staleClient(register)
      return
    }
    // Рядка й версії операція над регістром не має.
    const none = result.operations.map(() => undefined)
    settle(attempt, {
      ok: true,
      key: undefined,
      rows: none,
      writtenVersions: none,
      versionEpoch: undefined,
    })
  }

  return {
    write(register, operations) {
      const entry = deps.entryOf(register)
      if (entry === undefined)
        throw new DataError(
          "data.unknown-object",
          what`writeRecords got a name that is not a register of the client catalog`
        )
      const command = registerPackage(entry, operations)
      const reason = deps.closed()
      const admitted = admitWrite({
        ...NO_WRITE_FACTS,
        closed: reason !== undefined,
        "stale-object": deps.isStale(register),
      })
      if (admitted.answer === "refuse")
        return closedMutation(reason ?? "disposed")
      const { promise, resolve } = settlement()
      const id = nextMutationId()
      const attempt: Attempt = {
        id,
        outside: outside(id),
        trace: { sent: false, answered: undefined },
        resolve,
        result: undefined,
        refusal: undefined,
      }
      unsettled.add(attempt)
      const mutation = trackedMutation(id, promise, {
        status: () => statusOf(attempt),
        subscribe(listener) {
          const held = () => listener()
          listeners.add(held)
          return () => {
            listeners.delete(held)
          }
        },
      })
      if (admitted.answer !== "start") {
        const { kind, name } = entry
        refuse(
          attempt,
          notSent({ code: "command.stale-client", object: { kind, name } })
        )
        return mutation
      }
      // До виклику: закриття під час `run` уже не може сказати `not_applied`.
      attempt.trace.sent = true
      deps.source.run({ package: command, epoch: null }).then(
        (result) => onAnswer(attempt, register, result),
        (error: unknown) => {
          // Дефект шляху запису, а не відмова сервера: чи дійшов запис, невідомо.
          deps.log({ kind: "listener-failed", error })
          onAnswer(attempt, register, {
            ok: false,
            error: { code: "command.internal", fate: "unknown" },
          })
        }
      )
      return mutation
    },
    close(reason) {
      closedBy = reason
      for (const attempt of [...unsettled]) {
        const error = closeErrorOf(attempt, reason)
        recordExit(attempt.outside, { state: "dropped", error })
        settle(attempt, { ok: false, error })
      }
      notify()
    },
  }
}

function settlement() {
  let resolve!: (result: MutationResult) => void
  const promise = new Promise<MutationResult>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
