// Спільне для DB-тестів входу `testing`: адмін стека, проєкт шаблону, паролі
// ролей входу й фабрика Better Auth за зразком шаблону.
import { resolve } from "node:path"
import { withDatabaseName } from "@supabase/pg-delta"
import { betterAuth } from "better-auth"
import { anonymous } from "better-auth/plugins"
import type pg from "pg"
import {
  devSecret,
  LOGIN_SECRETS_FILE,
  testSuperuserUrl,
} from "../../../../simetra/test/support"
import type { TestingAuthFactory } from "../../testing/auth-pool"
import type { TestingLogins } from "../../testing/run-database"
import { query } from "./db"

export const PROJECT = resolve(
  __dirname,
  "../../../../create-simetra-app/template/metadata"
)
// Ознаку бази обслуговування ставить `db:pg:start` (`dev-environment.sql`)
export const ADMIN = withDatabaseName(testSuperuserUrl(), "postgres")

export const logins = (): TestingLogins => ({
  owner: devSecret("SIMETRA_OWNER_DEV_PASSWORD", LOGIN_SECRETS_FILE),
  auth: devSecret("SIMETRA_AUTH_DEV_PASSWORD", LOGIN_SECRETS_FILE),
  runtime: devSecret("SIMETRA_RUNTIME_DEV_PASSWORD", LOGIN_SECRETS_FILE),
  signals: devSecret("SIMETRA_SIGNALS_DEV_PASSWORD", LOGIN_SECRETS_FILE),
})

export const refusal = (code: string) => ({ name: "TestingError", code })

export const APP_ORIGIN = "http://localhost:3000"
export const CLIENT_IP_HEADER = "x-simetra-client-ip"

/**
 * Фабрика за зразком `authOptions` шаблону: сирий `Pool` як `database`,
 * пароль без реєстрації, `validateUserInfo` на створенні запису, ліміт
 * `/sign-in/email` у базі за IP із заголовка хоста.
 */
export function appAuth(pool: pg.Pool, extra: Record<string, unknown> = {}) {
  return betterAuth({
    database: pool,
    baseURL: APP_ORIGIN,
    trustedOrigins: [APP_ORIGIN],
    secret: "simetra-test-better-auth-secret-0123456789",
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      requireEmailVerification: true,
    },
    user: {
      validateUserInfo: ({ user, source }) =>
        source.action === "create-user" && user.emailVerified !== true
          ? {
              error: "email_not_verified",
              errorDescription:
                "The email is not verified, so no user was created. A new user needs a verified email (emailVerified === true); verify the email with the provider, or use a sign-in method that verifies it. (email_not_verified)",
            }
          : undefined,
    },
    plugins: [anonymous()],
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: { "/sign-in/email": { window: 60, max: 5 } },
    },
    advanced: {
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      database: { generateId: "uuid" },
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax" },
    },
    // Інстанс будується до міграції (спека §2), і звірка схеми на старті
    // лаяла б у лог відсутніми таблицями, які міграція саме створює
    logger: { disabled: true },
    ...extra,
  })
}

export const appFactory: TestingAuthFactory = (pool) => appAuth(pool)

/** База, до якої веде пул фабрики, — без доступу до її типів. */
export const databaseOfPool = (pool: pg.Pool): string => pool.options.database!

export const resetFlag = (database: string) =>
  query(ADMIN, `ALTER DATABASE "${database}" RESET simetra.environment`).then(
    () => undefined
  )
