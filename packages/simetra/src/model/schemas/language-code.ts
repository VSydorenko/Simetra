/**
 * Підмножина BCP 47 «мова[-Script][-REGION]» (спека багатомовності §5.2). Одне
 * джерело для CHECK `code` ролі `languages` (T0 `kinds/catalog.ts`) і поля
 * `primaryDataLanguage` проєкту: POSIX-регекс Postgres і JS-регекс тут збігаються.
 */
export const LANGUAGE_CODE_PATTERN =
  "^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?$"

/**
 * Канонічний запис мови сортування або `undefined`, коли форма хибна чи рушій
 * такої мови не знає. Неканонічне `iw` Postgres записав би як `he`, і база не
 * збігалася б із власним проєктом.
 */
export function canonicalSortLanguage(value: string): string | undefined {
  if (!new RegExp(LANGUAGE_CODE_PATTERN).test(value)) return undefined
  try {
    const [canonical] = Intl.Collator.supportedLocalesOf(value)
    return canonical
  } catch {
    // Форма збіглася, а тег BCP 47 хибний.
    return undefined
  }
}
