import type pg from "pg"
import { compile, type CompiledModel } from "simetra/compiler"
import { TOUCHED_KEYS_SETTING } from "simetra/model"
import { renderDesiredState } from "simetra/schema"
import { expectClean } from "../../src/compiler/__tests__/helpers"

/**
 * Помічники DB-тестів підсумків К4: розгортання фікстури, запис рухів
 * власником (Р-К4-10), множина зачеплених ключів і `verify` — спільні для
 * тестів однієї сесії й паралельних сесій.
 */

async function compiled(files: Map<string, string>): Promise<CompiledModel> {
  const result = await compile(files)
  expectClean(result, { allow: ["rights.scope-kind-unread"] })
  return result.model!
}

/** Компіляція й розгортання моделі `files` від власника; повертає модель. */
export async function deploy(client: pg.Client, files: Map<string, string>) {
  const model = await compiled(files)
  await client.query(renderDesiredState(model).sql)
  return model
}

export type Row = Record<string, unknown>

/** Вставка рядків власником: колонки — з першого рядка. */
export async function insert(
  client: pg.Client,
  table: string,
  rows: readonly Row[]
): Promise<void> {
  const columns = Object.keys(rows[0]!)
  const params: unknown[] = []
  const values = rows.map(
    (row) =>
      `(${columns
        .map((c) => {
          params.push(row[c])
          return `$${params.length}`
        })
        .join(", ")})`
  )
  await client.query(
    `INSERT INTO public.${table} (${columns.join(", ")}) VALUES ${values.join(", ")}`,
    params
  )
}

/** Організація — корінь виду `org` фікстури. */
export async function organization(client: pg.Client): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    "INSERT INTO public.organization (id) VALUES (gen_random_uuid()) RETURNING id"
  )
  return rows[0]!.id
}

/** Проведений документ-реєстратор, вставлений власником (Р-К4-10). */
export async function recorder(
  client: pg.Client,
  org: string
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    "INSERT INTO public.sale (id, org_id, date, posted) VALUES (gen_random_uuid(), $1, now(), true) RETURNING id",
    [org]
  )
  return rows[0]!.id
}

export const JAN = "2026-01-15 12:00:00+00"

/** Рух `Stock`: типово прихід 1 у січні з порожніми вимірами, крім `label`. */
export function stock(
  org: string,
  sale: string,
  line: number,
  overrides: Row = {}
): Row {
  return {
    org_id: org,
    period: JAN,
    recorder_type: "sale",
    recorder_id: sale,
    line_number: line,
    active: true,
    movement_type: "Receipt",
    label: null,
    at: null,
    blob: null,
    amount: null,
    tags: null,
    qty: 1,
    ...overrides,
  }
}

/** Множина зачеплених ключів транзакції: реєстратор → відсортовані коди. */
export async function touched(
  client: pg.Client
): Promise<Record<string, string[]>> {
  const { rows } = await client.query<{ value: string | null }>(
    "SELECT current_setting($1, true) AS value",
    [TOUCHED_KEYS_SETTING]
  )
  const value = rows[0]!.value
  if (value === null || value === "") return {}
  const parsed = JSON.parse(value) as Record<string, string[]>
  return Object.fromEntries(
    Object.entries(parsed).map(([k, codes]) => [k, [...codes].sort()])
  )
}

/** SQLSTATE оператора в точці збереження; `ok` — пройшов. */
export async function attempt(
  client: pg.Client,
  sql: string,
  params: unknown[] = []
): Promise<string> {
  await client.query("SAVEPOINT attempt")
  try {
    await client.query(sql, params)
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT attempt")
    return (error as { code: string }).code
  }
  await client.query("RELEASE SAVEPOINT attempt")
  return "ok"
}

export interface Divergence {
  part: string
  key: Row
  expected: Row | null
  actual: Row | null
}

/** Розбіжності похідних таблиць регістра `table` за його `verify`. */
export async function verify(
  client: pg.Client,
  table: string
): Promise<Divergence[]> {
  const { rows } = await client.query<Divergence>(
    `SELECT part, key, expected, actual FROM public.${table}_totals_verify()`
  )
  return rows
}
