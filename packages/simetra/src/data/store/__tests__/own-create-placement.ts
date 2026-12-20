import type { Key, RowView, ServerRow, Values } from "../types"
import { fail, SPECS } from "./core-model-steps"
import { TASK } from "./core-support"
import { writeCounters } from "./journal-model"
import { acceptsFilter, shownValues } from "./placement-oracle"

/*
 * Суд розміщення власного `create` моделі ядра (`core-model.ts`): факти слота
 * в мить осідання, `settled.rows` (§5.8 спеки станів хоста) і «один раз
 * першим» у складі. Окремий модуль — щоб `core-model.ts` лише проганяв кроки
 * й передавав сюди публічні факти, а не тримав суд у своєму тілі (ратчет #818).
 */

/**
 * Слоти рядка власного `create` у мить осідання: де він видимий зі значеннями
 * і чи схований чи `removed` хоч десь. `see` кличе слухач статусу в мить
 * осідання, `judgeSettledRows` — `settled` після неї. Ключ — аргумент
 * кожного виклику, а не фабрики: до `run` ключ створення — заглушка `new:`,
 * справжній виклик отримує з першим `run` (`journal-model.ts`).
 */
export function ownCreateSlots() {
  // Вигляди, де рядок створення в мить осідання видимий, з показаними
  // значеннями (§5.3: значення розміщення — лише з видимого слота).
  const shownAt = new Map<number, Values>()
  // Слот рядка створення в мить осідання схований чи `removed` хоч в одному
  // вигляді: `settled.rows` тоді значень не несе (§5.8).
  let veiled = false
  return {
    shownAt,
    see: (key: Key, v: number, rows: readonly RowView[]) => {
      for (const row of rows) {
        if (row.key !== key) continue
        const values = shownValues(row)
        if (values !== undefined) shownAt.set(v, values)
        else veiled = true
      }
    },
    judgeSettledRows: (
      key: Key,
      answered: ServerRow | undefined,
      violation: (message: string) => void
    ) => {
      // §5.8: рядок, схований чи `removed` у мить осідання, `settled` не
      // віддає.
      if (veiled && answered !== undefined)
        violation(
          `${key}: settled rows gives the values of a hidden or removed row`
        )
      // І навпаки: видимий розміщений слот `settled` віддає — §5.8 знімає
      // рядок лише схованого чи `removed` слота.
      if (shownAt.size > 0 && !veiled && answered === undefined)
        violation(`${key}: own create placed visible, settled rows has no row`)
    },
  }
}

/**
 * Рядок відповіді `run` фейка власному `create`: версія — з `changes`
 * відповіді, бо рядок фейка на ту мить і є рядком відповіді `run`. Джерело
 * факту розміщення публічне (відповідь сервера й склад вигляду), а не сховище
 * ядра чи `settled.rows`, які модель судить окремо (§5.8).
 */
export const createdRowOf = (
  answer: Record<string, unknown>,
  rowAt: (version: number) => ServerRow | undefined
): ServerRow | undefined => {
  const [change] = (answer.changes ?? []) as { version: number }[]
  return change === undefined ? undefined : rowAt(change.version)
}

/**
 * Рядок, який судить `placedFirst`: розміщено — ключ у складі хоч одного
 * вигляду в мить осідання; рядок `settled` — твердження ядра «записано», яке
 * склад мусить підтвердити.
 */
export const placedRowOf = (
  key: Key,
  atSettle: ReadonlyMap<number, readonly Key[]>,
  answered: ServerRow | undefined,
  created: () => ServerRow | undefined
) =>
  [...atSettle.values()].some((keys) => keys.includes(key)) ||
  answered !== undefined
    ? created()
    : undefined

/**
 * Власний `create` (§7.1, інваріант 19): рядок відповіді `run`, який
 * склад прийняв (ключ у складі в мить осідання) чи який `settled` назвав
 * записаним, у `commit` осідання стає один раз першим у складі кожного
 * живого `full` чи `window` задач, чий фільтр його приймає, і в жоден
 * інший — зокрема схованим слотом без значень; без рядка (епоха чи пара,
 * поховані від старту) — ні в який. Судить склад у мить осідання; лічильник — лише вигляди, де поряд є
 * інші рядки (лише там «першим» щось розрізняє).
 */
export const placedFirst = (
  key: Key,
  row: ServerRow | undefined,
  atSettle: ReadonlyMap<number, readonly Key[]>,
  violation: (message: string) => void
) => {
  for (const [v, keys] of atSettle) {
    const spec = SPECS[v]!
    const accepts =
      (spec.kind === "full" || spec.kind === "window") &&
      spec.object === TASK &&
      row !== undefined &&
      acceptsFilter(spec, row.values)
    const count = keys.filter((k) => k === key).length
    if (!accepts) {
      if (count > 0)
        violation(`view ${v}: own create ${key} entered, not accepted`)
      continue
    }
    if (count !== 1 || keys[0] !== key)
      violation(`view ${v}: own create ${key} not once first in ${keys.join()}`)
    else if (keys.length > 1) writeCounters.placed++
  }
}

/**
 * Перевірка кроку: власне створення — дія користувача (§6.5), тож його
 * рядок спереду складу виправданий; ключ двічі в складі — червоний.
 * Повертає склад без таких рядків.
 */
export const placedExcused = (
  label: string,
  v: number,
  was: readonly Key[],
  now: readonly Key[],
  placed: readonly { key: Key }[]
) => {
  if (new Set(now).size !== now.length)
    fail(label, `view ${v}: a key twice in ${now.join()}`)
  let rest = now
  while (
    rest.length > 0 &&
    !was.includes(rest[0]!) &&
    placed.some((p) => p.key === rest[0])
  )
    rest = rest.slice(1)
  return rest
}
