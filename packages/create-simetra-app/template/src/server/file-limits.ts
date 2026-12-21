// Ліміти host-а на завантаження файлів (Р-ПГ5Б-12): стан — на процес, тож
// кілька процесів за балансувальником мають кожен свій бюджет. Значення
// читає `fileLimits` з `config.ts` під час виклику, як решта конфігу.
import { fileLimits } from "./config"

/** Frees the slot and the reserved buffer of one upload; a second call does nothing. */
export type Release = () => void

/**
 * Пік буфера одного завантаження: тіло + копія під час запису (коментар `put`
 * у `file-store.ts`). Множник — тут, один раз: бюджет і слот рахують ним.
 * `sizeBytes` — розмір спроби: заявлений `Content-Length` чи `maxBytes`.
 */
export function uploadPeakBytes(sizeBytes: number): number {
  return 2 * sizeBytes
}

/** Вікно від початку `put` до `attachFile`, у мілісекундах. */
export function attachWindowMs(): number {
  return fileLimits().attachWindowMs
}

const slots = new Map<string, number>()
let reservedBytes = 0

/**
 * Резерв слота користувача й піку буфера; `undefined` — ліміт вичерпано.
 * Перевірка й запис — без `await` між ними: два паралельні виклики не
 * бачать того самого вільного місця.
 */
export async function reserveUpload(
  user: string,
  peakBytes: number
): Promise<Release | undefined> {
  const limits = fileLimits()
  const used = slots.get(user) ?? 0
  if (used >= limits.concurrentUploadsPerUser) return undefined
  if (reservedBytes + peakBytes > limits.bufferBudgetBytes) return undefined
  slots.set(user, used + 1)
  reservedBytes += peakBytes
  let released = false
  return () => {
    if (released) return
    released = true
    reservedBytes -= peakBytes
    const left = (slots.get(user) ?? 1) - 1
    if (left === 0) slots.delete(user)
    else slots.set(user, left)
  }
}
