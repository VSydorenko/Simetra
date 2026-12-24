import { DISCARD_PAUSE_MS } from "../session"
import type { FakeSource } from "../testing/fake-source"
import { DEFAULT_CORE_LIMITS } from "../types"
import type { StampedEvent } from "./oracles"
import type { AttemptSource } from "./view-facts"

/** Вимоги, що чекають сторінки: складу і приєднання, яке хвиля в неї обертає. */
type WaitingKind = "composition-unconfirmed" | "channel-rejoin"

/**
 * Чи чекає вимога вигляду «склад не підтверджено» його сторінки, очима моделі
 * (`docs/architecture/client-data.md` «Ціль і вимога»): сторінка летить — спроба
 * почалась, не осіла, і фейк ще не відповів на її запит, — або її відповідь
 * відкинуто, і до повтору триває пауза. Кінець паузи модель рахує сама, як у
 * `discard-pause.ts`: після нього повтор, читання чи строк знову обов'язкові.
 * Позначку сторінки з ядра (`sync()`) модуль не бере: інакше забута позначка
 * сама себе виправдала б.
 */
export function trackPageWaits<
  View extends {
    readonly targetId: number
    readonly form: { readonly include: readonly unknown[] }
  },
>(
  source: AttemptSource & {
    versionEpochs(): { readonly discards: number }
  },
  reads: { readonly events: readonly StampedEvent[] },
  fake: Pick<FakeSource, "log" | "rightsLog" | "inFlight">,
  now: () => number,
  requires: (view: View, kind: WaitingKind) => boolean
): (view: View, kind?: WaitingKind) => boolean {
  // Спроба сторінки, що не осіла, → її вигляд.
  const open = new Map<number, number>()
  // Відкинута спроба сторінки → її вигляд і кінець паузи.
  const paused = new Map<number, { id: number; until: number }>()
  source.watchAttempts((event) => {
    if (event.kind !== "page") return
    if (event.phase === "started") {
      open.set(event.attempt, event.target.id)
      return
    }
    open.delete(event.attempt)
    if (event.outcome === "discarded-by-epoch")
      paused.set(event.attempt, {
        id: event.target.id,
        until:
          now() +
          DISCARD_PAUSE_MS *
            2 ** Math.max(0, source.versionEpochs().discards - 1),
      })
  })
  // Запит відповідає цілим: доки одна його частина (і знімок прав теж) чекає,
  // відповіді на сторінку немає. Спроба без запиту ще стоїть у черзі збирача.
  const waits = (attempt: number, view: View) => {
    const sent = new Set(
      reads.events.flatMap((e) => (e.attempt === attempt ? [e.journal] : []))
    )
    return (
      sent.size === 0 ||
      // Цілі `include`, яких вигляд ще не тримав, сторінка читає другим запитом.
      // Доки місця обмежувача зайняті, він стоїть у черзі, і фейк його не бачив.
      (sent.size === 1 &&
        view.form.include.length > 0 &&
        fake.inFlight >= DEFAULT_CORE_LIMITS.readParallel) ||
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
  return (view, kind = "composition-unconfirmed") =>
    requires(view, kind) &&
    ([...open].some(
      ([attempt, id]) => id === view.targetId && waits(attempt, view)
    ) ||
      [...paused.values()].some(
        (pause) => pause.id === view.targetId && now() < pause.until
      ))
}
