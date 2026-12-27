import { quoteIdent } from "simetra/model"

/** Кіл «`FORCE`, потім звичайний `DROP`»; кожне чекає до 5 с, а тест має свій ліміт. */
const ROUNDS = 2

/** У базі є процес, якого `DROP` не позбувся. */
const BUSY = new Set<unknown>(["42501", "55006"])

/**
 * Drops the test database `name` if it exists — the only way a test drops a
 * database. The caller owns the connection, which is not to `name`.
 *
 * `FORCE` звіряє права на кожен процес у базі й відмовляє `42501`, коли там
 * автовакуум: цей процес не має ролі, тож завершити його може лише
 * суперкористувач. Звичайний `DROP` сам зупиняє автовакуум і до 5 с чекає,
 * доки решта піде. `FORCE` іде першим, бо живих клієнтів тесту він не чекає.
 */
export async function dropTestDatabase(
  client: { query(text: string): Promise<unknown> },
  name: string
): Promise<void> {
  const drop = `DROP DATABASE IF EXISTS ${quoteIdent(name)}`
  let last: unknown
  for (let round = 0; round < ROUNDS; round++)
    for (const sql of [`${drop} WITH (FORCE)`, drop])
      try {
        await client.query(sql)
        return
      } catch (error) {
        if (!BUSY.has((error as { code?: unknown }).code)) throw error
        last = error
      }
  throw new Error(
    `The test database "${name}" is still on the stack: ${(last as Error).message}. ` +
      `Connected to it: ${await connectedTo(client, name)}. ` +
      "Rule: a test closes its own connections before it drops a database. " +
      "Fix: end the client named here (test-database/still-connected).",
    { cause: last }
  )
}

/** Хто ще в базі. Збій цього запиту не ховає відмови `DROP`. */
async function connectedTo(
  client: { query(text: string): Promise<unknown> },
  name: string
): Promise<string> {
  try {
    const answer = await client.query(
      `SELECT pid, coalesce(usename::text, 'no role') AS role, application_name AS app
         FROM pg_catalog.pg_stat_activity
        WHERE datname = '${name.replaceAll("'", "''")}' ORDER BY pid`
    )
    // Помічники тестів віддають і відповідь `pg`, і самі рядки
    const rows = (
      Array.isArray(answer) ? answer : (answer as { rows: unknown[] }).rows
    ) as { pid: number; role: string; app: string }[]
    return (
      rows.map((r) => `pid ${r.pid} (${r.role}, "${r.app}")`).join(", ") ||
      "nobody now"
    )
  } catch (error) {
    return `unknown (${(error as Error).message})`
  }
}
