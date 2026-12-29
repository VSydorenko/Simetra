import { expect } from "vitest"
import { query } from "./support/db"

/** Тригер призначення номера таблиці — за функцією, а не за назвою. */
export async function assignTrigger(
  url: string,
  table: string
): Promise<{ name: string; enabled: string }> {
  const [trigger] = await query<{ name: string; enabled: string }>(
    url,
    `select tgname as name, tgenabled as enabled from pg_trigger
      where tgrelid = $1::regclass and tgfoid = 'simetra.number_assign()'::regprocedure`,
    [table]
  )
  if (trigger === undefined) throw new Error(`${table} assigns no numbers`)
  return trigger
}

/**
 * Рядок `id` без номера на таблиці `table` (зі схемою) з увімкненою
 * нумерацією — такий лишає перенесення даних: вставка повз тригер
 * призначення. Стан звірено тут, інакше порожній номер після плану нічого б
 * не доводив.
 */
export async function insertUnnumbered(
  url: string,
  table: string,
  id: string,
  insert = `insert into ${table} (id, description) values ('${id}', 'unnumbered')`
): Promise<void> {
  const { name } = await assignTrigger(url, table)
  await query(
    url,
    `alter table ${table} disable trigger ${name};
     ${insert};
     alter table ${table} enable trigger ${name};`
  )
  expect(await assignTrigger(url, table)).toEqual({ name, enabled: "O" })
  expect(
    await query(url, `select code from ${table} where id = $1`, [id])
  ).toEqual([{ code: null }])
}
