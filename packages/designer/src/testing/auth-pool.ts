// Пул ідентичності й інстанс Better Auth застосунку (Р-Т1-8). Better Auth не
// залежність входу: тип фабрики структурний, лише те, що вхід читає.
import pg from "pg"
import { PROVIDER_IDENTITY_SOURCES } from "simetra/model"
import { assertDevelopmentDatabase } from "./development"
import { TestingError } from "./errors"

/**
 * The part of an application's Better Auth instance the testing entry reads:
 * `options.database` and `options.secondaryStorage` (to prove where it
 * writes) and `$context`.
 */
export interface TestingAuth {
  readonly options: {
    readonly database?: unknown
    readonly secondaryStorage?: unknown
  }
  readonly $context: Promise<{ runMigrations(): Promise<void> }>
}

/**
 * Builds the application's Better Auth instance on the given pool. The
 * instance must use that very pool as `database` and have no
 * `secondaryStorage`; otherwise the entry refuses with `testing.auth-pool`.
 * `prepareRunTemplate` builds the instance before migrating its tables,
 * so a test factory may set `advanced.database.validateSchema: false` (or a
 * `logger`) to avoid Better Auth's one-off schema-mismatch log.
 */
export type TestingAuthFactory = (pool: pg.Pool) => TestingAuth

/**
 * Пул входу ідентичності до бази `url` зі схемою ідентичності в `search_path`
 * опцією з'єднання — так його будує й хост шаблону.
 */
export function identityPool(url: string): pg.Pool {
  const dsn = new URL(url)
  dsn.searchParams.set(
    "options",
    `-c search_path=${PROVIDER_IDENTITY_SOURCES.postgres.table.schema}`
  )
  const pool = new pg.Pool({ connectionString: dsn.toString(), max: 2 })
  // Обрив простого клієнта не має валити процес тестів: причина дійде запитом
  pool.on("error", () => {})
  return pool
}

/**
 * Інстанс фабрики на `pool`, лише якщо він пише туди, куди вхід перевірив:
 * `database` — сам `pool`, і жодного `secondaryStorage` — `createSession`
 * дзеркалить сесію туди за будь-якого `storeSessionInDatabase`.
 */
export function authOn(
  factory: TestingAuthFactory,
  pool: pg.Pool
): TestingAuth {
  const auth = factory(pool)
  if (
    auth.options.database !== pool ||
    auth.options.secondaryStorage !== undefined
  )
    throw new TestingError(
      "testing.auth-pool",
      "Refused: the auth factory must build its Better Auth instance with `database` set to the pool it is given and without `secondaryStorage`; otherwise accounts and sessions would be written outside the checked development database. Nothing changed."
    )
  return auth
}

/**
 * Перевірка бази на з'єднанні пулу ідентичності — до першого запису
 * інстансу. Пул веде на одну базу за одним DSN, тож перевірене з'єднання —
 * та сама база, куди пишуть інші з'єднання пулу.
 */
export async function assertIdentityPool(pool: pg.Pool): Promise<void> {
  const client = await pool.connect()
  try {
    await assertDevelopmentDatabase(client)
  } finally {
    client.release()
  }
}
