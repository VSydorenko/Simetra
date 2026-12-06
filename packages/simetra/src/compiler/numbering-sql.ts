import { periodFrom, type NumberPeriodicity } from "simetra/model"
import { NUMBER_COUNTERS, NUMBERS } from "./platform/numbering-tables"
import { sqlLiteral } from "./stages/model"

/**
 * Єдине джерело SQL нумерації (Р-К1-8): розбір номера, межа лічильника,
 * вираз періоду й таблиці служби. Його беруть спільні функції тригерів, кроки плану й функції
 * обслуговування; другої копії розбору чи вибірки немає, бо розбіжність між
 * тригером і планом дала б номер, який реєстр бачить інакше, ніж тригер.
 */

/** Лічильник і реєстр у запитах: кваліфіковані, бо `search_path` порожній. */
export const COUNTERS_TABLE = `${NUMBER_COUNTERS.schema}.${NUMBER_COUNTERS.name}`
export const NUMBERS_TABLE = `${NUMBERS.schema}.${NUMBERS.name}`

/** Найбільше значення `bigint`: більші кінцеві цифри лічильник не просувають. */
export const COUNTER_MAX = "9223372036854775807"

/** Ключ `ON CONFLICT` лічильника: арбітр — унікальне обмеження таблиці. */
export const COUNTER_KEY = "numerator, scope, period, prefix"

/**
 * Розбір номера на префікс і число: рядковий — кінцеві цифри й усе перед
 * ними, числовий — префікс `''` і число. `[0-9]`, не `\d`: клас `\d`
 * залежить від локалі. Рядок без кінцевих цифр дає `NULL` — лічильник не
 * просувається.
 */
export const NUMBER_PATTERNS = {
  String: "^(.*?)([0-9]+)$",
  Number: "^()([0-9]+)$",
} as const

/** Вираз вибору шаблону за значенням типу номера (`v_numeric` — числовий). */
export const patternExpression = (numeric: string): string =>
  `CASE WHEN ${numeric} THEN ${sqlLiteral(NUMBER_PATTERNS.Number)} ELSE ${sqlLiteral(NUMBER_PATTERNS.String)} END`

/**
 * Одиниця усічення періоду для `date_trunc` (аргумент тригера); без
 * періодичності — порожній рядок. Те саме значення, що `PeriodUnit` моделі.
 */
export const PERIOD_UNITS: Record<NumberPeriodicity, string> = {
  None: "",
  Year: "year",
  Quarter: "quarter",
  Month: "month",
  Day: "day",
}

/**
 * Період дати в тілі тригера: той самий вираз, що `truncatedPeriodExpression`
 * моделі (спільний `periodFrom`), але одиниця й пояс — аргументи тригера
 * (`TG_ARGV[3]`, `TG_ARGV[4]`), дата — `TG_ARGV[6]` рядка. Беруть обидва тіла й
 * функції обслуговування.
 */
export const periodExpression = (row: string): string =>
  periodFrom(
    `(${row} ->> TG_ARGV[6])::timestamp with time zone`,
    "TG_ARGV[3]",
    "TG_ARGV[4]"
  )

/** Колонки рядка реєстру в порядку значень вставки. */
export const REGISTRY_COLUMNS = [
  "object",
  "row_id",
  "numerator",
  "scope",
  "period",
  "number",
  "uniq",
] as const
