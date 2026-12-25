import type { ObjectName } from "./types"

/*
 * Втрата права на регістр — одна подія ядра. Рядок об'єкта ядро ховає саме, а в
 * залишку чи оборотах окремого рядка не сховати: сума могла скластися з рухів,
 * яких людина більше не бачить. Тому результат прибирають цілком, а що лишилось
 * видимим, вирішує наступне читання під RLS. Правило навмисно широке: контракту
 * прав, за яким об'єкт рахує зріз фактів, регістр накопичення в каталозі не має.
 */

/** What a consumer of the event has lost. */
export interface RightsLoss {
  /** `"all"` — a change of the rights snapshot, whatever facts changed. */
  readonly registers: "all" | ReadonlySet<ObjectName>
  /** The epoch of the loss: a read that started before it is void. */
  readonly epoch: number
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
   * consumer: take what it shows off the screen when its read started before
   * `epoch`, and ask {@link lost} for every answer. Reading again is not a part
   * of it: a live view does, a report waits for the user. While subscribed the
   * consumer keeps the rights snapshot fresh ({@link watched}).
   */
  subscribe(listener: (loss: RightsLoss) => void): () => void
  /** Whether a consumer listens: a reason to re-read the snapshot by interval. */
  watched(): boolean
}

export function createRightsLosses(
  onError: (error: unknown) => void
): RightsLosses {
  // Лише остання втрата: новіша епоха накриває кожну старшу.
  let all: { readonly epoch: number; readonly except?: number } | undefined
  const single = new Map<ObjectName, number>()
  const listeners = new Set<(loss: RightsLoss) => void>()
  return {
    record(loss, except) {
      if (loss.registers === "all")
        all =
          except === undefined
            ? { epoch: loss.epoch }
            : { epoch: loss.epoch, except }
      else for (const name of loss.registers) single.set(name, loss.epoch)
    },
    notify(loss) {
      for (const listener of [...listeners]) {
        try {
          listener(loss)
        } catch (error) {
          onError(error)
        }
      }
    },
    lost(register, start, request) {
      if (start < (single.get(register) ?? start)) return true
      if (all === undefined || start >= all.epoch) return false
      return all.except === undefined || request !== all.except
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    watched: () => listeners.size > 0,
  }
}
