import { CommandFailure } from "simetra/model"

/** Runs `work` within the limit of its key, or refuses with `command.busy`. */
export type CallLimit = <T>(key: string, work: () => Promise<T>) => Promise<T>

/**
 * A limit of `max` simultaneous calls per key in this process.
 *
 * Лік — у пам'яті рантайму: він береже його ж пул з'єднань, а не ресурс бази,
 * тож спільного стану між процесами не потребує.
 */
export function callLimit(max: number): CallLimit {
  const taken = new Map<string, number>()
  return async (key, work) => {
    // Звірка й лік — один синхронний крок: інакше паралельні виклики бачили б
    // те саме вільне місце.
    const count = taken.get(key) ?? 0
    if (count >= max) throw new CommandFailure({ code: "command.busy" })
    taken.set(key, count + 1)
    try {
      return await work()
    } finally {
      const left = taken.get(key)! - 1
      // Ключів стільки, скільки було користувачів: порожній не лишається.
      if (left === 0) taken.delete(key)
      else taken.set(key, left)
    }
  }
}
