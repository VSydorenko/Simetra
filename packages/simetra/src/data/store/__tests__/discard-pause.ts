import { DISCARD_PAUSE_MS } from "../session"
import type { AttemptSource, ViewTracker } from "./view-facts"

/*
 * Паузи вигляду очима моделі. Пауза відкинутих перечитування (`docs/architecture/client-data.md`
 * «Стан цілі»; спека ядра синхронізації §5.7, §5.14 рядок 26). Модель рахує її
 * сама — з подій спроб, ліку відкинутих проходів сесії (`versionEpochs()`) і
 * свого годинника. Кінця паузи з ядра (`retryAt`, `due` у `sync()`) модуль не
 * читає: інакше оракул судив би ядро за тим самим полем, яке перевіряє.
 */

interface Reads {
  /** Спроби завантаження й перечитування в польоті. */
  readonly flying: Set<number>
  /** Завантаження відкинуто: його політ стоїть до повтору M8. */
  loadWaits: boolean
  until: number | undefined
}

/**
 * Кінець паузи вигляду за ідентифікатором цілі; `undefined` — паузи немає.
 * Паузу ставить відкинуте перечитування, після якого інше читання вигляду не
 * летить; знімає старт будь-якого наступного. Читання за строком чи вимогою
 * складу раніше за кінець паузи — помилка в `errors`: строк планувальника
 * настає одразу після відповіді, поза кроками часу, де судить сама модель.
 */
export function trackDiscardPauses(
  source: AttemptSource & {
    versionEpochs(): {
      readonly discards: number
      readonly unavailable: boolean
    }
  },
  now: () => number,
  errors: unknown[]
): (id: number) => number | undefined {
  const views = new Map<number, Reads>()
  source.watchAttempts((event) => {
    // Сторінка підтверджує лише себе: паузи вигляду вона не чіпає.
    if (event.kind === "page") return
    const id = event.target.id
    const reads = views.get(id) ?? {
      flying: new Set<number>(),
      loadWaits: false,
      until: undefined,
    }
    views.set(id, reads)
    if (event.phase === "started") {
      if (
        reads.until !== undefined &&
        now() < reads.until &&
        (event.reason === "interval" || event.site === "R13")
      )
        errors.push(new Error("a view was read inside its discard pause"))
      reads.flying.add(event.attempt)
      reads.until = undefined
      if (event.kind === "load") reads.loadWaits = false
      return
    }
    reads.flying.delete(event.attempt)
    if (event.outcome !== "discarded-by-epoch") return
    // За межею відкинутих паузи немає: повтору вже не буде до нової сесії
    // (`client-data.md` «Сховища, власність рядка й версія», «Епоха версій»), і
    // читає вигляд лише явна дія, яка паузи не чекає.
    if (source.versionEpochs().unavailable) return
    if (event.kind === "load") reads.loadWaits = true
    else if (reads.flying.size === 0 && !reads.loadWaits)
      reads.until =
        now() +
        DISCARD_PAUSE_MS * 2 ** Math.max(0, source.versionEpochs().discards - 1)
  })
  return (id) => views.get(id)?.until
}

/**
 * Суд паузи збоїв на старті читання за вимогою складу (`docs/architecture/client-data.md`
 * «Стан цілі», «Пауза збоїв»): лік збоїв і старт останнього модель бере зі
 * своїх фактів (`trackViews`), довжину паузи — зі своєї формули. Суддя тактів
 * моделі це читання пропустив би: воно йде одразу після відповіді, поза
 * кроками часу.
 */
export function judgeFailurePauses(
  source: AttemptSource,
  now: () => number,
  errors: unknown[],
  tracker: Pick<ViewTracker, "failures" | "failedAt">,
  pauseAfter: (failures: number) => number
): void {
  source.watchAttempts((event) => {
    if (event.phase !== "started" || event.site !== "R13") return
    const failures = tracker.failures(event.target.id)
    const failedAt = tracker.failedAt(event.target.id)
    if (failedAt !== undefined && now() < failedAt + pauseAfter(failures))
      errors.push(new Error("a view was read inside its failure pause"))
  })
}
