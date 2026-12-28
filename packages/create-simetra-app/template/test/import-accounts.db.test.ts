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
import { authOptions } from "../src/server/auth"
import type { MailMessage, MailTransport } from "../src/server/mail"
import { importAccountsFile, runImportScript } from "./import-accounts-script"
import { asAdmin, openRunDatabase } from "./run-database"

/**
 * Вхід імпортованого облікового запису (спека маршруту на postgres §5.3,
 * тести 2–3). Платформа підтримує вхід кодом на пошту, хоч перший споживач
 * його не вмикає: імпортований запис без пароля мусить увійти кодом і
 * отримати сесію з тим самим `id`. Вхід — через `auth.handler`, як від
 * браузера; база — база прогону з моделлю шаблону, де провізія — тригер.
 */

const ORIGIN = "http://localhost:3000"
const SECRET = "simetra-import-accounts-test-secret-0123456789"

const sent: MailMessage[] = []
const mail: MailTransport = {
  send: (message) => {
    sent.push(message)
    return Promise.resolve()
  },
}

let db: RunDatabase | undefined
let authPool: pg.Pool | undefined
let testRuntime: TestRuntime | undefined
let auth: ReturnType<typeof createAuth>
let dir: string

function createAuth() {
  const options = authOptions(
    authPool!,
    ORIGIN,
    SECRET,
    { signUp: "closed", password: true, emailCode: true, providers: [] },
    mail
  )
  return betterAuth({
    ...options,
    logger: { level: "error" },
    // `defer` шаблону бере `waitUntil` запиту Nitro, якого поза Nitro немає
    advanced: { ...options.advanced, backgroundTasks: undefined },
  })
}

// Ліміт плагіна за IP спрацював би раніше перевірок сценарію: новий IP на запит
let ipCounter = 0
async function post(path: string, body: unknown) {
  ipCounter += 1
  const response = await auth.handler(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        "x-simetra-client-ip": `10.0.${(ipCounter >> 8) & 255}.${ipCounter & 255}`,
      },
      body: JSON.stringify(body),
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

/** Файл JSON Lines з одного облікового запису. */
async function accountsFile(
  name: string,
  rows: Record<string, unknown>[]
): Promise<string> {
  const file = join(dir, name)
  await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n")
  return file
}

const row = (id: string, email: string) => ({
  id,
  email,
  name: "Imported",
  emailVerified: true,
  createdAt: "2024-01-02T03:04:05.000Z",
  deleted: false,
})

const importFile = (file: string) =>
  importAccountsFile({
    dsn: db!.urls.auth,
    file,
    origin: ORIGIN,
    secret: SECRET,
  })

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
  dir = await mkdtemp(join(tmpdir(), "simetra-import-accounts-"))
}, 240_000)

afterAll(async () => {
  await authPool?.end()
  await testRuntime?.close()
  await db?.drop()
  if (dir !== undefined) await rm(dir, { recursive: true, force: true })
}, 60_000)

describe("sign-in of an imported account (§5.3 tests 2–3)", () => {
  const id = randomUUID()
  const email = "imported@example.test"

  it("signs in by a code from mail to a session with the imported id and the same current_user_id()", async () => {
    const report = await importFile(
      await accountsFile("one.jsonl", [row(id, email)])
    )
    expect(report.written).toEqual([id])

    expect(
      await post("/email-otp/send-verification-otp", {
        email,
        type: "sign-in",
      })
    ).toEqual({ status: 200, body: { success: true } })
    const otp = /code is (\d+)/.exec(
      sent.find((message) => message.to === email)?.text ?? ""
    )?.[1]
    expect(otp).toMatch(/^\d{6}$/)
    const signedIn = await post("/sign-in/email-otp", { email, otp })
    expect(signedIn.status).toBe(200)
    expect(
      String((signedIn.body?.user as { id: string }).id).toLowerCase()
    ).toBe(id)

    const [session] = await query<{ userId: string }>(
      'SELECT "userId" FROM better_auth.session WHERE token = $1',
      [String(signedIn.body?.token)]
    )
    expect(session?.userId.toLowerCase()).toBe(id)
    // Claims сесії: `sub` — користувач сесії; функція платформи читає їх із
    // налаштування транзакції, як у рантаймі
    const claims = JSON.stringify({
      sub: session!.userId.toLowerCase(),
      is_anonymous: false,
    })
    const current = await asAdmin(db!.name, async (client) => {
      await client.query("BEGIN")
      try {
        await client.query(
          "SELECT set_config('request.jwt.claims', $1, true)",
          [claims]
        )
        return (
          await client.query<{ user_id: string }>(
            "SELECT simetra.current_user_id() AS user_id"
          )
        ).rows[0]?.user_id
      } finally {
        await client.query("ROLLBACK")
      }
    })
    expect(current?.toLowerCase()).toBe(id)
  }, 60_000)

  it("leaves no credential account and refuses sign-in with a password", async () => {
    // Власний імпорт: тест не залежить від попереднього `it`
    const own = randomUUID()
    const ownEmail = "no-password@example.test"
    await importFile(
      await accountsFile("no-password.jsonl", [row(own, ownEmail)])
    )
    const users = await query<{ id: string }>(
      'SELECT id::text AS id FROM better_auth."user" WHERE id::text = $1',
      [own]
    )
    expect(users).toEqual([{ id: own }])
    const accounts = await query<{ providerId: string }>(
      'SELECT "providerId" FROM better_auth.account WHERE "userId" = $1',
      [own]
    )
    expect(accounts.filter((a) => a.providerId === "credential")).toEqual([])
    const attempt = await post("/sign-in/email", {
      email: ownEmail,
      password: "any-password-0123456789",
    })
    expect(attempt.status).toBe(401)
    expect(attempt.body).not.toHaveProperty("token")
  }, 60_000)
})

describe("import-accounts script", () => {
  const runImport = (file: string) =>
    runImportScript(["--file", file], {
      SIMETRA_AUTH_DATABASE_URL: db!.urls.auth,
      SIMETRA_APP_ORIGIN: ORIGIN,
      BETTER_AUTH_SECRET: SECRET,
    })

  it("prints the report by id only, never the email", async () => {
    const id = randomUUID()
    const email = "report@example.test"
    const run = await runImport(
      await accountsFile("report.jsonl", [row(id, email)])
    )
    expect(run.code).toBe(0)
    expect(run.stdout).toContain(id)
    expect(run.stdout).toContain("written: 1")
    expect(run.stdout + run.stderr).not.toContain(email)
  }, 60_000)

  it("refuses a bad file with the code and text only: no stack, no row text", async () => {
    const email = "secret-row@example.test"
    const file = await accountsFile("bad.jsonl", [
      { ...row(randomUUID(), email), extra: 1 },
    ])
    const run = await runImport(file)
    expect(run.code).toBe(1)
    const text = run.stdout + run.stderr
    expect(text).toContain("accounts.file-invalid")
    expect(text).not.toContain(email)
    expect(text).not.toMatch(/\n\s+at /)
    // Файл розібрано до з'єднання: нічого не записано
    expect(
      await query('SELECT 1 FROM better_auth."user" WHERE email = $1', [email])
    ).toEqual([])
  }, 60_000)
})
