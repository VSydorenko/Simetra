/*
 * Строгий розбирач моменту: один для `ctx.balances` `{ date }` (T3) і для
 * параметрів `at`, `from`, `to` читання регістра (T0) — два розбирачі
 * розійшлися б у межах моменту.
 */

const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/i

/**
 * Справжній день календаря: `2024-02-31` не існує, `Date.parse` його б прийняв.
 * `setUTCFullYear`, а не `Date.UTC`: той читає роки 0–99 як 1900–1999.
 */
const isCalendarDay = (year: number, month: number, day: number): boolean => {
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

/**
 * `at: { date }` дроту → `p_at` функції контролю: лише момент ISO з явним
 * поясом (`YYYY-MM-DDTHH:MM[:SS[.f]]` і `Z` чи `±HH:MM`) і справжнім днем
 * календаря. Дата без часу відмовляє: день у платформі визначає часовий пояс
 * проєкту, якого T3 не бачить, а пояс сесії бази дав би довільну межу. Усе
 * інше (`"1"`, `"March 7"`, `2024-02-31`, `2024-02-29`) — `undefined`, тобто
 * `command.invalid`, а не `22008` з бази.
 */
export function strictMoment(text: string): string | undefined {
  const time = ISO_DATE_TIME.exec(text)
  if (time === null) return undefined
  const [
    ,
    year,
    month,
    date,
    hours,
    minutes,
    seconds,
    offsetHours,
    offsetMinutes,
  ] = time
  return isCalendarDay(+year!, +month!, +date!) &&
    +hours! <= 23 &&
    +minutes! <= 59 &&
    +(seconds ?? 0) <= 59 &&
    +(offsetHours ?? 0) <= 15 &&
    +(offsetMinutes ?? 0) <= 59
    ? text
    : undefined
}
