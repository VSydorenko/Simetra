import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { runTag } from "../../../simetra/test/support"
import {
  identityPool,
  type TestingAuth,
  type TestingAuthFactory,
} from "../testing/auth-pool"
import { createTestSession, createTestUser } from "../testing/identity"
import {
  createRunDatabase,
  prepareRunTemplate,
  type RunDatabase,
  runDatabaseDsn,
  type RunTemplate,
} from "../testing/run-database"
import { query } from "./support/db"
import {
  ADMIN,
  APP_ORIGIN,
  appAuth,
  appFactory,
  CLIENT_IP_HEADER,
  databaseOfPool,
  logins,
  PROJECT,
  refusal,
  resetFlag,
} from "./support/testing-entry"

// DB-рівень: користувач, сесія й провізія «Користувачів» пишуться справжнім
// Better Auth у базу прогону, а ознаку бази перевіряє сам сервер

let template: RunTemplate
let db: RunDatabase

beforeAll(async () => {
  template = await prepareRunTemplate({
    adminUrl: ADMIN,
    project: PROJECT,
    auth: appFactory,
    tag: runTag(),
    logins: logins(),
  })
  db = await runDatabase()
}, 120_000)

afterAll(async () => {
  await db?.drop()
  await template?.drop()
})

const runDatabase = () =>
  createRunDatabase({
    adminUrl: ADMIN,
    template: template.name,
    tag: runTag(),
    logins: logins(),
  })

/** Запит суперкористувача до бази прогону — повз ролі й ознаку. */
const inRun = <R extends Record<string, unknown>>(
  run: RunDatabase,
  sql: string,
  params: unknown[] = []
) => query<R>(runDatabaseDsn(ADMIN, run.name), sql, params)

const usersWith = async (run: RunDatabase, email: string) =>
  (
    await inRun<{ n: number }>(
      run,
      'SELECT count(*)::int AS n FROM better_auth."user" WHERE email = $1',
      [email]
    )
  )[0]!.n

const sessionsOf = async (run: RunDatabase, userId: string) =>
  (
    await inRun<{ n: number }>(
      run,
      'SELECT count(*)::int AS n FROM better_auth.session WHERE "userId" = $1',
      [userId]
    )
  )[0]!.n

const rateLimitKeys = async (run: RunDatabase) =>
  (
    await inRun<{ key: string }>(
      run,
      'SELECT key FROM better_auth."rateLimit" ORDER BY 1'
    )
  ).map((r) => r.key)

let seq = 0
const email = () => `user${++seq}-${runTag()}@example.test`

/** Фабрика, що знімає ознаку бази свого пулу між інстансом і записом. */
const unflagsAfterInit: TestingAuthFactory = (pool): TestingAuth => {
  const auth = appAuth(pool)
  return {
    options: auth.options,
    $context: auth.$context.then(async (ctx) => {
      await resetFlag(databaseOfPool(pool))
      return ctx
    }),
  }
}

/** Інстанс застосунку на базі прогону — як його будує хост шаблону. */
async function withApp<T>(
  run: RunDatabase,
  fn: (auth: ReturnType<typeof appAuth>) => Promise<T>
): Promise<T> {
  const pool = identityPool(run.urls.auth)
  try {
    return await fn(appAuth(pool))
  } finally {
    await pool.end()
  }
}

