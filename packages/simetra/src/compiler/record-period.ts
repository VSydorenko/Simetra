import { quoteIdent } from "simetra/model"
import type { ParsedObject } from "./stages/files"
import { sqlLiteral } from "./stages/model"

/** Без періоду й «за реєстратором»: момент зберігається як є. */
const UNTRUNCATED: ReadonlySet<string> = new Set(["NonPeriodic", "Recorder"])

/**
 * Момент запису регістра: періодичний регістр відомостей зберігає його
 * обрізаним до своєї періодичності в поясі проєкту (спека регістрів §7), решта —
 * як є. Одне джерело для рухів і ядра набору записів: інакше той самий день
 * дав би різні ключі залежно від того, хто пише.
 */
export function recordMoment(
  register: Pick<ParsedObject, "data">,
  moment: string,
  timezone: string
): string {
  const { periodicity } = register.data as { periodicity?: string }
  return periodicity === undefined || UNTRUNCATED.has(periodicity)
    ? moment
    : `date_trunc('${periodicity.toLowerCase()}', ${moment}, ${sqlLiteral(timezone)})`
}

/** Умова `CHECK` періоду; `undefined` — момент зберігається без обрізання. */
export function periodCheckExpression(
  register: Pick<ParsedObject, "data">,
  column: string,
  timezone: string
): string | undefined {
  const moment = quoteIdent(column)
  const truncated = recordMoment(register, moment, timezone)
  return truncated === moment ? undefined : `${moment} = ${truncated}`
}
