import {
  decodeValues,
  isPlainObject,
  metadataRefSchema,
  type BalanceRow,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeRegister,
} from "simetra/model"
import { ident, rowProjection } from "./read"
import type { Statement } from "./transaction"

/*
 * Читання для контролю (спека документа §5.5): розв'язання регістра за
 * посиланнями документа, оператор виклику `<doc>_<reg>_balance_check` і
 * розбір рядків за типами каталогу. Чиста частина — без черги й `ctx`.
 */

type Reference = NonNullable<
  NonNullable<RuntimeObject["operations"]>["post"]
>["registers"][number]
type Virtual = RuntimeRegister["virtualTables"][number]

/** A register of the document with its balance virtual table. */
export interface BalanceTarget {
  reference: Reference
  table: Virtual
}

/**
 * Регістр з посилань документа за логічним іменем чи `MetadataRef` (вид і ім'я
 * мусять збігтися); інший — `undefined` (`command.invalid`).
 */
export function targetOf(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  register: unknown
): BalanceTarget | undefined {
  const ref =
    typeof register === "string"
      ? { name: register }
      : metadataRefSchema.safeParse(register).data
  if (ref === undefined) return undefined
  for (const reference of object.operations?.post?.registers ?? []) {
    const entry = catalog.registers?.find((r) => r.id === reference.register)
    const table = entry?.virtualTables.find((t) => t.kind === "balance")
    if (
      entry?.name === ref.name &&
      (!("kind" in ref) || entry.kind === ref.kind) &&
      table !== undefined
    ) {
      return { reference, table }
    }
  }
  return undefined
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/i

/** Справжній день календаря: `2024-02-31` не існує, `Date.parse` його б прийняв. */
const isCalendarDay = (year: number, month: number, day: number): boolean => {
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

/**
 * `at: { date }` дроту → `p_at` функції контролю: лише строгий ISO. Дата
 * `YYYY-MM-DD` — справжній день календаря й означає кінець цього дня за UTC
 * («рухи до дати включно», спека документа §5.5); момент `YYYY-MM-DDTHH:MM[:SS[.f]]`
 * мусить мати явний пояс (`Z` чи `±HH:MM`): без нього база взяла б пояс сесії.
 * Усе інше (`"1"`, `"March 7"`, `2024-02-31`) — `undefined`, тобто
 * `command.invalid`, а не `22008` з бази.
 */
function strictMoment(text: string): string | undefined {
  const day = ISO_DATE.exec(text)
  if (day !== null) {
    return isCalendarDay(+day[1]!, +day[2]!, +day[3]!)
      ? `${text}T23:59:59.999999Z`
      : undefined
  }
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

/** `at` дроту: `"document"` (типово), `"current"` чи `{ date }` строгого ISO. */
export function momentOf(
  at: unknown
):
  { moment: "document" | "current" | "date"; date: string | null } | undefined {
  if (at === undefined || at === "document") {
    return { moment: "document", date: null }
  }
  if (at === "current") return { moment: "current", date: null }
  if (
    isPlainObject(at) &&
    Object.keys(at).join() === "date" &&
    typeof at.date === "string"
  ) {
    const date = strictMoment(at.date)
    return date === undefined ? undefined : { moment: "date", date }
  }
  return undefined
}

/**
 * Виклик функції контролю: рядок — проєкція картки читання (`to_jsonb` і
 * `numeric`/`bigint` текстом, Рт1), тож його декодує той самий декодер, що й
 * рядок читання.
 */
export function balanceCall(
  { reference, table }: BalanceTarget,
  id: string,
  moment: { moment: string; date: string | null }
): Statement {
  const { schema, name } = reference.balanceCheck
  return {
    text:
      `SELECT ${rowProjection(table.columns)} AS row FROM ${ident(schema)}.${ident(name)}` +
      "($1::uuid, $2::text, $3::timestamptz) t",
    params: [id, moment.moment, moment.date],
  }
}

/**
 * Рядки бази за логічними іменами колонок віртуальної таблиці — суворий
 * декодер читання. Рядок не тієї форми чи значення поза каталогом —
 * `undefined` (аномалія, `command.internal`).
 */
export function decodeBalanceRows(
  { table }: BalanceTarget,
  rows: readonly Record<string, unknown>[]
): BalanceRow[] | undefined {
  try {
    return rows.map((row) => {
      if (typeof row.row !== "string") throw new Error("row is not text")
      const raw = JSON.parse(row.row) as unknown
      if (!isPlainObject(raw)) throw new Error("row is not an object")
      return decodeValues(table.columns, raw, { strict: true })
    })
  } catch {
    return undefined
  }
}
