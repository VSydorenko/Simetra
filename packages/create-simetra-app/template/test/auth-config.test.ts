import { createHash } from "node:crypto"
import { betterAuth } from "better-auth"
import type { Pool } from "pg"
import { afterEach, describe, expect, it, vi } from "vitest"
import { authPoolConfig } from "../src/server/auth-db"
import {
  authOptions,
  createVerifySession,
  OPEN_AUTH_PATHS,
  PARAM_AUTH_PATHS,
} from "../src/server/auth"
import { OAUTH_PROVIDERS, type AuthSettings } from "../src/server/config"
import { defer } from "../src/server/defer"
import type { MailMessage, MailTransport } from "../src/server/mail"

// Лічильник екземплярів Better Auth: перелік шляхів не має запускати другого
// `init`, чиєї відмови ніхто б не чекав
const instances = vi.hoisted(() => ({ count: 0 }))
vi.mock("better-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("better-auth")>()
  return {
    ...actual,
    betterAuth: (options: Parameters<typeof actual.betterAuth>[0]) => {
      instances.count += 1
      return actual.betterAuth(options)
    },
  }
})

afterEach(() => vi.unstubAllEnvs())

const pool = {} as Pool
const ORIGIN = "https://app.test"
const PASSWORD_ONLY: AuthSettings = {
  signUp: "closed",
  password: true,
  emailCode: false,
  providers: [],
}
const sent: MailMessage[] = []
const mail: MailTransport = {
  send: (message) => {
    sent.push(message)
    return Promise.resolve()
  },
}
/** Усі способи шаблону: пароль, код і кожен провайдер сталої. */
const everyMethod = (signUp: AuthSettings["signUp"]): AuthSettings => ({
  signUp,
  password: true,
  emailCode: true,
  providers: OAUTH_PROVIDERS.map((id) => ({
    id,
    clientId: `${id}-client-id`,
    clientSecret: `${id}-client-secret`,
  })),
})
const options = authOptions(pool, ORIGIN, "secret", PASSWORD_ONLY, mail)

function emailCodeOptions(
  signUp: AuthSettings["signUp"],
  secret: string | undefined
) {
  const plugin = authOptions(
    pool,
    ORIGIN,
    secret,
    everyMethod(signUp),
    mail
  ).plugins.find((item) => item.id === "email-otp")
  if (plugin === undefined || !("options" in plugin)) {
    throw new Error("no email-otp plugin")
  }
  return plugin.options as {
    disableSignUp?: boolean
    allowedAttempts?: number
    expiresIn?: number
    rateLimit?: unknown
    storeOTP?: unknown
    sendVerificationOTP: (data: {
      email: string
      otp: string
      type: "sign-in"
    }) => Promise<void>
  }
}

function storedHash(secret: string | undefined) {
  const store = emailCodeOptions("open", secret).storeOTP
  if (typeof store !== "object" || store === null || !("hash" in store)) {
    throw new Error("storeOTP has no hash")
  }
  return store.hash as (otp: string) => Promise<string>
}

