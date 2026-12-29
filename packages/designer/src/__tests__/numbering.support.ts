import { expect } from "vitest"
import { query } from "./support/db"

/**
 * Рядок без номера на таблиці `app.<table>` з увімкненою нумерацією — такий
 * лишає перенесення даних: вставка повз тригер призначення.
 */
export async function insertUnnumbered(
  url: string,
  table: string
): Promise<void> {
  const [trigger] = await query<{ name: string }>(
    url,
    `select tgname as name from pg_trigger
      where tgrelid = $1::regclass and tgfoid = 'simetra.number_assign()'::regprocedure`,
    [`app.${table}`]
  )
  await query(
    url,
    `alter table app.${table} disable trigger ${trigger!.name};
     insert into app.${table} (id, description) values (gen_random_uuid(), 'unnumbered');
     alter table app.${table} enable trigger ${trigger!.name};`
  )
  // Без цього порожній номер після плану нічого б не доводив
  expect(
    await query(
      url,
      `select code from app.${table} where description = 'unnumbered'`
    )
  ).toEqual([{ code: null }])
}
