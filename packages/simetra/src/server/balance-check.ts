import {
  isPlainObject,
  metadataRefSchema,
  type BalanceRow,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeRegister,
} from "simetra/model"
import { ident } from "./read"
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
 * Регістр з посилань документа за логічним іменем чи `MetadataRef`; інший —
 * `undefined` (`command.invalid`). Вид посилання каталог регістра не несе, тож
 * збіг — за іменем: посилання документа однозначні в межах його регістрів.
 */
export function targetOf(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  register: unknown
): BalanceTarget | undefined {
  const name =
    typeof register === "string"
      ? register
      : metadataRefSchema.safeParse(register).data?.name
  if (name === undefined) return undefined
  for (const reference of object.operations?.post?.registers ?? []) {
    const entry = catalog.registers?.find((r) => r.id === reference.register)
    const table = entry?.virtualTables.find((t) => t.kind === "balance")
    if (entry?.name === name && table !== undefined) {
      return { reference, table }
    }
  }
  return undefined
}

/** `at` дроту: тип дати не перевіряє нічого, окрім того, що база її прийме. */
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
    typeof at.date === "string" &&
    !Number.isNaN(Date.parse(at.date))
  ) {
    return { moment: "date", date: at.date }
  }
  return undefined
}

/**
 * Виклик функції контролю. Усі колонки йдуть текстом: `numeric` і `bigint`
 * інакше пройшли б через число драйвера з утратою (Рт1), а розбір за типом
 * каталогу — в {@link decodeBalanceRows}.
 */
export function balanceCall(
  { reference, table }: BalanceTarget,
  id: string,
  moment: { moment: string; date: string | null }
): Statement {
  const columns = table.columns.map(
    (c) => `c.${ident(c.column)}::text AS ${ident(c.name)}`
  )
  const { schema, name } = reference.balanceCheck
  return {
    text:
      `SELECT ${columns.join(", ")} FROM ${ident(schema)}.${ident(name)}` +
      "($1::uuid, $2::text, $3::timestamptz) c",
    params: [id, moment.moment, moment.date],
  }
}

const INTEGER_TYPES = /^(smallint|integer|int|int2|int4)$/
const FLOAT_TYPES = /^(real|float4|float8|double precision)$/

function valueOf(type: string, text: string): unknown {
  const sql = type.trim().toLowerCase()
  if (INTEGER_TYPES.test(sql) || FLOAT_TYPES.test(sql)) return Number(text)
  if (sql === "boolean" || sql === "bool") return text === "t"
  if (sql === "uuid") return text.toLowerCase()
  // `numeric` і `bigint` лишаються рядком десяткового запису: число драйвера
  // втратило б точність (Рт1); решта типів — текст бази.
  return text
}

/**
 * Рядки бази за логічними іменами колонок віртуальної таблиці. Рядок не тієї
 * форми — `undefined` (аномалія).
 */
export function decodeBalanceRows(
  { table }: BalanceTarget,
  rows: readonly Record<string, unknown>[]
): BalanceRow[] | undefined {
  const decoded: BalanceRow[] = []
  for (const row of rows) {
    const out: BalanceRow = {}
    for (const { name, type } of table.columns) {
      const cell = row[name]
      if (cell === null) out[name] = null
      else if (typeof cell === "string") out[name] = valueOf(type, cell)
      else return undefined
    }
    decoded.push(out)
  }
  return decoded
}
