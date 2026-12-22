// Фабрика Better Auth тестів споживача — за зразком `authOptions` шаблону й
// фікстури DB-тестів designer (`src/__tests__/support/testing-entry.ts`):
// сирий `Pool` як `database`, пароль без реєстрації, ліміт `/sign-in/email` у
// базі. Файл виконує лише стороння тека сценарію пакування, тож Better Auth —
// залежність споживача, а не designer.
import { betterAuth } from "better-auth"
import { anonymous } from "better-auth/plugins"
import pg from "pg"

export const APP_ORIGIN = "http://localhost:3000"

/** Інстанс застосунку на пулі `pool`, як його будує хост шаблону. */
export function appAuth(pool) {
  return betterAuth({
    database: pool,
    baseURL: APP_ORIGIN,
    trustedOrigins: [APP_ORIGIN],
    secret: "simetra-packaging-better-auth-secret-0123456789",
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
      database: { generateId: "uuid" },
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax" },
    },
    // Інстанс будується до міграції своїх таблиць (відома межа спеки §2)
    logger: { disabled: true },
  })
}

export const appFactory = (pool) => appAuth(pool)

const foreignPools = []

/**
 * Фабрика, чий інстанс тримає власний пул до тієї самої бази, а не переданий:
 * вхід мусить відмовити `testing.auth-pool`, бо перевірено лише переданий.
 */
export const foreignPoolFactory = (pool) => {
  // Пароль у `pool.options` неперелічуваний: без явного поля пул не увійшов
  // би, і відмова нічого б не доводила про запис
  const own = new pg.Pool({ ...pool.options, password: pool.options.password })
  foreignPools.push(own)
  return appAuth(own)
}

export const endForeignPools = () =>
  Promise.all(foreignPools.splice(0).map((p) => p.end()))
