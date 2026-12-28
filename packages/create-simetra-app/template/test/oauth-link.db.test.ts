import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createTestRuntime,
  type RunDatabase,
  type TestRuntime,
} from "@simetrajs/designer/testing"
import { betterAuth } from "better-auth"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import runtimeCatalog from "../generated/runtime-catalog.json" with { type: "json" }
import { withAuthOptions } from "../scripts/auth-options.mjs"
import { importAccountsFile } from "./import-accounts-script"
import { authOptions } from "../src/server/auth"
import type { MailTransport } from "../src/server/mail"
import { asAdmin, openRunDatabase } from "./run-database"

/**
 * Перший вхід імпортованого користувача через Google й охоронець прив'язки
 * (спека маршруту на postgres §5.4, тести 1–5). Потік — id-token
 * `/sign-in/social` з перевизначеними `verifyIdToken` і `getUserInfo`, як у
 * `self-sign-up.db.test.ts`; користувачі — через `importAccountsFile`.
 */

const ORIGIN = "http://localhost:3000"
const SECRET = "simetra-oauth-link-test-secret-0123456789"
const PROVIDER = {
  id: "google",
  clientId: "oauth-link-client",
  clientSecret: "oauth-link-secret",
}

type Profile = { sub: string; email: string; emailVerified: boolean }
const profiles = new Map<string, Profile>()

const mail: MailTransport = { send: () => Promise.resolve() }

let db: RunDatabase | undefined
let authPool: pg.Pool | undefined
let testRuntime: TestRuntime | undefined
let dir: string
let auth: ReturnType<typeof createAuth>

function createAuth() {
  const options = authOptions(
    authPool!,
    ORIGIN,
    SECRET,
    {
      signUp: "closed",
      password: false,
      emailCode: false,
      providers: [PROVIDER],
    },
    mail
  )
  const google = options.socialProviders[PROVIDER.id]!
  return betterAuth({
    ...options,
    socialProviders: {
      [PROVIDER.id]: {
        ...google,
        verifyIdToken: (token: string) => Promise.resolve(profiles.has(token)),
        getUserInfo: ({ idToken }: { idToken?: string }) => {
          const profile = profiles.get(idToken ?? "")
          return Promise.resolve(
            profile === undefined
              ? null
              : {
                  user: {
                    id: profile.sub,
                    name: profile.email,
                    email: profile.email,
                    emailVerified: profile.emailVerified,
                  },
                  data: { sub: profile.sub, email: profile.email },
                }
          )
        },
      },
    },
    logger: { level: "error" },
    advanced: { ...options.advanced, backgroundTasks: undefined },
  })
}

let ipCounter = 0
async function signInWithGoogle(profile: Profile) {
  const token = `id-token-${profile.sub}-${profile.emailVerified}`
  profiles.set(token, profile)
  ipCounter += 1
  const response = await auth.handler(
    new Request(`${ORIGIN}/api/auth/sign-in/social`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        "x-simetra-client-ip": `10.1.${(ipCounter >> 8) & 255}.${ipCounter & 255}`,
      },
      body: JSON.stringify({ provider: PROVIDER.id, idToken: { token } }),
    })
  )
  const text = await response.text()
  return {
    status: response.status,
    body: text === "" ? null : (JSON.parse(text) as Record<string, unknown>),
  }
}

const query = <T extends pg.QueryResultRow>(sql: string, params?: unknown[]) =>
  asAdmin(db!.name, async (client) => (await client.query<T>(sql, params)).rows)

async function importUser(email: string, emailVerified = true) {
  const id = randomUUID()
  const file = join(dir, `${id}.jsonl`)
  await writeFile(
    file,
    JSON.stringify({
      id,
      email,
      name: "Imported",
      emailVerified,
      createdAt: "2024-01-02T03:04:05.000Z",
      deleted: false,
    }) + "\n"
  )
  const report = await importAccountsFile({
    dsn: db!.urls.auth,
    file,
    origin: ORIGIN,
    secret: SECRET,
  })
  expect(report.written).toEqual([id])
  return id
}

