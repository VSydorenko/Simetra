import { CommandFailure } from "simetra/model"
import { DataError, isDataCallerCode } from "../errors"
import type {
  AdmissionCondition,
  AttemptKind,
  ReadCause,
  ReadTarget,
  ReadWhy,
  SettleOutcome,
  SiteCode,
} from "./sync/vocabulary"

/*
 * Діагностика спроб читання цілі «вигляд» (`docs/architecture/client-data.md`
 * «Діагностика й оракули», «Осідання»): подія «спробу розпочато» і подія «осіло» з одним закритим наслідком.
 * Лише облік: слухач не змінює поведінки, його виняток ковтається. Вигляд і
 * його сторінка несуть той самий непрозорий ідентифікатор цілі, що й
 * `watchReads` та `sync()`.
 */

/** Ціль спроби: вигляд чи його сторінка. */
export type AttemptTarget = Extract<ReadTarget, { kind: "view" | "page" }>

export type AttemptEvent = { readonly attempt: number } & (
  | ({
      readonly phase: "started"
      readonly kind: AttemptKind
      readonly target: AttemptTarget
      readonly site: SiteCode
    } & ReadCause)
  | {
      readonly phase: "settled"
      readonly kind: AttemptKind
      readonly target: AttemptTarget
      readonly outcome: SettleOutcome
      /** Умова допуску, за якою запиту не було (`stale-object`), якщо вона відома. */
      readonly skip?: AdmissionCondition
      /** Код помилки збою (`failed`): оракул відрізняє відмову сервера від відмови ядра. */
      readonly error?: string
    }
)

/** What the readers of views report: the start and the settle of an attempt. */
export interface Attempts {
  /** Registers the start and returns the number the reads of the attempt carry. */
  start(kind: AttemptKind, target: AttemptTarget, why: ReadWhy): number
  /** Reports the end of an attempt once: a later call for it reports nothing. */
  settle(
    attempt: number,
    kind: AttemptKind,
    target: AttemptTarget,
    outcome: SettleOutcome,
    detail?: SettleDetail
  ): void
}

/** Що ще відомо про осідання: умова допуску й код помилки збою. */
export interface SettleDetail {
  readonly skip?: AdmissionCondition
  readonly error?: string
}

/** Деталь збою за помилкою читання. */
export const failureOf = (error: unknown): SettleDetail => {
  const skip = skipOf(error)
  const code =
    error instanceof CommandFailure
      ? error.error.code
      : error instanceof DataError && !isDataCallerCode(error.code)
        ? error.code
        : "command.internal"
  return { ...(skip === undefined ? {} : { skip }), error: code }
}

/** Умова допуску, за якою запиту не було: відмова `stale-client` без запиту. */
export const skipOf = (error: unknown): AdmissionCondition | undefined =>
  error instanceof CommandFailure && error.error.code === "command.stale-client"
    ? "stale-object"
    : undefined

// Один лічильник на процес: два ядра над одним фейковим джерелом ділять збирач
// тестів, і номери їхніх спроб не мають збігатися.
let next = 0

export function createAttempts() {
  const listeners = new Set<(event: AttemptEvent) => void>()
  // Спроби без події «осіло»: скасована сторінка осіла ще до своєї відповіді,
  // і прохід осідання тієї відповіді другої події не дає.
  const open = new Set<number>()
  const emit = (event: AttemptEvent) => {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // Діагностика не змінює поведінки.
      }
    }
  }
  const attempts: Attempts = {
    start(kind, target, why) {
      const attempt = ++next
      open.add(attempt)
      emit({ phase: "started", attempt, kind, target, ...why })
      return attempt
    },
    settle(attempt, kind, target, outcome, detail) {
      if (!open.delete(attempt)) return
      emit({
        phase: "settled",
        attempt,
        kind,
        target,
        outcome,
        ...detail,
      })
    },
  }
  return {
    attempts,
    watch(listener: (event: AttemptEvent) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
