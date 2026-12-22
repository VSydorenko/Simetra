/**
 * Whether a database carries the development flag: the database-level
 * setting `simetra.environment = 'development'` (`ALTER DATABASE … SET`,
 * `pg_db_role_setting` with `setrole = 0`). `$1` names the database through
 * the shared catalog (`pg_database`); `NULL` means the current database of the
 * connection. Returns one row `{ development: boolean, database: string }`;
 * `database` is the name that was checked.
 *
 * Spec: docs/superpowers/specs/2026-11-30-consumer-testing-design.md §3.
 */
// Ознаку судить сама база: `current_setting` підробляє `options=-c …` рядка
// підключення, а налаштування ролі (`setrole ≠ 0`, зокрема `IN DATABASE`)
// ставить і не оператор. Один запит на всіх, хто пише лише в базу розробника
export const DEVELOPMENT_DATABASE_SQL = `SELECT EXISTS (
  SELECT FROM pg_catalog.pg_db_role_setting d
  JOIN pg_catalog.pg_database b ON b.oid = d.setdatabase
  WHERE b.datname = COALESCE($1::pg_catalog.name, pg_catalog.current_database())
    AND d.setrole = 0
    AND 'simetra.environment=development' = ANY (d.setconfig)) AS development,
  COALESCE($1::pg_catalog.name, pg_catalog.current_database())::text AS database`
