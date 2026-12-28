import type pg from "pg"
import { asStackSuperuser } from "./connection"

/**
 * Вирок `plpgsql_check` кожного тіла `public.<таблиця><suffix>`: ловить і
 * гілку, якої не виконує жоден кейс. Розширення ставить суперкористувач.
 */
export async function bodyErrors(client: pg.Client, suffix: string) {
  await asStackSuperuser(client, () =>
    client.query(
      "CREATE EXTENSION IF NOT EXISTS plpgsql_check SCHEMA extensions"
    )
  )
  const { rows } = await client.query<{ name: string; errors: string[] }>(
    `SELECT p.proname AS name,
            ARRAY(SELECT c.message FROM extensions.plpgsql_check_function_tb(p.oid::regprocedure) c WHERE c.level = 'error') AS errors
       FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND right(p.proname, length($1)) = $1
      ORDER BY p.proname`,
    [suffix]
  )
  return {
    names: rows.map((r) => r.name),
    failed: rows.filter((r) => r.errors.length > 0),
  }
}
