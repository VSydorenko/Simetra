/**
 * Імена наміру перейменувань: порядок, тимчасові імена й таблиця одиниці за
 * ідентичністю, а не назвою.
 */

import { type PhysicalSnapshot, isObjectOrigin } from "simetra/model"

interface Rename {
  from: string
  to: string
}

/** Крок перейменування разом із записом, якого він стосується. */
export interface Move<T> extends Rename {
  of: T
}

/**
 * Порядок перейменувань в одному просторі імен: ім'я, зайняте об'єктом, що
 * сам перейменовується, звільняється раніше. Цикл (обмін) розривається
 * тимчасовим ім'ям — воно до кінця наміру знову зникає.
 */
export function ordered<T extends Rename>(
  renames: readonly T[],
  temp: () => string
): Move<T>[] {
  const pending = renames
    .filter((r) => r.from !== r.to)
    .map((r) => ({ from: r.from, to: r.to, of: r }))
  const out: Move<T>[] = []
  while (pending.length > 0) {
    const free = pending.findIndex(
      (r) => !pending.some((other) => other !== r && other.from === r.to)
    )
    if (free >= 0) {
      out.push(pending.splice(free, 1)[0]!)
      continue
    }
    // Кожне цільове ім'я зайняте іншим перейменуванням — цикл; першого в
    // порядку запису відводимо вбік, і ланцюжок розв'язується
    const first = pending[0]!
    const aside = temp()
    out.push({ from: first.from, to: aside, of: first.of })
    first.from = aside
  }
  return out
}

/** `simetra_tmp_<n>` поза зайнятими: ім'я, яким цикл перейменувань розривають. */
export function temporaryNames(taken: ReadonlySet<string>): () => string {
  let n = 0
  return () => {
    let name: string
    do name = `simetra_tmp_${++n}`
    while (taken.has(name))
    return name
  }
}

/**
 * Таблиця одиниці в бажаному стані — за ідентичністю: основна таблиця
 * об'єкта чи таблиця його ТЧ, без похідних частин.
 */
export function isTableOf(
  table: PhysicalSnapshot["tables"][number],
  id: string
): boolean {
  if (!isObjectOrigin(table.origin)) return false
  const { objectId, tabularSectionId, part } = table.origin
  return part === undefined && (tabularSectionId ?? objectId) === id
}
