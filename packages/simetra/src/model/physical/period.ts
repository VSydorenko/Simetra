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
 * залежав би від поясу сесії. Де північ повторюється, це друга північ, а не
 * перша мить дати (`firstInstantOf`). Віртуальним таблицям простої форми досить:
 * там вона лише межа індексу із запасом на день, а місяць руху судить ключ
 * похідної таблиці.
 */
export function qualifiedDayStartFrom(date: string, zone: string): string {
  return `((${date})::pg_catalog.timestamp AT TIME ZONE ${zone})`
}

/**
 * Перша мить дати в поясі проєкту — точна межа періоду. Мить перед північчю
 * показує на годиннику, що з північчю сталося:
 * - північ повторюється (01:00 назад на 00:00): `AT TIME ZONE` бере другу, і
 *   перша година дня відійшла б до попередньої дати, всупереч `dateInZone` і
 *   місяцю похідних таблиць, — межа відступає на те, що дня вже минуло;
 * - півночі немає (00:00 вперед на 01:00): `AT TIME ZONE` дає саму мить
 *   переходу, поправка нульова;
 * - стрибок уперед закінчується північчю (23:00 на 00:00): годинник перед нею
 *   ще на 22:59, різниця від'ємна, а північ одна й правильна, — звідси
 *   `greatest`.
 */
export function firstInstantOf(date: string, zone: string): string {
  const midnight = qualifiedDayStartFrom(date, zone)
  const before = `(${midnight} - interval '1 microsecond') AT TIME ZONE ${zone}`
  const passed = `${before} + interval '1 microsecond' - (${date})::timestamp`
  return `(${midnight} - greatest(${passed}, interval '0'))`
}

/**
 * Остання мікросекунда дати в поясі проєкту. Від початку наступної дати, а не
 * «початок + 24 години»: доба переходу часу має 23 чи 25 годин.
 */
export function lastInstantOf(date: string, zone: string): string {
  return `(${firstInstantOf(`${date} + 1`, zone)} - interval '1 microsecond')`
}

/**
 * Дата моменту в поясі проєкту («сьогодні», коли мить — `now()`):
 * `now()::date` читав би пояс сесії, а не домену. Мить — фрагмент, щоб перехід
 * часу доводився на літеральних митях.
 */
export function dateInZone(instant: string, zone: string): string {
  return `(${instant} AT TIME ZONE ${zone})::date`
}
