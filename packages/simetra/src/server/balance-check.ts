import {
  decodeValues,
  isPlainObject,
  metadataRefSchema,
  strictMoment,
  type BalanceRow,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeRegister,
} from "simetra/model"
import { ident, sourceRowProjection } from "./read"
import type { Statement } from "./transaction"

/*
 * Читання для контролю (`docs/architecture/posting.md` «Події й читання для
 * контролю»): розв'язання регістра за посиланнями документа, оператор виклику
 * `<doc>_<reg>_balance_check` і розбір рядків за типами каталогу. Чиста частина
 * — без черги й `ctx`.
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

/** `at` дроту: `"document"` (типово), `"current"` чи `{ date }` — момент ISO з поясом. */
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
 * Виклик функції контролю: рядок — та сама проєкція джерела регістра, що й у
 * серверного читання регістра (`sourceRowProjection`), тож його декодує той
 * самий суворий декодер колонок віртуальної таблиці.
 */
export function balanceCall(
  { reference, table }: BalanceTarget,
  id: string,
  moment: { moment: string; date: string | null }
): Statement {
  const { schema, name } = reference.balanceCheck
  return {
    text:
      `SELECT ${sourceRowProjection(table.columns)} AS row FROM ${ident(schema)}.${ident(name)}` +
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
