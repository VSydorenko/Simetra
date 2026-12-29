import { PINNED_SESSION_SETTINGS } from "simetra/model"

/**
 * Опції `SET` оболонки згенерованих ядер команд з `PINNED_SESSION_SETTINGS`:
 * ім'я з великими
 * літерами — в лапках, як його друкує `pg_get_functiondef` (регістр імені
 * налаштування Postgres не розрізняє).
 */
export function pinnedSettingsClause(): string {
  return PINNED_SESSION_SETTINGS.map(
    ({ name, value }) =>
      `SET ${name === name.toLowerCase() ? name : `"${name}"`} = '${value}'`
  ).join(" ")
}
