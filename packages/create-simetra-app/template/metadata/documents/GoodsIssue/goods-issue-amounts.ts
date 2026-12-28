// Суми накладної: одна формула на код форми й на `beforeWrite`, тож записана
// сума не відрізняється від показаної. Файл бере браузер: серверного коду тут
// бути не може.
import { multiplyDecimals, sumDecimals } from "simetra/model"

/** Знаків після коми в сумах документа (`scale` реквізитів `amount`). */
const SCALE = 2

const isNumber = (value: unknown): value is string | number =>
  typeof value === "string" || typeof value === "number"

/** Сума рядка; `null` — множника немає або він не число. */
export function lineAmount(quantity: unknown, price: unknown): string | null {
  if (!isNumber(quantity) || !isNumber(price)) return null
  return multiplyDecimals(quantity, price, SCALE) ?? null
}

/** Сума документа: порожню суму рядка пропущено; `null` — якась невідома. */
export const documentAmount = (
  amounts: readonly (string | null | undefined)[]
): string | null => sumDecimals(amounts, SCALE) ?? null
