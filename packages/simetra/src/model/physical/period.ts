import { quoteIdent } from "./pg-names"

/** Одиниця усічення періоду; єдине оголошення, решта імпортує тип звідси. */
export type PeriodUnit = "year" | "quarter" | "month" | "day"

/**
 * Єдине джерело усічення моменту до дати в поясі проєкту (спека «Платформа
 * в Postgres» §6):
 * `timestamptz::date` без `AT TIME ZONE` усікає за поясом сесії, тож межа
 * місяця «пливла» б залежно від клієнта. Вираз незмінний (`IMMUTABLE`) лише
 * з явним поясом-літералом, тому його однаково використовують індекси, ключі
 * похідних таблиць і SQL П3 — ніхто не збирає його вдруге.
 */
export function truncatedPeriodExpression(
  column: string,
  unit: PeriodUnit,
  timezone: string
): string {
  // Літерал екранується так само, як `sqlLiteral` стадії 3: лапка подвоюється.
  const zone = `'${timezone.replaceAll("'", "''")}'`
  return periodFrom(quoteIdent(column), `'${unit}'`, zone)
}

/**
 * Той самий вираз із готових SQL-фрагментів значення, одиниці й поясу: для
 * тіл функцій, де одиниця й пояс приходять аргументами тригера, а не
 * літералами. Форма виразу одна на обидва шляхи.
 */
export function periodFrom(value: string, unit: string, zone: string): string {
  return `date_trunc(${unit}, (${value} AT TIME ZONE ${zone}))::date`
}

/**
 * Той самий вираз, що `periodFrom`, але кожна функція й тип зі схемою: для
 * тіл, що не спираються на `search_path` (`docs/architecture/registers.md`
 * «Віртуальні таблиці» — віртуальні таблиці й спільна проєкція рухів). `AT TIME
 * ZONE` парсер сам перетворює на `pg_catalog.timezone`. Значення те саме, що в
 * `periodFrom`, тож місяць тут і в ключі похідної таблиці збігається.
 */
export function qualifiedPeriodFrom(
  value: string,
  unit: string,
  zone: string
): string {
  return `pg_catalog.date_trunc(${unit}, (${value} AT TIME ZONE ${zone}))::pg_catalog.date`
}

/**
 * Момент початку дати в поясі проєкту — для тіл без `search_path`. Дата
 * приводиться до `timestamp` без поясу до `AT TIME ZONE`, інакше результат
 * залежав би від поясу сесії.
 */
export function qualifiedDayStartFrom(date: string, zone: string): string {
  return `((${date})::pg_catalog.timestamp AT TIME ZONE ${zone})`
}

/**
 * Дата моменту в поясі проєкту («сьогодні», коли мить — `now()`):
 * `now()::date` читав би пояс сесії, а не домену. Мить — фрагмент, щоб перехід
 * часу доводився на літеральних митях.
 */
export function dateInZone(instant: string, zone: string): string {
  return `(${instant} AT TIME ZONE ${zone})::date`
}
