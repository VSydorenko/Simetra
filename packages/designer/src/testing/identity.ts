// Ідентичність прогону (спека тестового входу §2, Р-Т1-6…8): користувач і
// сесія інстансом фабрики застосунку на пулі ідентичності перевіреної бази,
// без відкритих шляхів `/sign-up` і `/sign-in/*`.
import { randomBytes } from "node:crypto"
import {
  type TestingAuthContext,
  type TestingAuthFactory,
  withAuthContext,
} from "./auth-pool"
import { TestingError } from "./errors"
import type { RunDatabase } from "./run-database"

/** A user made by {@link createTestUser}. */
export interface TestUser {
  id: string
  /** The stored email (Better Auth lowercases it). */
  email: string
  /** The password of the user's credential account. */
  password: string
}

/** A session cookie in the form of Playwright `storageState` cookies. */
export interface TestSessionCookie {
  name: string
  value: string
  domain: string
  path: string
  /** Unix time in seconds. */
  expires: number
  httpOnly: boolean
  secure: boolean
  sameSite: "Strict" | "Lax" | "None"
}

/** A session made by {@link createTestSession}. */
export interface TestSession {
  /** For Playwright `storageState({ cookies })` or `context.addCookies`. */
  cookies: TestSessionCookie[]
  /** The `Cookie` request header, e.g. for `auth.api.getSession`. */
  cookieHeader: string
}

/**
 * Creates a user with `emailVerified: true` and a password credential account
 * through the application's Better Auth instance, built by `auth` on the
 * identity pool of `db` after the run database is checked as a development
 * database; no open `/sign-up` path is called. The user row is written with
 * the instance's database adapter, so the application's user-create hooks
 * (`user.validateUserInfo`, `databaseHooks.user.create`) do not run for it.
 * The database provisions the user's Users row. `password` defaults to a
 * random one, `name` to `email`. Throws {@link TestingError}:
 * `testing.not-local`, `testing.not-development`, `testing.auth-pool`.
 */
export function createTestUser(
  db: Pick<RunDatabase, "urls">,
  o: {
    auth: TestingAuthFactory
    email: string
    password?: string
    name?: string
  }
): Promise<TestUser> {
  const password = o.password ?? randomBytes(18).toString("base64url")
  return withAuthContext(db.urls.auth, o.auth, async (ctx) => {
    const now = new Date()
    // `internalAdapter.createUser` за `validateUserInfo` вимагає контексту
    // endpoint-а, якого вхід без імпорту Better Auth не відкриє (Р-Т1-7);
    // email — нижнім регістром, як його зберігає `createUser`
    const user = await ctx.adapter.create({
      model: "user",
      data: {
        name: o.name ?? o.email,
        email: o.email.toLowerCase(),
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    })
    await ctx.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: await ctx.password.hash(password),
    })
    return { id: user.id, email: user.email, password }
  })
}

/**
 * Creates a session for `user` through the application's Better Auth
 * instance, built by `auth` on the identity pool of `db` after the run
 * database is checked as a development database, and returns its signed
 * session cookie. No `/sign-in/*` path is called, so the sign-in rate limit
 * is not consumed and stays enabled. The cookie domain is the session
 * cookie's `domain` attribute, else the host of the instance's `baseURL`.
 * Throws {@link TestingError}: `testing.not-local`, `testing.not-development`,
 * `testing.auth-pool`, and `testing.auth-base-url` when the instance has no
 * static `baseURL` and the cookie no `domain` (nothing is written then).
 */
export function createTestSession(
  db: Pick<RunDatabase, "urls">,
  o: { auth: TestingAuthFactory; user: Pick<TestUser, "id"> }
): Promise<TestSession> {
  return withAuthContext(db.urls.auth, o.auth, async (ctx) => {
    const { name, attributes } = ctx.authCookies.sessionToken
    // Домен — до запису: сесія без cookie, яку можна віддати браузеру, —
    // лише зайвий рядок у базі
    const domain = cookieDomain(ctx, attributes.domain)
    const session = await ctx.internalAdapter.createSession(o.user.id)
    const value = await signCookieValue(session.token, ctx.secret)
    return {
      cookies: [
        {
          name,
          value,
          domain,
          path: attributes.path ?? "/",
          expires: Math.floor(session.expiresAt.getTime() / 1000),
          httpOnly: attributes.httpOnly === true,
          secure: attributes.secure === true,
          sameSite: sameSite(attributes.sameSite),
        },
      ],
      cookieHeader: `${name}=${value}`,
    }
  })
}

function cookieDomain(
  ctx: TestingAuthContext,
  domain: string | undefined
): string {
  if (domain !== undefined) return domain
  if (ctx.baseURL === "")
    throw new TestingError(
      "testing.auth-base-url",
      "Refused: the Better Auth instance has no static `baseURL` and its session cookie no `domain`, so the session cookie has no domain. Set `baseURL` in the auth factory. Nothing changed."
    )
  return new URL(ctx.baseURL).hostname
}

function sameSite(value: string | undefined): TestSessionCookie["sameSite"] {
  switch (value?.toLowerCase()) {
    case "strict":
      return "Strict"
    case "none":
      return "None"
    default:
      return "Lax"
  }
}

/**
 * Підпис значення cookie у форматі `better-call` 1.4.4 `signCookieValue`:
 * `encodeURIComponent(value + "." + base64(HMAC-SHA256(value, secret)))`;
 * Web Crypto, бо `better-call` — не залежність входу (Р-Т1-6).
 */
async function signCookieValue(value: string, secret: string): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(value))
  return encodeURIComponent(
    `${value}.${Buffer.from(signature).toString("base64")}`
  )
}
