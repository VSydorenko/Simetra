import type pg from "pg"

/**
 * Відмова Postgres у формі, якою кейси нумерації її порівнюють: код і місце
 * (обмеження, таблиця, колонка), без значення номера
 * (`docs/architecture/numbering.md` «Лічильник і реєстр номерів»).
 */
export interface Refusal {
  code: string
  message: string
  constraint?: string
  table?: string
  schema?: string
  column?: string
  detail?: string
  hint?: string
}

export function refusalOf(error: unknown): Refusal {
  const e = error as pg.DatabaseError
  return {
    code: e.code ?? "",
    message: e.message,
    ...(e.constraint === undefined ? {} : { constraint: e.constraint }),
    ...(e.table === undefined ? {} : { table: e.table }),
    ...(e.schema === undefined ? {} : { schema: e.schema }),
    ...(e.column === undefined ? {} : { column: e.column }),
    ...(e.detail === undefined ? {} : { detail: e.detail }),
    ...(e.hint === undefined ? {} : { hint: e.hint }),
  }
}

/** Оператор у точці збереження: `ok` або відмова; транзакція лишається живою. */
export async function attempt(
  client: pg.Client,
  sql: string,
  params: unknown[] = []
): Promise<"ok" | Refusal> {
  await client.query("SAVEPOINT attempt")
  try {
    await client.query(sql, params)
    await client.query("RELEASE SAVEPOINT attempt")
    return "ok"
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT attempt")
    return refusalOf(error)
  }
}
