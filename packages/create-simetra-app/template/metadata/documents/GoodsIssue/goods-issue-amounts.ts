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

/** Сума документа: порожні суми рядків пропущено; `null` — є не число. */
export function documentAmount(amounts: readonly unknown[]): string | null {
  const filled = amounts.filter((amount) => amount != null)
  if (!filled.every(isNumber)) return null
  // Множення на 1 дає сталі знаки після коми, як у значення з бази
  return lineAmount(sumDecimals(filled), 1)
}
