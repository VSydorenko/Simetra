import {
  CURRENT_USER_FUNCTION_NAME,
  PLATFORM_SCHEMA,
  SESSION_CLAIMS_SETTING,
  quoteIdent,
} from "simetra/model"
import type { QualifiedName } from "../contracts"

/**
 * Функція поточного користувача платформного шару (спека користувачів §7). Одне
 * ім'я на генератор шару, обгортку в згенерованих функціях членства й перевірку
 * голого виклику (С9): перейменування в генераторі інакше мовчки вимкнуло б
 * перевірку, а тести на старе ім'я лишились би зеленими.
 */
export const CURRENT_USER_FUNCTION: QualifiedName = {
  schema: PLATFORM_SCHEMA,
  name: CURRENT_USER_FUNCTION_NAME,
}

/**
 * Читач закріплення скоупу (Р-F1-2, П4-F §5.1): claim `pin` сесії як `uuid` чи
 * `NULL`. Одне ім'я на генератор шару й виклики в тілах множин і членства.
 */
export const CURRENT_PIN_FUNCTION: QualifiedName = {
  schema: PLATFORM_SCHEMA,
  name: "current_pin",
}

/**
 * Некорельований виклик читача для тіл множин і членства: підзапит без
 * посилань на рядок Postgres обчислює раз на запит (`InitPlan`,
 * `docs/architecture/rights.md` «Форма предиката»), а не на кожен рядок.
 */
export const CURRENT_PIN = `(SELECT ${quoteIdent(CURRENT_PIN_FUNCTION.schema)}.${quoteIdent(CURRENT_PIN_FUNCTION.name)}())`

/**
/**
 * Сесія з claim `act` — агент від імені користувача (ADR-0055): одна умова для
 * ядер, політик, запобіжників і функцій запрошень та ключів. Приведення
 * `::text` — форма, у якій вираз друкує каталог (`pg_get_expr`): політику
 * прийнятої таблиці впізнають у живій базі за деревом оператора, без окремого
 * правила нормалізації.
 */
export const ACT_CLAIM_SQL = `coalesce(nullif(current_setting('${SESSION_CLAIMS_SETTING}'::text, true), ''::text)::jsonb ? 'act'::text, false)`

/**
 * Обгортка дослівної функції множини виду (`docs/architecture/rights.md`
 * «Політики читання», Р-F1-3): межа тенанта читає множину дослівного виду лише
 * через неї. Зі знімком актора її дає генератор прав (диспетчер), без знімка —
 * генератор членства (закрита функція): одне ім'я, один генератор за умовою
 * знімка.
 */
export const VERBATIM_SCOPE_SET_FUNCTION: QualifiedName = {
  schema: PLATFORM_SCHEMA,
  name: "rights_scope_set",
}

/**
 * Відмова читача на хибному значенні `pin` (Р-F1-2): `NULL` означав би «без
 * закріплення» (fail-open). Свій `MESSAGE` під `22023`: T3 мапить `22023` лише
 * з `command.invalid`, тож ця відмова — `command.internal`, як і належить
 * дефекту сервера, що один ставить claims.
 */
export const SCOPE_PIN_ERROR = {
  errcode: "22023",
  message: "session.pin",
} as const

/**
 * Функції схеми платформи, які SQL застосунку може кликати
 * (`docs/architecture/application-sql.md` «Виклики функцій платформи»): лише
 * поіменні, що читають. Решта пишуть таблиці платформи чи ідентичності, а
 * виклик не є ціллю, тож Правило 1 його не бачить.
 */
export const PLATFORM_READ_FUNCTIONS: readonly QualifiedName[] = [
  CURRENT_USER_FUNCTION,
  // Обгортка дослівного виду — єдиний дозволений шлях до його множини
  // (Р-F1-10): невідомий чи не дослівний вид у ній дає порожню множину.
  VERBATIM_SCOPE_SET_FUNCTION,
]

/**
 * Порожність значення `RichText` у SQL (Р-B7-7, Р-B7-8): CHECK таблиці
 * перекладів (B3) кличе її за цим іменем, а шар платформи її створює — одне
 * ім'я, щоб перейменування не розійшлося з викликом.
 */
export const RICH_TEXT_IS_EMPTY_FUNCTION: QualifiedName = {
  schema: PLATFORM_SCHEMA,
  name: "rich_text_is_empty",
}