const providersOf = async (userId: string) =>
  (
    await query<{ providerId: string; accountId: string }>(
      'SELECT "providerId", "accountId" FROM better_auth.account WHERE "userId" = $1 ORDER BY "accountId"',
      [userId]
    )
  ).map((row) => `${row.providerId}:${row.accountId}`)

const usersByEmail = async (email: string) =>
  (
    await query<{ id: string }>(
      'SELECT id FROM better_auth."user" WHERE email = $1',
      [email]
    )
  ).map((row) => row.id.toLowerCase())

beforeAll(async () => {
  db = await openRunDatabase()
  authPool = new pg.Pool({ connectionString: withAuthOptions(db.urls.auth) })
  testRuntime = await createTestRuntime({
    db,
    catalog: runtimeCatalog,
    // Документів тут немає, тож код їхніх об'єктів не потрібен
    objectModules: "none",
  })
  auth = createAuth()
  dir = await mkdtemp(join(tmpdir(), "simetra-oauth-link-"))
}, 240_000)

afterAll(async () => {
  await authPool?.end()
  await testRuntime?.close()
  await db?.drop()
  if (dir !== undefined) await rm(dir, { recursive: true, force: true })
}, 60_000)

describe("first Google sign-in of an imported user and the link guard (§5.4)", () => {
  it("signs a verified Google email in as the imported user and links the google account", async () => {
    const email = "link-ok@example.test"
    const id = await importUser(email)
    const signedIn = await signInWithGoogle({
      sub: "sub-ok",
      email,
      emailVerified: true,
    })
    expect(signedIn.status).toBe(200)
    expect(
      String((signedIn.body?.user as { id: string }).id).toLowerCase()
    ).toBe(id)
    expect(await providersOf(id)).toEqual(["google:sub-ok"])
  }, 60_000)

  it("refuses an unverified Google email and adds no account", async () => {
    const email = "link-unverified-provider@example.test"
    const id = await importUser(email)
    const refused = await signInWithGoogle({
      sub: "sub-unverified",
      email,
      emailVerified: false,
    })
    expect(refused.status).toBe(401)
    expect(refused.body).toMatchObject({ code: "OAUTH_LINK_ERROR" })
    expect(await providersOf(id)).toEqual([])
  }, 60_000)

  it("creates no user for an unknown verified email while sign-up is closed", async () => {
    const email = "link-unknown@example.test"
    const refused = await signInWithGoogle({
      sub: "sub-unknown",
      email,
      emailVerified: true,
    })
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect(refused.body).not.toHaveProperty("token")
    expect(await usersByEmail(email)).toEqual([])
    expect(
      await query('SELECT 1 FROM better_auth.account WHERE "accountId" = $1', [
        "sub-unknown",
      ])
    ).toEqual([])
  }, 60_000)

  it("refuses a second google account with another sub for the same email", async () => {
    const email = "link-reused@example.test"
    const id = await importUser(email)
    expect(
      (await signInWithGoogle({ sub: "sub-A", email, emailVerified: true }))
        .status
    ).toBe(200)
    const refused = await signInWithGoogle({
      sub: "sub-B",
      email,
      emailVerified: true,
    })
    expect(refused.status).toBe(403)
    expect(refused.body).toMatchObject({
      code: "oauth_provider_already_linked",
    })
    expect(await providersOf(id)).toEqual(["google:sub-A"])
    // Той самий sub A входить далі: охоронець не чіпає вже прив'язаний запис
    expect(
      (await signInWithGoogle({ sub: "sub-A", email, emailVerified: true }))
        .status
    ).toBe(200)
  }, 60_000)

  it("refuses a verified Google email for an imported user with an unverified address", async () => {
    const email = "link-unverified-local@example.test"
    const id = await importUser(email, false)
    const refused = await signInWithGoogle({
      sub: "sub-local",
      email,
      emailVerified: true,
    })
    expect(refused.status).toBe(401)
    expect(refused.body).toMatchObject({ code: "OAUTH_LINK_ERROR" })
    expect(await providersOf(id)).toEqual([])
  }, 60_000)
})
