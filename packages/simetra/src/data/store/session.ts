import { NO_DEFECTS, type Defects } from "./defects"
import { createEpochs, type Epochs } from "./epoch"
import type {
  CloseReason,
  CoreLimits,
  CoreLogEntry,
  GenerationToken,
} from "./types"
import { createVerdict, type StoreVerdict } from "./verdict"

/** The write scope of one `commit`: store methods call `assert()`. */
export interface Scope {
  /** Throws `"write scope is closed"` outside the `commit` that issued it. */
  assert(): void
}

/**
 * Passes in a row with a discarded answer and no applied one, after which the
 * session is unavailable.
 */
export const DISCARDS_MAX = 8

/** The pause before the first re-read after a discarded pass; doubles. */
export const DISCARD_PAUSE_MS = 100

/**
 * The version epoch state of a session (`docs/architecture/client-data.md` «Сховища, власність рядка й
 * версія», «Епоха версій»).
 * Versions compare only within one epoch; the session follows one current
 * epoch and keeps every epoch it switched from until it closes.
 */
export interface VersionEpochs {
  /** The current version epoch; `null` until the first non-empty one. */
  current(): string | null
  /** The epoch the last switch left; `null` — the session never switched. */
  previous(): string | null
  /** The session epoch of the last switch; 0 — never. */
  switchedAt(): number
  /**
   * An answer proves a row of the current epoch: its epoch is the current
   * non-empty one and its read started after the last switch.
   */
  proves(epoch: string | null | undefined, startEpoch: number): boolean
  /**
   * Discarded passes in a row. A pass is one `commit`: it counts when it
   * discarded an answer and applied none, and only when that answer's read
   * started after the last counted pass (reads in flight together are one
   * pass). A commit that applied an answer resets it.
   */
  discards(): number
  /**
   * {@link DISCARDS_MAX} passes in a row were discarded: every later answer
   * is discarded too and views get `command.unavailable`. The only way out
   * is a new session (exception Р36): the database keeps answering from
   * an epoch the session already left.
   */
  unavailable(): boolean
}

/** The session of the core: the single change point (`docs/architecture/client-data.md` «Сесія й рантайм», «Точка змін»). */
export interface Session {
  readonly subject: string
  /** Aborted when the session closes. */
  readonly signal: AbortSignal
  readonly closed: CloseReason | undefined
  readonly epochs: Epochs
  /** The one judge of the freshness marks of `epochs` and of the entries. */
  readonly verdict: StoreVerdict
  readonly versions: VersionEpochs
  /**
   * The single check before an answer is written to the store
   * (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Епоха версій»), called inside `commit` once per answer in the order
   * of application. `null` applies and changes nothing. The first non-empty
   * epoch becomes current without a switch. Another non-empty epoch is a
   * switch (the session epoch moves, `onSwitch` listeners run) and the
   * answer applies — unless the epoch was left before or the read started
   * before the last switch: then the answer is discarded. The discard
   * counter moves once per `commit`, after it (see `VersionEpochs.discards`).
   */
  acceptEpoch(epoch: string | null, startEpoch: number): "apply" | "discard"
  /**
   * The gate of one answer that carries several epochs (a read of several
   * requests): `acceptEpoch` for each, then the answer is discarded when any
   * of its epochs is abandoned — also one this answer's own switch left, so
   * the result does not depend on the order the epochs arrived in.
   * A discarded answer applied nothing: its accepted epochs do not make the
   * pass applied, so it counts toward `VersionEpochs.discards`.
   */
  acceptEpochs(
    epochs: Iterable<string | null>,
    startEpoch: number
  ): "apply" | "discard"
  /**
   * Called inside the `commit` of a switch with the epoch it left, before the
   * answer that caused it is written.
   */
  onSwitch(listener: (previous: string) => void): void
  token(): GenerationToken
  /**
   * The session's sleep (`docs/architecture/client-data.md` «Життєвий цикл»): resolves after `ms`, and at once when the
   * session closes or `signal` aborts — the timer is cleared then, so a closed
   * session leaves none. The code after it checks its token (or the closed
   * read limiter refuses to send); a sleep never rejects. The session keeps
   * one set of timers instead of a listener per request (`client-data.md` «Життєвий цикл», «Сигнал сесії»).
   */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
  /** Valid while the session is alive and `isValid()` is true. */
  childToken(isValid: () => boolean): GenerationToken
  /**
   * Runs `fn` in a write scope when `token` is valid and returns `true`;
   * otherwise logs `late-response` (with `what`) and returns `false`.
   * Throws when called inside another `commit`.
   */
  commit(
    fn: (scope: Scope) => void,
    token: GenerationToken,
    what?: string
  ): boolean
  /** Called once per `commit`; returns an unsubscribe function. */
  onFlush(listener: () => void): () => void
  /** Registers a clear-on-close hook for service maps of other modules. */
  onClose(hook: () => void): void
  /** Must be called outside `commit` (throws inside). Runs `purgeAll` in one batch, then aborts, invalidates and clears. */
  close(reason: CloseReason, purgeAll: (scope: Scope) => void): void
}

