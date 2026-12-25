import type { ObjectName } from "./types"

/*
 * Втрата права на регістр — одна подія ядра. Рядок об'єкта ядро ховає саме, а в
 * залишку чи оборотах окремого рядка не сховати: сума могла скластися з рухів,
 * яких людина більше не бачить. Тому результат прибирають цілком, а що лишилось
 * видимим, вирішує наступне читання під RLS. Правило навмисно широке: контракту
 * прав, за яким об'єкт рахує зріз фактів, регістр накопичення в каталозі не має.
 *
 * Епоху втрати з епохою читання порівнює лише `lost`. Вердикт сховища
 * (`verdict.ts`) тут не суддя: він судить рядок за ключем і парою скоупу, а
 * результат у сховищі не лежить і ні ключа, ні пари не має.
 */

/** What a consumer of the event has lost. */
export interface RightsLoss {
  /** `"all"` — a change of the rights snapshot, whatever facts changed. */
  readonly registers: "all" | ReadonlySet<ObjectName>
  /**
   * The epoch of the loss: a read that started before it is void. `Infinity` —
   * the core closed: no read of its session may be shown any more.
   */
  readonly since: number
}

export interface RightsLosses {
  /**
   * Records the loss, inside or before the `commit` that hides the rows.
   * `except` — the request that brought the first snapshot: its other parts
   * were read under these rights.
   */
  record(loss: RightsLoss, except?: number): void
  /** Tells every consumer, outside any `commit`. */
  notify(loss: RightsLoss): void
  /**
   * Whether a read of the register that started at `start` lost its right
   * since: its answer must not be shown. `request` — the request of the answer.
   * The question needs no event: a consumer asks it when its answer comes, also
   * an answer that was in flight before the first snapshot.
   */
  lost(register: ObjectName, start: number, request?: number): boolean
  /**
   * Hears every loss; the return value unsubscribes. The contract of a
   * consumer is one question, {@link lost}: about what it shows — on every
   * event, about an answer — when it comes. Lost rows leave the screen at once,
   * a lost answer is not shown. Reading again is not a part of it: a live view
   * does, a report waits for the user. While subscribed the consumer keeps the
   * rights snapshot fresh ({@link watched}).
   */
  subscribe(listener: (loss: RightsLoss) => void): () => void
  /** Whether a consumer listens: a reason to re-read the snapshot by interval. */
  watched(): boolean
}

export function createRightsLosses(
  onError: (error: unknown) => void
): RightsLosses {
  // Лише остання втрата: новіша епоха накриває кожну старшу.
  let lostAll: number | undefined
  let spared: number | undefined
  const single = new Map<ObjectName, number>()
  const listeners = new Set<{ readonly hear: (loss: RightsLoss) => void }>()
  return {
    record({ registers, since }, except) {
      if (registers === "all") {
        lostAll = since
        spared = except
      } else for (const name of registers) single.set(name, since)
    },
    notify(loss) {
      for (const listener of [...listeners]) {
        try {
          listener.hear(loss)
        } catch (error) {
          onError(error)
        }
      }
    },
    lost(register, start, request) {
      if (start < (single.get(register) ?? start)) return true
      if (lostAll === undefined || start >= lostAll) return false
      return spared === undefined || request !== spared
    },
    subscribe(listener) {
      // Кожна підписка — окремий споживач, навіть з тим самим слухачем.
      const held = { hear: listener }
      listeners.add(held)
      return () => {
        listeners.delete(held)
      }
    },
    watched: () => listeners.size > 0,
  }
}