describe("test identity", () => {
  it("creates a verified user with a Users row and a session getSession accepts, without consuming the sign-in limit", async () => {
    const address = email()
    const user = await createTestUser(db, {
      auth: appFactory,
      email: address.toUpperCase(),
    })
    expect(user.email).toBe(address)
    expect(user.password).not.toBe("")
    expect(
      await inRun(
        db,
        'SELECT "emailVerified" AS verified FROM better_auth."user" WHERE id = $1',
        [user.id]
      )
    ).toEqual([{ verified: true }])
    // Провізія — тригер бази: рядок «Користувачів» з тим самим ключем
    expect(
      await inRun(db, "SELECT id FROM app.users WHERE id = $1", [user.id])
    ).toEqual([{ id: user.id }])

    const session = await createTestSession(db, { auth: appFactory, user })
    const [cookie] = session.cookies
    expect(session.cookies).toHaveLength(1)
    expect(cookie).toMatchObject({
      name: "better-auth.session_token",
      domain: "localhost",
      path: "/",
      httpOnly: true,
      secure: false,
      sameSite: "Lax",
    })
    expect(cookie!.expires).toBeGreaterThan(Date.now() / 1000)
    // `expires` — секунди епохи, а не мілісекунди: той самий момент, що й
    // строк рядка сесії
    const rows = await inRun<{ expiresAt: Date }>(
      db,
      'SELECT "expiresAt" FROM better_auth.session WHERE "userId" = $1',
      [user.id]
    )
    expect(rows).toHaveLength(1)
    expect(cookie!.expires).toBe(
      Math.floor(rows[0]!.expiresAt.getTime() / 1000)
    )
    expect(session.cookieHeader).toBe(`${cookie!.name}=${cookie!.value}`)

    await withApp(db, async (auth) => {
      const got = await auth.api.getSession({
        headers: new Headers({ cookie: session.cookieHeader }),
      })
      expect(got?.user.id).toBe(user.id)

      // Ліміт `/sign-in/email` не витрачено: рядків лічильника немає, а
      // справжній вхід тим самим паролем проходить і лише тепер його лічить
      expect(await rateLimitKeys(db)).toEqual([])
      const signIn = await auth.handler(
        new Request(`${APP_ORIGIN}/api/auth/sign-in/email`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: APP_ORIGIN,
            [CLIENT_IP_HEADER]: "203.0.113.7",
          },
          body: JSON.stringify({ email: address, password: user.password }),
        })
      )
      expect(signIn.status).toBe(200)
      expect(await rateLimitKeys(db)).toEqual(["203.0.113.7|/sign-in/email"])
    })
  })

  // Спека тестового входу §3: база `db` перевіряється на пулі ідентичності до інстансу фабрики
  it("checks the run database on the identity pool before the factory instance", async () => {
    const run = await runDatabase()
    try {
      const user = await createTestUser(run, {
        auth: appFactory,
        email: email(),
      })
      await resetFlag(run.name)
      const factory = vi.fn(appFactory)
      const address = email()
      await expect(
        createTestUser(run, { auth: factory, email: address })
      ).rejects.toMatchObject(refusal("testing.not-development"))
      await expect(
        createTestSession(run, { auth: factory, user })
      ).rejects.toMatchObject(refusal("testing.not-development"))
      expect(factory).not.toHaveBeenCalled()
      expect(await usersWith(run, address)).toBe(0)
      expect(await sessionsOf(run, user.id)).toBe(0)
    } finally {
      await run.drop()
    }
  })

  // Спека тестового входу §3: ознака зникла між інстансом і записом — запису немає
  it("checks the run database again before the first write", async () => {
    const run = await runDatabase()
    try {
      const user = await createTestUser(run, {
        auth: appFactory,
        email: email(),
      })
      const address = email()
      await expect(
        createTestUser(run, { auth: unflagsAfterInit, email: address })
      ).rejects.toMatchObject(refusal("testing.not-development"))
      expect(await usersWith(run, address)).toBe(0)
      // Ознака знята — повертаємо її, щоб сесія відмовила саме на другій
      // перевірці, а не на першій
      await query(
        ADMIN,
        `ALTER DATABASE "${run.name}" SET simetra.environment = 'development'`
      )
      await expect(
        createTestSession(run, { auth: unflagsAfterInit, user })
      ).rejects.toMatchObject(refusal("testing.not-development"))
      expect(await sessionsOf(run, user.id)).toBe(0)
    } finally {
      await run.drop()
    }
  })

  // Спека тестового входу §1: фабрика, що пише в інший пул, — відмова; користувача немає ніде
  it("refuses a factory on a foreign pool; no user or session in either database", async () => {
    const other = await runDatabase()
    const foreign = identityPool(other.urls.auth)
    try {
      const user = await createTestUser(db, {
        auth: appFactory,
        email: email(),
      })
      const auth: TestingAuthFactory = () => appAuth(foreign)
      const address = email()
      await expect(
        createTestUser(db, { auth, email: address })
      ).rejects.toMatchObject(refusal("testing.auth-pool"))
      await expect(createTestSession(db, { auth, user })).rejects.toMatchObject(
        refusal("testing.auth-pool")
      )
      for (const run of [db, other]) {
        expect(await usersWith(run, address)).toBe(0)
        expect(await sessionsOf(run, user.id)).toBe(0)
      }
    } finally {
      await foreign.end()
      await other.drop()
    }
  })

  // Спека тестового входу §1: `createSession` дзеркалить сесію в `secondaryStorage` і за
  // `storeSessionInDatabase: true` — відмова, і сховище запису не отримало
  it("refuses a factory with secondaryStorage even with storeSessionInDatabase", async () => {
    const user = await createTestUser(db, {
      auth: appFactory,
      email: email(),
    })
    const storage = {
      get: vi.fn(() => null),
      set: vi.fn(() => undefined),
      delete: vi.fn(() => undefined),
    }
    const auth: TestingAuthFactory = (pool) =>
      appAuth(pool, {
        secondaryStorage: storage,
        session: { storeSessionInDatabase: true },
      })
    const address = email()
    await expect(
      createTestUser(db, { auth, email: address })
    ).rejects.toMatchObject(refusal("testing.auth-pool"))
    await expect(createTestSession(db, { auth, user })).rejects.toMatchObject(
      refusal("testing.auth-pool")
    )
    expect(storage.set).not.toHaveBeenCalled()
    expect(storage.get).not.toHaveBeenCalled()
    expect(await usersWith(db, address)).toBe(0)
    expect(await sessionsOf(db, user.id)).toBe(0)
  })

  it("refuses a session cookie without a domain when the instance has no static baseURL", async () => {
    const user = await createTestUser(db, {
      auth: appFactory,
      email: email(),
    })
    await expect(
      createTestSession(db, {
        auth: (pool) => appAuth(pool, { baseURL: undefined }),
        user,
      })
    ).rejects.toMatchObject(refusal("testing.auth-base-url"))
    expect(await sessionsOf(db, user.id)).toBe(0)
  })
})
