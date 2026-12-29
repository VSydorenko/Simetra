import type pg from "pg"
import { jsonbBuildObject } from "simetra/model"

/**
 * Колонка, яка в таблиці є, а в моделі — ні: так стоїть стара колонка, доки
 * розробник її не прибере (спека промоції §5). Значення-мітка — типове, тож її
 * має кожен рядок, наявний і новий; у відповіді платформи мітки бути не може.
 */
export const OUTSIDE_COLUMN = "simetra_old_note"
export const OUTSIDE_MARK = "leaked-mark"

/** Додає колонку поза моделлю таблицям `public`; прибирає її той, хто відкликав транзакцію. */
export async function addOutsideColumn(
  client: pg.Client,
  ...tables: readonly string[]
): Promise<void> {
  // Подія відкладеної перевірки засіву не дала б змінити таблицю.
  await client.query("SET CONSTRAINTS ALL IMMEDIATE")
  await client.query("SET CONSTRAINTS ALL DEFERRED")
  for (const table of tables)
    await client.query(
      `ALTER TABLE public.${table} ADD COLUMN ${OUTSIDE_COLUMN} text NOT NULL DEFAULT '${OUTSIDE_MARK}'`
    )
  // Засів у цій самій транзакції вже кликав тригер номера, а він тримає в кеші
  // стару форму рядка таблиці (`22P07`). Нове тіло кеш скидає; окрема сесія
  // застосунку такого кешу не має.
  const { rows } = await client.query<{ body: string }>(
    "SELECT pg_get_functiondef(p.oid) AS body FROM pg_proc p WHERE p.oid = to_regprocedure('simetra.number_assign()')"
  )
  for (const { body } of rows) await client.query(body)
}

/**
 * Рядок `r` таблиці так, як його кодує `to_jsonb` цілого рядка: еталон форми,
 * незалежний від переліку колонок. Без колонки поза моделлю й нормалізованих
 * колонок пошуку; `numeric` і `bigint` — текстом, бо так їх віддає ядро й картка.
 */
export async function wholeRowSql(
  client: pg.Client,
  table: string
): Promise<string> {
  const { rows } = await client.query<{
    name: string
    type: string
    search: boolean
  }>(
    `SELECT attname AS name, format_type(atttypid, NULL) AS type,
            attgenerated <> '' AND attname LIKE '%\\_search' AS search
       FROM pg_attribute
      WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped`,
    [`public.${table}`]
  )
  const hidden = [
    OUTSIDE_COLUMN,
    ...rows.filter((c) => c.search).map((c) => c.name),
  ]
  const texts = rows.flatMap(({ name, type }) => {
    const match = /^(?:numeric|bigint)(\[\])?$/.exec(type)
    return match === null
      ? []
      : [`'${name}', r."${name}"::text${match[1] ?? ""}`]
  })
  const whole = `to_jsonb(r.*)${hidden.map((name) => ` - '${name}'`).join("")}`
  return texts.length === 0
    ? `(${whole})`
    : `(${whole} || ${jsonbBuildObject(texts)})`
}
