import {
  truncatedPeriodExpression,
  type NumberPeriodicity,
  type NumberType,
  type PeriodUnit,
} from "simetra/model"
import type { NumberingContract } from "./contracts"
import { NUMBER_COUNTERS, NUMBERS } from "./platform/numbering-tables"
import { sqlLiteral } from "./stages/model"

/**
 * Єдине джерело SQL нумерації (Р-К1-8): розбір номера, канонічний текст
 * реєстру, період і рядок реєстру. Його беруть тригери, кроки плану й функції
 * обслуговування; другої копії розбору чи вибірки немає, бо розбіжність між
 * тригером і плану дала б номер, який реєстр бачить інакше, ніж тригер.
 */

const unit: Record<Exclude<NumberPeriodicity, "None">, PeriodUnit> = {
  Year: "year",
  Quarter: "quarter",
  Month: "month",
  Day: "day",
}

/** Найбільше значення `bigint`: більші кінцеві цифри лічильник не просувають. */
export const COUNTER_MAX = "9223372036854775807"

/** Лічильник і реєстр у запитах: кваліфіковані, бо `search_path` порожній. */
export const COUNTERS_TABLE = `${NUMBER_COUNTERS.schema}.${NUMBER_COUNTERS.name}`
export const NUMBERS_TABLE = `${NUMBERS.schema}.${NUMBERS.name}`

/** Ключ `ON CONFLICT` лічильника: арбітр — унікальне обмеження таблиці. */
export const COUNTER_KEY = "numerator, scope, period, prefix"

/**
 * Канонічний текст номера в реєстрі: числовий — `n::text`, рядковий — як є.
 * `column` — готовий вираз колонки (`NEW."number"`, `t."number"`).
 */
export function numberText(column: string, type: NumberType): string {
  return type === "Number" ? `${column}::text` : column
}

/**
 * Умова порожнього номера: `NULL`, а в рядкового — ще `''`. Порожній номер не
 * потрапляє в реєстр і дістає автоматичний.
 */
export function numberIsEmpty(column: string, type: NumberType): string {
  return type === "Number"
    ? `${column} IS NULL`
    : `(${column} IS NULL OR ${column} = '')`
}

/**
 * Розбір номера на префікс і число: рядковий — кінцеві цифри й усе перед
 * ними, числовий — префікс `''` і число. `[0-9]`, не `\\d`: клас `\\d`
 * залежить від локалі. Рядок без кінцевих цифр дає `NULL` — лічильник не
 * просувається.
 */
export function numberMatch(text: string, type: NumberType): string {
  const pattern = type === "Number" ? "^()([0-9]+)$" : "^(.*?)([0-9]+)$"
  return `regexp_match(${text}, ${sqlLiteral(pattern)})`
}

/**
 * Число розбору вміщається в `bigint` лічильника: перевірка йде числом
 * `numeric`, бо приведення довгих цифр до `bigint` відмовило б помилкою.
 */
export function counterFits(match: string): string {
  return `${match}[2]::numeric <= ${COUNTER_MAX}`
}

/** Початок періоду в поясі проєкту; без періодичності — `NULL`. */
export function periodExpression(
  column: string,
  periodicity: NumberPeriodicity,
  timezone: string
): string {
  return periodicity === "None"
    ? "NULL::date"
    : truncatedPeriodExpression(column, unit[periodicity], timezone)
}

/** Колонки рядка реєстру в порядку значень `registryValues`. */
export const REGISTRY_COLUMNS = [
  "object",
  "row_id",
  "numerator",
  "scope",
  "period",
  "number",
  "uniq",
] as const

/**
 * Значення рядка реєстру: лише те, що залежить від контракту; решту (id рядка,
 * скоуп, період, текст номера) дає викликач своїми виразами — тригер читає
 * `NEW`, перебудова реєстру — таблицю об'єкта.
 */
export function registryValues(
  contract: NumberingContract,
  row: { rowId: string; scope: string; period: string; number: string }
): string[] {
  return [
    `${sqlLiteral(contract.objectId)}::uuid`,
    row.rowId,
    `${sqlLiteral(contract.numeratorId)}::uuid`,
    row.scope,
    row.period,
    row.number,
    sqlLiteral(contract.unique),
  ]
}
