import type { FakeSource } from "../testing/fake-source"
import type { StampedEvent } from "./oracles"
import type { AttemptSource } from "./view-facts"

/**
 * Чи чекає вигляд (за ідентифікатором цілі) відповіді на сторінку, очима
 * моделі: спроба сторінки почалась, не осіла, і фейк ще не відповів на її
 * запит. Вимогу «склад не підтверджено» ядро тоді не читає
 * (`docs/architecture/client-data.md` «Ціль і вимога»). Позначку сторінки з
 * ядра (`sync()`) модуль не бере: інакше забута позначка сама себе виправдала б.
 */
export function trackPageWaits(
  source: AttemptSource,
  events: readonly StampedEvent[],
  fake: Pick<FakeSource, "log" | "rightsLog">
): (id: number) => boolean {
  // Спроба сторінки, що не осіла, → її вигляд.
  const open = new Map<number, number>()
  source.watchAttempts((event) => {
    if (event.kind !== "page") return
    if (event.phase === "started") open.set(event.attempt, event.target.id)
    else open.delete(event.attempt)
  })
  // Запит відповідає цілим: доки одна його частина (і знімок прав теж) чекає,
  // відповіді на сторінку немає. Спроба без запиту ще стоїть у черзі збирача.
  const waits = (attempt: number) => {
    const sent = new Set(
      events.flatMap((e) => (e.attempt === attempt ? [e.journal] : []))
    )
    return (
      sent.size === 0 ||
      fake.log.some(
        (part) =>
          sent.has(part.request) &&
          part.response === undefined &&
          part.error === undefined
      ) ||
      fake.rightsLog.some(
        (part) => sent.has(part.request) && part.response === undefined
      )
    )
  }
  return (id) =>
    [...open].some(([attempt, view]) => view === id && waits(attempt))
}
