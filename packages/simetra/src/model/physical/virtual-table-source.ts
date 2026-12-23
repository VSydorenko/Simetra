import type { PgQualifiedName } from "../schemas/custom-table"
import { quoteIdent } from "./pg-names"

/**
 * Колляція колонки мітки поліморфної пари (`<ім'я>_type`): мітки порівнюються
 * побайтово, порядок і рівність не залежать від колляції бази.
 */
export const PAIR_LABEL_COLLATION = {
  name: "C",
} as const satisfies PgQualifiedName

/** Колонка результату віртуальної таблиці регістра. */
export interface VirtualTableSourceColumn {
  name: string
  /** Колляція колонки таблиці, якщо вона не типова. */
  collation?: PgQualifiedName
}

/**
 * Джерело `FROM` над викликом віртуальної таблиці регістра (без псевдоніма);
 * одна форма для читання сервера і для контролю залишку. `RETURNS TABLE` не
 * несе колляції колонок, тож без цієї форми умова й код ключа над міткою пари
 * не збігаються з індексами, а порядок рядків — з порядком таблиці. Немає
 * колонок з колляцією — сам виклик. Колонки — лише з псевдонімом: у plpgsql
 * голе ім'я збіглося б зі змінною.
 */
export function virtualTableSource(
  call: string,
  columns: readonly VirtualTableSourceColumn[]
): string {
  if (columns.every((c) => c.collation === undefined)) return call
  const list = columns.map(({ name, collation }) => {
    const column = quoteIdent(name)
    return collation === undefined
      ? `s.${column}`
      : `s.${column} COLLATE ${quoteIdent(collation.schema ?? "pg_catalog")}.${quoteIdent(collation.name)} AS ${column}`
  })
  return `(SELECT ${list.join(", ")} FROM ${call} s)`
}