export function createSession(options: {
  subject: string
  limits: CoreLimits
  log: (entry: CoreLogEntry) => void
  defects?: Defects
}): Session {
  const { log } = options
  const defects = options.defects ?? NO_DEFECTS
  const epochs = createEpochs(options.limits, defects)
  const verdict = createVerdict(epochs, defects)
  const sessionController = new AbortController()
  const listeners = new Set<() => void>()
  const closeHooks: Array<() => void> = []
  let closed: CloseReason | undefined
  let closing = false
  let inCommit = false

  let current: string | null = null
  let previous: string | null = null
  let switchedAt = 0
  let discards = 0
  let unavailable = false
  // Одиниця лічильника — прохід (commit), не відповідь: один прохід над
  // багатьма виглядами під час PITR інакше вичерпав би межу без паузи.
  let passApplied = false
  let passDiscarded = false
  // Епоха сесії останнього врахованого проходу: відкинуте читання, що
  // почалось раніше, летіло разом із ним і нового проходу не дає.
  let countedAt = 0
  // Усі покинуті епохи до кінця сесії: витіснена могла б повернутись
  // як нова й перемикати епоху на кожній відповіді під час PITR.
  const abandoned = new Set<string>()
  const switchListeners: Array<(previous: string) => void> = []
  // Таймери сну сесії: закриття знімає кожен і будить очікування одразу.
  const sleeps = new Set<{
    timer: ReturnType<typeof setTimeout>
    wake(): void
  }>()

  function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (closed !== undefined || closing || signal?.aborted)
      return Promise.resolve()
    return new Promise<void>((resolve) => {
      const entry = {
        timer: setTimeout(() => entry.wake(), ms),
        wake() {
          clearTimeout(entry.timer)
          sleeps.delete(entry)
          signal?.removeEventListener("abort", entry.wake)
          resolve()
        },
      }
      sleeps.add(entry)
      signal?.addEventListener("abort", entry.wake, { once: true })
    })
  }

  const versions: VersionEpochs = {
    current: () => current,
    previous: () => previous,
    switchedAt: () => switchedAt,
    proves: (epoch, startEpoch) =>
      current !== null && epoch === current && startEpoch >= switchedAt,
    discards: () => discards,
    unavailable: () => unavailable,
  }

  function discard(startEpoch: number): "discard" {
    if (startEpoch >= countedAt) passDiscarded = true
    return "discard"
  }

  function apply(): "apply" {
    passApplied = true
    return "apply"
  }

  function endPass() {
    if (passApplied) discards = 0
    else if (passDiscarded) {
      discards++
      countedAt = epochs.next()
      if (discards >= DISCARDS_MAX) unavailable = true
    }
    passApplied = false
    passDiscarded = false
  }

  function acceptEpoch(
    epoch: string | null,
    startEpoch: number
  ): "apply" | "discard" {
    if (!inCommit) throw new Error("acceptEpoch outside commit")
    if (unavailable) return "discard"
    if (epoch === null || epoch === current) return apply()
    if (current === null) {
      // Перша непорожня епоха: `null`-відповіді до неї порівнювались як
      // завжди, тож скидати нічого.
      current = epoch
      return apply()
    }
    // Відповідь покинутої епохи чи читання, що почалось до перемикання,
    // не впорядкована з рядками поточної.
    if (abandoned.has(epoch) || startEpoch < switchedAt)
      return discard(startEpoch)
    abandoned.add(current)
    previous = current
    current = epoch
    switchedAt = epochs.next()
    epochs.adopt(previous)
    for (const listener of switchListeners) listener(previous)
    return apply()
  }

  const sessionToken: GenerationToken = {
    get valid() {
      return closed === undefined && !closing
    },
  }

  // Слухачі можуть робити commit: вкладена пачка доходить до решти слухачів
  // раніше за решту зовнішньої.
  // Слухач може закрити сесію або кинути: перед кожним викликом дивимось
  // на `closed`, а збій одного не зупиняє решту. Закриття зсередини слухача
  // запускає вкладений flush з purge-пачкою (кожен слухач її отримує, `client-data.md` «Сесія й рантайм»,
  // «Закриття з причиною»); поточна пачка зупиняється, бо після close `closed` вже виставлено.
  function flush() {
    for (const listener of [...listeners]) {
      if (closed !== undefined) return
      try {
        listener()
      } catch (error) {
        log({ kind: "listener-failed", error })
      }
    }
  }

  function run(fn: (scope: Scope) => void) {
    if (inCommit) throw new Error("nested commit")
    let open = true
    const scope: Scope = {
      assert() {
        if (!open) throw new Error("write scope is closed")
      },
    }
    inCommit = true
    try {
      fn(scope)
    } finally {
      open = false
      inCommit = false
      // До flush: слухачі пачки бачать лічильник і `unavailable` проходу.
      endPass()
      // Сповіщаємо й після збою fn: часткові зміни вже у сховищі.
      flush()
    }
  }

  return {
    subject: options.subject,
    signal: sessionController.signal,
    get closed() {
      return closed
    },
    epochs,
    verdict,
    versions,
    acceptEpoch,
    acceptEpochs(answer, startEpoch) {
      // Відкинута відповідь не застосувала нічого: прийняті до відмови епохи
      // не роблять прохід застосованим, інакше лічильник скидався б щоразу.
      const applied = passApplied
      const seen: (string | null)[] = []
      for (const epoch of answer) {
        if (acceptEpoch(epoch, startEpoch) === "discard") {
          passApplied = applied
          return "discard"
        }
        seen.push(epoch)
      }
      // Пізня частина покинутої епохи могла прийти після тієї, що її
      // покинула: перевірка за множиною, а не за порядком приходу.
      if (seen.some((epoch) => epoch !== null && abandoned.has(epoch))) {
        passApplied = applied
        return discard(startEpoch)
      }
      return "apply"
    },
    onSwitch(listener) {
      if (closed === undefined) switchListeners.push(listener)
    },
    sleep,
    token: () => sessionToken,
    childToken: (isValid) => ({
      get valid() {
        return closed === undefined && !closing && isValid()
      },
    }),
    commit(fn, token, what = "commit") {
      if (!token.valid && !defects.has("no-token-check")) {
        log({ kind: "late-response", what })
        return false
      }
      run(fn)
      return true
    },
    onFlush(listener) {
      if (closed !== undefined) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    onClose(hook) {
      // Модуль, що реєструється після закриття, чистить свої мапи одразу.
      if (closed !== undefined) {
        try {
          hook()
        } catch (error) {
          log({ kind: "listener-failed", error })
        }
        return
      }
      closeHooks.push(hook)
    },
    close(reason, purgeAll) {
      if (closed !== undefined || closing) return
      // close усередині commit не виконав би purge в межах пачки: кидаємо
      // до зміни стану, сесія лишається живою.
      if (inCommit) throw new Error("close inside commit")
      closing = true
      // purge йде до `closed`, але токени вже недійсні (closing): слухачі
      // отримують одну пачку й не можуть дописати після purge.
      try {
        run(purgeAll)
      } finally {
        closed = reason
        sessionController.abort(reason)
        epochs.clear()
        for (const entry of [...sleeps]) entry.wake()
        // Збій одного хука не повинен лишити решту мап і слухачів живими.
        for (const hook of closeHooks) {
          try {
            hook()
          } catch (error) {
            log({ kind: "listener-failed", error })
          }
        }
        closeHooks.length = 0
        listeners.clear()
        switchListeners.length = 0
        abandoned.clear()
        current = null
        previous = null
      }
    },
  }
}
