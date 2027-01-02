import { quoteIdent } from "simetra/model"
import {
  fillTable,
  keyValue,
  qualified,
  writtenTables,
  type GroupMove,
  type GroupTable,
} from "./group-move"

/**
 * Збереження рядків групи (спека промоції §7.2): старі ключі живуть у
 * тимчасовій таблиці до кінця кроків. У таблиці з обчисленими значеннями їх уже
 * тримає `fillTable`, решта дістає таку саму з самими ключами. Репетиція
 * запам'ятовує ще й старі значення колонок, яких перехід не міняє.
 */

/** Колонки, що лишаються в таблиці під новою назвою. */
export const stayingColumns = (
  t: GroupTable
): { from: string; to: string }[] => [...t.kept, ...t.deferred]

/** `i` — номер таблиці в групі, а не номер `fillTable`. */
export const keptTable = (i: number): string =>
  quoteIdent(`simetra_kept_${i + 1}`)

/** Рядок `t` і його старий ключ; `side` — у чиїх назвах рядок. */
export const keyMatch = (
  t: GroupTable,
  kept: string,
  side: "from" | "to" = "to"
): string => {
  const now = new Map(stayingColumns(t).map((c) => [c.from, c[side]]))
  return t.key
    .map(
      (c, i) =>
        `t.${quoteIdent(now.get(c)!)} OPERATOR(pg_catalog.=) ${kept}.k${i + 1}`
    )
    .join(" AND ")
}

export interface KeptRows {
  table: GroupTable
  /** Ім'я тимчасової таблиці й оператор, що її створює у старих назвах. */
  create?: { name: string; sql: string }
  /** Рядки до й після, зниклі й нові ключі — у нових назвах. */
  keys: string
  /** `c<n>` — скільки рядків змінили `stayingColumns[n]`; лише репетиція. */
  values?: string
}

/** Тексти за таблицями групи. `values` — чи порівнювати значення. */
export function keptRows(move: GroupMove, values: boolean): KeptRows[] {
  const written = writtenTables(move)
  return move.tables.map((t, i) => {
    const n = written.indexOf(t)
    const own = `pg_temp.${keptTable(i)}`
    const keys = n < 0 ? own : `pg_temp.${fillTable(n)}`
    const staying = stayingColumns(t)
    const now = qualified(t.schema, t.to)
    const columns = [
      ...t.key.map((c, k) => `${keyValue(t, c, "t")} AS k${k + 1}`),
      // Номер рядка — для «хто скільки бачить» (`group-access.ts`)
      ...(values
        ? [
            "(pg_catalog.row_number() OVER () OPERATOR(pg_catalog.-) 1)::pg_catalog.int4 AS n",
            ...staying.map(
              (c, k) => `t.${quoteIdent(c.from)}::pg_catalog.text AS o${k + 1}`
            ),
          ]
        : []),
    ]
    return {
      table: t,
      ...(n >= 0 && !values
        ? {}
        : {
            create: {
              name: own,
              sql: `CREATE TEMP TABLE ${keptTable(i)} ON COMMIT DROP AS SELECT ${columns.join(", ")} FROM ${qualified(t.schema, t.from)} AS t`,
            },
          }),
      // Кількості окремо від множини: знятий ключ допустив би два рядки з одним
      // старим ключем
      keys: `SELECT (SELECT pg_catalog.count(*) FROM ${keys}) AS was, (SELECT pg_catalog.count(*) FROM ${now}) AS now, (SELECT pg_catalog.count(*) FROM ${keys} AS k WHERE NOT EXISTS (SELECT 1 FROM ${now} AS t WHERE ${keyMatch(t, "k")})) AS lost, (SELECT pg_catalog.count(*) FROM ${now} AS t WHERE NOT EXISTS (SELECT 1 FROM ${keys} AS k WHERE ${keyMatch(t, "k")})) AS added`,
      // Текстом: рівності не має, наприклад, `json`, а колонка старого типу в
      // тимчасовій таблиці не дала б плану зняти домен
      ...(values
        ? {
            values: `SELECT ${staying
              .map(
                (c, k) =>
                  `pg_catalog.count(*) FILTER (WHERE t.${quoteIdent(c.to)}::pg_catalog.text IS DISTINCT FROM k.o${k + 1}) AS c${k}`
              )
              .join(
                ", "
              )} FROM ${now} AS t JOIN ${own} AS k ON ${keyMatch(t, "k")}`,
          }
        : {}),
    }
  })
}