describe("Better Auth config (host-template.md «Сесія й claims»)", () => {
  it.each(["closed", "open"] as const)(
    "password never signs up and needs a verified email at signUp %s",
    (signUp) => {
      expect(
        authOptions(pool, ORIGIN, "secret", everyMethod(signUp), mail)
          .emailAndPassword
      ).toEqual({
        enabled: true,
        disableSignUp: true,
        requireEmailVerification: true,
      })
    }
  )

  it("turns password sign-in off when the method is not listed", () => {
    const settings = { ...PASSWORD_ONLY, password: false, emailCode: true }
    expect(
      authOptions(pool, ORIGIN, "secret", settings, mail).emailAndPassword
        .enabled
    ).toBe(false)
  })

  it("sets no verification email, so an unverified record cannot sign in", () => {
    expect(
      authOptions(pool, ORIGIN, "secret", everyMethod("open"), mail)
    ).not.toHaveProperty("emailVerification")
  })

  it("adds the email-otp plugin only with email-code", () => {
    expect(options.plugins.map((plugin) => plugin.id)).not.toContain(
      "email-otp"
    )
    expect(emailCodeOptions("closed", "secret")).toBeDefined()
  })

  it.each([
    ["closed", true],
    ["open", false],
  ] as const)(
    "email-otp at signUp %s: disableSignUp %s, 5 attempts, 600 s, 3 a minute",
    (signUp, disableSignUp) => {
      expect(emailCodeOptions(signUp, "secret")).toMatchObject({
        disableSignUp,
        allowedAttempts: 5,
        expiresIn: 600,
        rateLimit: { window: 60, max: 3 },
        storeOTP: { hash: expect.any(Function) },
      })
    }
  )

  it("stores a code as a keyed hash, not the code or its plain SHA-256", async () => {
    const hash = storedHash("secret")
    const value = await hash("123456")
    expect(value).toBe(await storedHash("secret")("123456"))
    expect(value).not.toBe("123456")
    expect(value).not.toContain("123456")
    for (const encoding of ["hex", "base64", "base64url"] as const) {
      expect(value).not.toBe(
        createHash("sha256").update("123456").digest(encoding)
      )
    }
    expect(value).not.toBe(await hash("123457"))
    expect(value).not.toBe(await storedHash("another secret")("123456"))
  })

  it("keys the hash with a fixed dev constant when there is no secret", async () => {
    const dev = await storedHash(undefined)("123456")
    expect(dev).toBe(await storedHash(undefined)("123456"))
    expect(dev).not.toBe(await storedHash("secret")("123456"))
  })

  it("sends the code through the mail transport", async () => {
    sent.length = 0
    await emailCodeOptions("closed", "secret").sendVerificationOTP({
      email: "a@b.test",
      otp: "123456",
      type: "sign-in",
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.to).toBe("a@b.test")
    expect(sent[0]).toMatchObject({
      subject: "Your sign-in code",
      text: "Your sign-in code is 123456. It expires in 10 minutes.",
    })
  })

  it("refuses email-code without a mail transport", () => {
    expect(() =>
      authOptions(pool, ORIGIN, "secret", everyMethod("open"), undefined)
    ).toThrow(/mail transport/)
  })

  it.each(
    OAUTH_PROVIDERS.flatMap((id) => [
      [id, "closed", true] as const,
      [id, "open", false] as const,
    ])
  )(
    "provider %s at signUp %s: disableSignUp %s in the provider options",
    (id, signUp, disableSignUp) => {
      expect(
        authOptions(pool, ORIGIN, "secret", everyMethod(signUp), mail)
          .socialProviders[id]
      ).toEqual({
        clientId: `${id}-client-id`,
        clientSecret: `${id}-client-secret`,
        disableSignUp,
      })
    }
  )

  it("configures only the listed providers", () => {
    expect(options.socialProviders).toEqual({})
  })

  it("has no trusted providers and no account linking settings", () => {
    const all = authOptions(pool, ORIGIN, "secret", everyMethod("open"), mail)
    expect(all).not.toHaveProperty("account")
    expect(JSON.stringify(all)).not.toContain("trustedProviders")
  })

  // Відмова несе пояснення, а не лише код: бібліотека віддає його клієнту
  const refusedWith = (code: string) => ({
    error: code,
    errorDescription: expect.stringContaining(`(${code})`),
  })
  const UNVERIFIED = refusedWith("email_not_verified")

  it.each([
    [true, undefined],
    [false, UNVERIFIED],
    [undefined, UNVERIFIED],
    ["false" as unknown as boolean, UNVERIFIED],
  ])(
    "validateUserInfo on create with emailVerified %j gives %j",
    async (emailVerified, expected) => {
      for (const method of ["oauth", "email-otp", "anonymous"]) {
        expect(
          await options.user.validateUserInfo(
            {
              user: { emailVerified },
              source: {
                action: "create-user",
                method,
                oauth: { providerId: "google" },
              },
            },
            linkContext([])
          )
        ).toEqual(expected)
      }
    }
  )

  // Охоронець читає облікові записи користувача з контексту маршруту
  const linkContext = (providers: string[]) =>
    ({
      context: {
        internalAdapter: {
          findAccounts: () =>
            Promise.resolve(providers.map((providerId) => ({ providerId }))),
        },
      },
    }) as never

  it("validateUserInfo leaves sign-in to the library", async () => {
    expect(
      await options.user.validateUserInfo(
        {
          user: { id: "u", emailVerified: false },
          source: {
            action: "sign-in",
            method: "oauth",
            oauth: { providerId: "google" },
          },
        },
        linkContext(["google"])
      )
    ).toBeUndefined()
  })

  it.each([
    ["google", [], undefined],
    ["google", ["credential"], undefined],
    ["google", ["google"], "oauth_provider_already_linked"],
    ["github", ["google"], undefined],
  ])(
    "validateUserInfo on link-account to %s with accounts %j gives %s",
    async (providerId, accounts, code) => {
      const result = await options.user.validateUserInfo(
        {
          user: { id: "u", emailVerified: true },
          source: {
            action: "link-account",
            method: "oauth",
            oauth: { providerId },
          },
        },
        linkContext(accounts)
      )
      expect(result?.error).toBe(code)
    }
  )

  // Бібліотека перевіряє адресу провайдера лише на істинність, а мапер Google
  // передає `email_verified` як є: рядок "false" пройшов би (спека §6)
  it.each([
    [false, { providerId: "google" }],
    ["false" as unknown as boolean, { providerId: "google" }],
    [undefined, { providerId: "google" }],
    ["false" as unknown as boolean, undefined],
  ])(
    "validateUserInfo refuses link-account with emailVerified %j (oauth %j)",
    async (emailVerified, oauth) => {
      const result = await options.user.validateUserInfo(
        {
          user: { id: "u", emailVerified },
          source: { action: "link-account", method: "oauth", oauth },
        },
        linkContext([])
      )
      expect(result).toEqual({
        error: "email_not_verified",
        errorDescription: expect.stringContaining("(email_not_verified)"),
      })
    }
  )

  // Кожен рядок пройшов би далі без відмови: адреса перевірена, інших
  // облікових записів немає
  it.each([
    [
      "an action it does not know",
      "auth_action_unknown",
      { id: "u" },
      { action: "merge-account", oauth: { providerId: "google" } },
    ],
    [
      "link-account without oauth",
      "link_provider_missing",
      { id: "u" },
      { action: "link-account", method: "sso-oidc" },
    ],
    [
      "link-account with an empty provider id",
      "link_provider_missing",
      { id: "u" },
      { action: "link-account", oauth: { providerId: "" } },
    ],
    [
      "link-account without a user id",
      "link_user_missing",
      {},
      { action: "link-account", oauth: { providerId: "google" } },
    ],
  ])("validateUserInfo refuses %s", async (_name, code, user, source) => {
    expect(
      await options.user.validateUserInfo(
        {
          user: { emailVerified: true, ...user },
          source: { method: "oauth", ...source } as never,
        },
        linkContext([])
      )
    ).toEqual(refusedWith(code))
  })

  it("runs background tasks through the template defer", () => {
    expect(options.advanced.backgroundTasks.handler).toBe(defer)
  })

  it("enables the anonymous plugin and closes anonymous sign-in", () => {
    expect(options.plugins.map((plugin) => plugin.id)).toContain("anonymous")
    expect(options.disabledPaths).toContain("/sign-in/anonymous")
  })

  it("has no cookie cache", () => {
    expect(options).not.toHaveProperty("session.cookieCache")
    expect(JSON.stringify(options)).not.toContain("cookieCache")
  })

  it("takes baseURL, trustedOrigins and secret from the arguments", () => {
    expect(options.baseURL).toBe(ORIGIN)
    expect(options.trustedOrigins).toEqual([ORIGIN])
    expect(options.secret).toBe("secret")
  })

  it("rate-limits in the database with a rule for /sign-in/email", () => {
    expect(options.rateLimit.enabled).toBe(true)
    expect(options.rateLimit.storage).toBe("database")
    expect(options.rateLimit.customRules).toHaveProperty("/sign-in/email")
  })

  it("uses the pool as is, with no schemaName, and uuid ids", () => {
    expect(options.database).toBe(pool)
    expect(options.database).not.toHaveProperty("schemaName")
    expect(options.advanced.database).toEqual({ generateId: "uuid" })
  })

  it("reads the client address from the header the entry sets", () => {
    expect(options.advanced.ipAddress.ipAddressHeaders).toEqual([
      "x-simetra-client-ip",
    ])
  })

  it("sets HttpOnly, SameSite=Lax and Secure for https only", () => {
    expect(options.advanced.defaultCookieAttributes).toEqual({
      httpOnly: true,
      sameSite: "lax",
      secure: true,
    })
    const http = authOptions(
      pool,
      "http://127.0.0.1:3000",
      undefined,
      PASSWORD_ONLY,
      mail
    )
    expect(http.advanced.defaultCookieAttributes.secure).toBe(false)
    expect(http.advanced.defaultCookieAttributes.sameSite).toBe("lax")
    expect(http.advanced.defaultCookieAttributes.httpOnly).toBe(true)
  })
})

// Закріплені літерали (спека §5.5): новий відкритий шлях — лише разом зі
// зміною цього тесту
const OPEN = [
  "/sign-in/email",
  "/sign-out",
  "/get-session",
  "/email-otp/send-verification-otp",
  "/sign-in/email-otp",
  "/sign-in/social",
  "/ok",
  "/error",
]
const PARAM = ["/callback/:id", "/reset-password/:token"]

/** Екземпляр застосунку на адаптері в пам'яті: перелік шляхів від бази не залежить. */
function memoryAuth(settings: AuthSettings, withDisabledPaths = true) {
  const appOptions = authOptions(pool, ORIGIN, "secret", settings, mail)
  return betterAuth({
    ...appOptions,
    database: undefined,
    disabledPaths: withDisabledPaths ? appOptions.disabledPaths : undefined,
  })
}

/** Маршрути пробного екземпляра тесту, кожен зі своїм першим методом. */
function probeRoutes(settings: AuthSettings) {
  return Object.values(memoryAuth(settings, false).api).flatMap(
    (endpoint): { path: string; method: string }[] => {
      const method = endpoint.options?.method
      if (typeof endpoint.path !== "string" || method === undefined) return []
      return [
        {
          path: endpoint.path,
          method: Array.isArray(method) ? method[0] : method,
        },
      ]
    }
  )
}

const closedRoutes = (settings: AuthSettings) =>
  probeRoutes(settings).filter(
    ({ path }) => !OPEN.includes(path) && !PARAM.includes(path)
  )

// Метод — свій для кожного шляху: чужий метод теж дає 404 і сховав би
// відкритий шлях
function request(path: string, method: string) {
  return new Request(`${ORIGIN}/api/auth${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      "x-simetra-client-ip": "203.0.113.7",
    },
    body: method === "GET" ? undefined : "{}",
  })
}

describe("auth path allowlist (Р-D5-7)", () => {
  it("pins the open and the parameter paths", () => {
    expect([...OPEN_AUTH_PATHS]).toEqual(OPEN)
    expect([...PARAM_AUTH_PATHS]).toEqual(PARAM)
  })

  it("knows every parameter path of the probe instance", () => {
    const withParam = probeRoutes(everyMethod("open"))
      .map(({ path }) => path)
      .filter((path) => path.includes(":"))
    expect(new Set(withParam)).toEqual(new Set(PARAM))
  })

  it.each([
    ["password only", PASSWORD_ONLY],
    ["every method", everyMethod("open")],
  ])("closes every other probe path (%s)", (_, settings) => {
    expect(
      [
        ...authOptions(pool, ORIGIN, "secret", settings, mail).disabledPaths,
      ].sort()
    ).toEqual(
      closedRoutes(settings)
        .map(({ path }) => path)
        .sort()
    )
  })

  it.each(closedRoutes(everyMethod("open")))(
    "$method $path answers 404 through the handler",
    async ({ path, method }) => {
      const response = await memoryAuth(everyMethod("open")).handler(
        request(path, method)
      )
      expect(response.status).toBe(404)
    }
  )

  it.each(
    probeRoutes(everyMethod("open")).filter(({ path }) => OPEN.includes(path))
  )("$method $path stays reachable", async ({ path, method }) => {
    const response = await memoryAuth(everyMethod("open")).handler(
      request(path, method)
    )
    expect(response.status).not.toBe(404)
  })

  it("builds the path list without a second Better Auth instance", () => {
    instances.count = 0
    authOptions(pool, ORIGIN, "secret", everyMethod("open"), mail)
    expect(instances.count).toBe(0)
  })

  it("leaves no unhandled rejection behind, even over a pool that cannot init", async () => {
    const unhandled: unknown[] = []
    const listener = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", listener)
    try {
      authOptions(pool, ORIGIN, "secret", everyMethod("open"), mail)
      await new Promise((resolve) => setTimeout(resolve, 20))
    } finally {
      process.off("unhandledRejection", listener)
    }
    expect(unhandled).toEqual([])
  })

  it("refuses an anonymous record through the auth API (validateUserInfo)", async () => {
    await expect(
      memoryAuth(PASSWORD_ONLY).api.signInAnonymous()
    ).rejects.toMatchObject({ body: { code: "email_not_verified" } })
  })
})

describe("password sign-in needs a verified email (I-8)", () => {
  const PASSWORD = "correct-horse-battery-staple"

  // Без гейта `validateUserInfo`: запис ставить тест, як скрипт чи адміністратор
  async function signIn(emailVerified: boolean) {
    const auth = betterAuth({
      ...authOptions(pool, ORIGIN, "secret", PASSWORD_ONLY, mail),
      database: undefined,
      user: undefined,
    })
    const context = await auth.$context
    const email = `${String(emailVerified)}@app.test`
    const user = await context.internalAdapter.createUser(
      { email, name: "User", emailVerified },
      { method: "admin" }
    )
    await context.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: await context.password.hash(PASSWORD),
    })
    return auth.api.signInEmail({ body: { email, password: PASSWORD } })
  }

  it("refuses a record with an unverified email (403 EMAIL_NOT_VERIFIED)", async () => {
    await expect(signIn(false)).rejects.toMatchObject({
      statusCode: 403,
      body: { code: "EMAIL_NOT_VERIFIED" },
    })
  })

  it("lets a verified record in with the same password", async () => {
    expect((await signIn(true)).user.email).toBe("true@app.test")
  })
})

describe("auth pool", () => {
  it("sets search_path=better_auth through the connection option", () => {
    vi.stubEnv("SIMETRA_AUTH_DATABASE_URL", "postgres://u@h/db")
    expect(authPoolConfig()).toEqual({
      connectionString: "postgres://u@h/db",
      options: "-c search_path=better_auth",
    })
  })

  it("refuses to build without the DSN", () => {
    vi.stubEnv("SIMETRA_AUTH_DATABASE_URL", undefined)
    expect(() => authPoolConfig()).toThrow(/SIMETRA_AUTH_DATABASE_URL/)
  })
})

describe("verifySession", () => {
  const headers = new Headers({ cookie: "a=b" })
  const verify = (session: unknown) => {
    const getSession = vi.fn(async () => session as never)
    return { getSession, result: createVerifySession(getSession)(headers) }
  }

  it("returns null without a session", async () => {
    const { getSession, result } = verify(null)
    expect(await result).toBeNull()
    expect(getSession).toHaveBeenCalledWith({ headers })
  })

  it.each([
    ["false", { isAnonymous: false }, false],
    ["absent", {}, false],
    ["null", { isAnonymous: null }, false],
    ["true", { isAnonymous: true }, true],
  ])(
    "is_anonymous is a boolean when isAnonymous is %s",
    async (_, extra, expected) => {
      const { result } = verify({ user: { id: "x", ...extra } })
      const claims = await result
      expect(claims?.is_anonymous).toBe(expected)
    }
  )

  // Claims ідуть у базу, і зайвого поля схема не відмовила б
  it("gives nothing of the user besides the two claims", async () => {
    const { result } = verify({
      user: { id: "x", name: "Ann Lee", email: "ann@e2e.test" },
    })
    expect(await result).toEqual({ sub: "x", is_anonymous: false })
  })

  it("lowercases sub", async () => {
    const { result } = verify({
      user: { id: "0A1B2C3D-0000-4000-8000-ABCDEFABCDEF" },
    })
    expect((await result)?.sub).toBe("0a1b2c3d-0000-4000-8000-abcdefabcdef")
  })

  // Р-ПГ5Б-7: читання без правила походження не продовжує сесію записом у
  // базу (`ctx.query?.disableRefresh`, better-auth `api/routes/session.mjs`)
  it("passes disableRefresh to getSession only when asked", async () => {
    const getSession = vi.fn(async () => null)
    await createVerifySession(getSession)(headers, { disableRefresh: true })
    expect(getSession).toHaveBeenCalledWith({
      headers,
      query: { disableRefresh: true },
    })
  })
})
