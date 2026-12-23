import type { AttemptEvent } from "../attempts"
import type { SiteCode } from "../sync/vocabulary"

// Повтор спроби того самого завантаження (рядки M7, M8 інвентаря): покоління
// й політ ядро не змінює.
const RETRY_SITES: ReadonlySet<SiteCode> = new Set(["M7", "M8"])

/*
 * Факти про вигляди, які модельний тест веде сам (рішення архітекторки
 * 2026-11-23, 2а): відмітка свіжості, збої й лічильник системних перечитувань
 * не читаються з `Subset` — оракул планувальника не має судити за тим самим
 * станом, який перевіряє. Джерела — події `watchAttempts` («розпочато» з
 * часом моделі й «осіло» з наслідком `docs/architecture/client-data.md`
 * «Осідання»; їх звіряє з журналом фейкового джерела оракул осідання) і
 * годинник моделі. Ключ — непрозорий ідентифікатор цілі, однаковий у подіях і в
 * `sync()`.
 */

export interface AttemptSource {
  watchAttempts(listener: (event: AttemptEvent) => void): () => void
}

interface Facts {
  rereads: number
  refreshedAt: number | undefined
  failures: number
  failedAt: number | undefined
  loads: number
  lost: Set<number>
}

export interface ViewTracker {
  /** Системних перечитувань вигляду, що почалися. */
  rereads(id: number): number
  /**
   * Відмітка строку вигляду: початок останнього застосованого читання, без
   * нього — мить показу картки зі сховища; `undefined` — ні того, ні того.
   */
  refreshedAt(id: number): number | undefined
  /**
   * Крок моделі показав картку зі сховища: інтервал іде з миті показу
   * (`client-data.md` «Строк вигляду»). Повторний показ відмітки не рухає.
   */
  shownFromStore(id: number): void
  /** Невдалі читання вигляду поспіль і початок останнього з них. */
  failures(id: number): number
  failedAt(id: number): number | undefined
  /**
   * Завантажень вигляду, що почалися (повтор тієї самої спроби — M7, M8 — не
   * нове завантаження): номер останнього — номер польоту завантаження.
   */
  loads(id: number): number
  /** Завантаження з цим номером перезапустили: його спроба осіла після purge. */
  lost(id: number, load: number): boolean
  stop(): void
}

/**
 * Веде факти за подіями спроб. Збій читання веде паузу й для першого
 * завантаження (ядро даних «Осідання», таблиця видів польоту; рядок 18 §5.14 спеки ядра).
 */
export function trackViews(
  source: AttemptSource,
  now: () => number
): ViewTracker {
  const views = new Map<number, Facts>()
  const startedAt = new Map<number, number>()
  // Спроба завантаження → номер завантаження, якому вона належить.
  const loadOf = new Map<number, number>()
  const of = (id: number): Facts => {
    let facts = views.get(id)
    if (facts === undefined) {
      facts = {
        rereads: 0,
        refreshedAt: undefined,
        failures: 0,
        failedAt: undefined,
        loads: 0,
        lost: new Set(),
      }
      views.set(id, facts)
    }
    return facts
  }
  const stop = source.watchAttempts((event) => {
    const facts = of(event.target.id)
    if (event.phase === "started") {
      startedAt.set(event.attempt, now())
      if (event.kind === "reread") facts.rereads++
      if (event.kind === "load") {
        if (!RETRY_SITES.has(event.site)) facts.loads++
        loadOf.set(event.attempt, facts.loads)
      }
      return
    }
    // Політ завантаження осідає «після purge» лише тоді, коли його покоління
    // підняли в польоті (`purge` пари чи звуження прав): токен недійсний, а
    // вигляд живий і сесія відкрита.
    if (event.kind === "load" && event.outcome === "after-purge") {
      const load = loadOf.get(event.attempt)
      if (load !== undefined) facts.lost.add(load)
    }
    // Сторінка підтверджує лише себе: ні строку, ні паузи (ядро даних
    // «Осідання»).
    if (event.kind === "page") return
    const at = startedAt.get(event.attempt)
    if (event.outcome === "applied") {
      facts.refreshedAt = at
      facts.failures = 0
      facts.failedAt = undefined
    } else if (event.outcome === "failed") {
      facts.failures++
      facts.failedAt = at
    }
  })
  return {
    rereads: (id) => of(id).rereads,
    refreshedAt: (id) => of(id).refreshedAt,
    shownFromStore: (id) => {
      of(id).refreshedAt ??= now()
    },
    failures: (id) => of(id).failures,
    failedAt: (id) => of(id).failedAt,
    loads: (id) => of(id).loads,
    lost: (id, load) => of(id).lost.has(load),
    stop,
  }
}
