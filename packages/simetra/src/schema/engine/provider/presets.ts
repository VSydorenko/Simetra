/**
 * Факти пресету бази — одне місце, де T2 бере їх (платформна спека §6.9).
 * Кожен факт — окрема стала: споживачі беруть лише свій. База — чистий
 * Postgres, чужа схема в ній — лише схема постачальника ідентичності, тож
 * межа керування бачить у чужих схемах тригери провізії на
 * `better_auth."user"` і зовнішні ключі застосунку на неї (клас `references`).
 * Імена ролей API — факт T0 (`PROVIDER_API_ROLES`), не тут.
 */

import { quoteIdent } from "simetra/model"

/**
 * Таблиці схем провайдера, на яких одиниці застосунку належать застосунку
 * (§6.9): `table` — glob імені таблиці, `classes` — класи одиниць (політика, тригер, а також
 * `references` — зовнішні ключі застосунку на таблицю провайдера).
 */
export interface ProviderSurface {
  schema: string
  table: string
  classes: readonly ("policy" | "trigger" | "references")[]
}

/**
 * Таблиця схеми Better Auth, на якій застосунок ставить тригери провізії
 * (спека профілю postgres §4.2). Політик у схемі провайдера немає.
 */
export const PROVIDER_SURFACES: readonly ProviderSurface[] = [
  { schema: "better_auth", table: "user", classes: ["trigger", "references"] },
]

/**
 * Розширення, які роль застосування може поставити попри `trusted = false`
 * (спека промоції §7.2): так план виводить режим `transient` для
 * `plpgsql_check`. Порожньо: розширення готує шаблон тіні, а не роль
 * застосування (спека профілю postgres §3.5).
 */
export const PROVIDER_INSTALLABLE_EXTENSIONS: readonly string[] = []

/**
 * Шаблон бази, з якого копіюється кожна тінь (спека профілю postgres §3.5):
 * його готує `roles` — розширення й `plpgsql_check`.
 */
export const PROVIDER_SHADOW_TEMPLATES = "simetra_template"

/** Колляція бази: провайдер локалі `CREATE DATABASE` і локаль. */
export interface DatabaseLocale {
  provider: "icu"
  locale: string
}

/**
 * Колляція баз, які створює `roles` (спека профілю postgres §3.4): обчислювач фільтра
 * на клієнті порівнює рядки колатором `en-US` (`docs/architecture/data-read.md`
 * «Запит читання»), тож база мусить сортувати так само.
 */
export const PROVIDER_DATABASE_LOCALES = {
  provider: "icu",
  locale: "en-US",
} as const satisfies DatabaseLocale

/**
 * Розширення, якими межа не керує: їх готує шаблон тіні, а не застосунок
 * (спека профілю postgres §3.5). Перепис і політика двигуна виключають їх з
 * обох боків звірки.
 */
export const PROVIDER_UNMANAGED_EXTENSIONS: readonly string[] = [
  "plpgsql",
  "plpgsql_check",
]

/** Гранти самої схеми `public` у чистій базі (спека промоції §9.9): лише `USAGE` для `PUBLIC`. */
export const PROVIDER_PUBLIC_SCHEMA_GRANTS: readonly {
  grantee: string
  privileges: readonly string[]
}[] = [{ grantee: "PUBLIC", privileges: ["USAGE"] }]

/**
 * Розширення базового стану, на які може посилатися бажаний стан. Порожньо:
 * їх дає шаблон тіні.
 */
export const PROVIDER_BASE_EXTENSIONS: readonly {
  name: string
  schema: string
}[] = []

/**
 * Засів тіні розширеннями базового стану. Гранти `public` тінь уже несе з
 * шаблону. Робоча база цей стан теж має, тож у `renderDesiredState` засіву
 * немає — його подає лише адаптер тіні, окремим файлом перед бажаним станом.
 */
export function renderProviderSeed(): string {
  return PROVIDER_BASE_EXTENSIONS.map(
    (ext) =>
      `CREATE EXTENSION IF NOT EXISTS ${quoteIdent(ext.name)} WITH SCHEMA ${quoteIdent(ext.schema)};\n`
  ).join("")
}
