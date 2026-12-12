// Пул ідентичності й інстанс Better Auth застосунку (спека тестового входу §1). Better Auth не
// залежність входу: тип фабрики структурний, лише те, що вхід читає.
import pg from "pg"
import { parseIntoClientConfig } from "pg-connection-string"
import { PROVIDER_IDENTITY_SOURCES } from "simetra/model"
import { assertDevelopmentDatabase, assertLocalHost } from "./development"
import { TestingError } from "./errors"

/** The session cookie attributes of a Better Auth instance the entry reads. */
export interface TestingAuthCookieAttributes {
  readonly domain?: string
  readonly path?: string
  readonly secure?: boolean
  readonly httpOnly?: boolean
  readonly sameSite?: string
}

/**
 * The part of a Better Auth context (`await auth.$context`) the testing entry
 * uses: schema migration, the database adapter, password hashing, the
 * session cookie and its signing secret.
 */
export interface TestingAuthContext {
  runMigrations(): Promise<void>
  readonly secret: string
  /** The instance's static `baseURL` origin; empty when it is dynamic. */
  readonly baseURL: string
  readonly adapter: {
    create(data: {
      model: "user"
      data: {
        name: string
        email: string
        emailVerified: boolean
        createdAt: Date
        updatedAt: Date
      }
    }): Promise<{ id: string; email: string }>
  }
  readonly internalAdapter: {
    linkAccount(account: {
      userId: string
      providerId: string
      accountId: string
      password: string
    }): Promise<unknown>
    createSession(userId: string): Promise<{ token: string; expiresAt: Date }>
  }
  readonly password: { hash(password: string): Promise<string> }
  readonly authCookies: {
    readonly sessionToken: {
      readonly name: string
      readonly attributes: TestingAuthCookieAttributes
    }
  }
}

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
  readonly $context: Promise<TestingAuthContext>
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
  // Конфігурація — розбором `pg`, а не `new URL(url)`: `URL` не розбирає
  // форму libpq з порожнім хостом (`user:pw@/db?host=/sock`), а його
  // `ERR_INVALID_URL` несе весь рядок з паролем; `pg` свою помилку редагує
  const pool = new pg.Pool({
    ...parseIntoClientConfig(url),
    options: `-c search_path=${PROVIDER_IDENTITY_SOURCES.postgres.table.schema}`,
    max: 2,
  })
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

/**
 * Контекст інстансу фабрики на пулі ідентичності бази `url` — один шлях для
 * міграції й ідентичності: база перевіряється на з'єднанні пулу до інстансу
 * фабрики і ще раз перед записом `fn` — ініціалізація інстансу між ними лише
 * читає.
 */
export async function withAuthContext<T>(
  url: string,
  factory: TestingAuthFactory,
  fn: (ctx: TestingAuthContext) => Promise<T>
): Promise<T> {
  // Хост — до пулу: інакше чужий хост отримав би з'єднання з паролем входу
  // раніше за перевірку на ньому, а `new URL` пулу кинув би рядок з паролем
  assertLocalHost(url)
  const pool = identityPool(url)
  try {
    await assertIdentityPool(pool)
    const ctx = await authOn(factory, pool).$context
    await assertIdentityPool(pool)
    return await fn(ctx)
  } finally {
    await pool.end()
  }
}
