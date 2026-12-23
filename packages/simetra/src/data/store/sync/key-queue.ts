import type { Key } from "../types"

/*
 * Черга ключів об'єкта (`docs/architecture/client-data.md` «Ціль і вимога»):
 * хвіст перечитування ключів, які `put` записав як `stale` чи `hidden` або
 * відкинув над записом (крім `denied`, `older-version`, `null-epoch-repeat`), чи
 * розбіжний `remove`, — одне незмінне значення на об'єкт: що чекає, що в польоті
 * й покоління токена польоту. Переходи — чисті `(черга, вхід) → черга`; власник
 * запису (об'єкт у ядрі) лише зберігає результат. Модуль не знає транспорту,
 * шлюзу й сховищ: допуск, токен і запис відповіді лишаються в ядрі й проході
 * осідання.
 */

export interface KeyQueue {
  /** Ключі, що чекають польоту; без повторів, у порядку постановки. */
  readonly pending: readonly Key[]
  /** Ключі польоту, що триває; лишаються, поки політ не осяде. */
  readonly flying: readonly Key[] | undefined
  /** Покоління токена: перечитування після `purge` робить токен польоту недійсним. */
  readonly gen: number
}

function frozen(queue: KeyQueue): KeyQueue {
  Object.freeze(queue.pending)
  if (queue.flying !== undefined) Object.freeze(queue.flying)
  return Object.freeze(queue)
}

/** Порожня черга: перший запис об'єкта. */
export function createKeyQueue(): KeyQueue {
  return frozen({ pending: [], flying: undefined, gen: 0 })
}

/** Ключі стали в чергу; ключ, що вже чекає, не зсувається. */
export function keysQueued(queue: KeyQueue, keys: readonly Key[]): KeyQueue {
  return frozen({
    ...queue,
    pending: [...new Set([...queue.pending, ...keys])],
  })
}

/** Політ забирає все, що чекало; порожня черга лишається як є. */
export function keysTaken(queue: KeyQueue): KeyQueue {
  if (queue.pending.length === 0) return queue
  return frozen({ ...queue, pending: [], flying: queue.pending })
}

/** Політ осів: місце вільне, покоління лишається. */
export function flightSettled(queue: KeyQueue): KeyQueue {
  return frozen({ ...queue, flying: undefined })
}

/**
 * Відповідь у польоті могла не нести рядка, якого на мить `purge` у сховищі не
 * було (П12): покоління зростає, ключі польоту повертаються в чергу.
 */
export function flightInvalidated(queue: KeyQueue): KeyQueue {
  return frozen({
    ...queue,
    gen: queue.gen + 1,
    pending: [...new Set([...queue.pending, ...(queue.flying ?? [])])],
  })
}

/** Ключ чекає польоту чи в польоті. */
export function isKeyQueued(queue: KeyQueue | undefined, key: Key): boolean {
  return (
    queue !== undefined &&
    (queue.pending.includes(key) || queue.flying?.includes(key) === true)
  )
}

/** Число ключів у черзі й польоті (діагностика розмірів). */
export function queuedKeyCount(queue: KeyQueue | undefined): number {
  return (queue?.pending.length ?? 0) + (queue?.flying?.length ?? 0)
}
