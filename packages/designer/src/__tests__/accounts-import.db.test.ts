import { randomUUID } from "node:crypto"
import pg from "pg"
import { INVALIDATE_TRIGGER, PROVISION_TRIGGER } from "simetra/compiler"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { inMaintenance } from "../../../simetra/test/db/rights-seed"
import { runTag } from "../../../simetra/test/support"
import {
  type AccountImportAuth,
  type ImportedAccount,
  importAccounts,
  parseAccountsFile,
} from "../accounts/import-accounts"
import { identityPool } from "../testing/auth-pool"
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
  appAuth,
  appFactory,
  logins,
  PROJECT,
} from "./support/testing-entry"

// DB-рівень імпорту облікових записів (спека маршруту на postgres §5.3,
// тести 1, 4–9 і §6): справжній Better Auth на базі прогону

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
  db = await createRunDatabase({
    adminUrl: ADMIN,
    template: template.name,
    tag: runTag(),
    logins: logins(),
  })
}, 120_000)

afterAll(async () => {
  await db?.drop()
  await template?.drop()
})

const inRun = <R extends Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
) => query<R>(runDatabaseDsn(ADMIN, db.name), sql, params)

let seq = 0
const email = () => `imp${++seq}-${runTag()}@example.test`
const row = (extra: Partial<ImportedAccount> = {}): ImportedAccount => ({
  id: randomUUID(),
  email: email(),
  name: "n",
  emailVerified: true,
  createdAt: null,
  deleted: false,
  ...extra,
})

async function withAuth<T>(fn: (auth: AccountImportAuth) => Promise<T>) {
  const pool = identityPool(db.urls.auth)
  try {
    return await fn(appAuth(pool) as unknown as AccountImportAuth)
  } finally {
    await pool.end()
  }
}
const run = (accounts: ImportedAccount[]) =>
  withAuth((auth) => importAccounts({ auth, accounts }))
const refusalOf = (accounts: ImportedAccount[]) =>
  run(accounts).then(
    () => undefined,
    (e: Error) => e
  )

/**
 * Збереження «Користувачів», що знімає `invalid`: лише службовий режим
 * власника (запис рядка застосунком не зніме ознаки без нього).
 */
async function clearInvalid(id: string): Promise<void> {
  const client = new pg.Client({
    connectionString: runDatabaseDsn(ADMIN, db.name),
  })
  await client.connect()
  try {
    await client.query("BEGIN")
    await inMaintenance(client, () =>
      client.query("UPDATE app.users SET invalid = false WHERE id = $1", [id])
    )
    await client.query("COMMIT")
  } finally {
    await client.end()
  }
}

const authRows = (id: string) =>
  inRun('SELECT id FROM better_auth."user" WHERE id = $1', [id])
const usersRow = (id: string) =>
  inRun<{ invalid: boolean }>("SELECT invalid FROM app.users WHERE id = $1", [
    id,
  ])
const identityRows = (id: string) =>
  inRun("SELECT 1 FROM simetra.identities WHERE user_id = $1", [id])

describe("db importAccounts", () => {
  it("writes the same id into the auth table, identities and Users, with no credential account (1, 3)", async () => {
    const a = row()
    const r = await run([a])
    expect(r).toEqual({
      written: [a.id],
      present: [],
      deleted: [],
      unverified: [],
    })
    expect(await authRows(a.id)).toHaveLength(1)
    expect(await usersRow(a.id)).toEqual([{ invalid: false }])
    expect(await identityRows(a.id)).toHaveLength(1)
    expect(
      await inRun('SELECT 1 FROM better_auth.account WHERE "userId" = $1', [
        a.id,
      ])
    ).toEqual([])
  })

  it("reports unverified rows and names a null-named user by email (8)", async () => {
    const a = row({ name: null, emailVerified: false })
    const r = await run([a])
    expect(r.unverified).toEqual([a.id])
    expect(
      await inRun<{ name: string }>(
        'SELECT name FROM better_auth."user" WHERE id = $1',
        [a.id]
      )
    ).toEqual([{ name: "" }])
    expect(
      await inRun<{ name: string }>(
        "SELECT description AS name FROM app.users WHERE id = $1",
        [a.id]
      )
    ).toEqual([{ name: a.email }])
  })

  it("keeps a given createdAt", async () => {
    const a = row({ createdAt: "2020-01-02T03:04:05.000Z" })
    await run([a])
    expect(
      await inRun<{ c: string }>(
        `SELECT to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') AS c FROM better_auth."user" WHERE id = $1`,
        [a.id]
      )
    ).toEqual([{ c: "2020-01-02T03:04:05" }])
  })

  it("rerunning the same file reports every row present and changes nothing (4)", async () => {
    const rows = [row(), row()]
    await run(rows)
    const snapshot = () =>
      inRun(
        'SELECT id, email, "updatedAt" FROM better_auth."user" WHERE id = ANY($1) ORDER BY id',
        [rows.map((r) => r.id)]
      )
    const before = await snapshot()
    const r = await run(rows)
    expect(r.present.sort()).toEqual(rows.map((x) => x.id).sort())
    expect(r.written).toEqual([])
    expect(await snapshot()).toEqual(before)
  })

  it("an existing account with the same email in another letter case is present", async () => {
    const a = row()
    await run([a])
    const r = await run([{ ...a, email: a.email.toUpperCase() }])
    expect(r.present).toEqual([a.id])
  })

  describe("refusals write nothing (5)", () => {
    const wrote = (ids: string[]) =>
      inRun('SELECT id FROM better_auth."user" WHERE id = ANY($1)', [ids])

    it("accounts.id-not-accepted, duplicate by id and by email in another case", async () => {
      const ok = row()
      const v7 = row({ id: "0192f4a0-1b2c-7d3e-8f4a-5b6c7d8e9f01" })
      expect(await refusalOf([ok, v7])).toMatchObject({
        code: "accounts.id-not-accepted",
      })
      const dupId = row({ id: ok.id })
      expect(await refusalOf([ok, dupId])).toMatchObject({
        code: "accounts.duplicate",
      })
      const dupEmail = row({ email: ok.email.toUpperCase() })
      expect(await refusalOf([ok, dupEmail])).toMatchObject({
        code: "accounts.duplicate",
      })
      expect(await wrote([ok.id, v7.id])).toEqual([])
    })

    it("accounts.email-taken and accounts.id-taken, no message carries an email (§6)", async () => {
      const existing = row()
      await run([existing])
      const first = row()
      const emailTaken = row({ email: existing.email })
      const e1 = await refusalOf([first, emailTaken])
      expect(e1).toMatchObject({ code: "accounts.email-taken" })
      const idTaken = row({ id: existing.id })
      const e2 = await refusalOf([first, idTaken])
      expect(e2).toMatchObject({ code: "accounts.id-taken" })
      for (const [e, r] of [
        [e1, emailTaken],
        [e2, idTaken],
      ] as const) {
        expect(e!.message).not.toContain(r.email)
        expect(e!.message).not.toContain(existing.email)
      }
      expect(await wrote([first.id])).toEqual([])
    })

    it("accounts.provisioning-missing on a base without the trigger", async () => {
      await inRun(
        `ALTER TABLE better_auth."user" DISABLE TRIGGER ${PROVISION_TRIGGER}`
      )
      try {
        const a = row()
        expect(await refusalOf([a])).toMatchObject({
          code: "accounts.provisioning-missing",
        })
        expect(await wrote([a.id])).toEqual([])
      } finally {
        await inRun(
          `ALTER TABLE better_auth."user" ENABLE TRIGGER ${PROVISION_TRIGGER}`
        )
      }
    })
  })

  it("accounts.provisioning-missing on a base without the invalidation trigger", async () => {
    await inRun(
      `ALTER TABLE better_auth."user" DISABLE TRIGGER ${INVALIDATE_TRIGGER}`
    )
    try {
      const a = row({ deleted: true })
      const e = await refusalOf([a])
      expect(e).toMatchObject({ code: "accounts.provisioning-missing" })
      expect(e!.message).toContain(INVALIDATE_TRIGGER)
      expect(await authRows(a.id)).toEqual([])
    } finally {
      await inRun(
        `ALTER TABLE better_auth."user" ENABLE TRIGGER ${INVALIDATE_TRIGGER}`
      )
    }
  })

  describe("upper-case id", () => {
    it("is refused as a duplicate of its lower-case twin and as id-taken", async () => {
      const a = row()
      const upper = row({ id: a.id.toUpperCase(), email: email() })
      expect(await refusalOf([a, upper])).toMatchObject({
        code: "accounts.duplicate",
      })
      await run([a])
      const other = row({ id: a.id.toUpperCase(), email: email() })
      expect(await refusalOf([other])).toMatchObject({
        code: "accounts.id-taken",
      })
    })

    it("is written under the lower-case id", async () => {
      const a = row()
      const r = await run([{ ...a, id: a.id.toUpperCase() }])
      expect(r.written).toEqual([a.id])
      expect(await authRows(a.id)).toHaveLength(1)
    })
  })

  describe("deleted rows (6)", () => {
    it("leaves no account, an invalid Users row, and lets a data row reference the id", async () => {
      await inRun(
        "CREATE TABLE IF NOT EXISTS public.import_probe (k uuid PRIMARY KEY, u uuid REFERENCES app.users(id))"
      )
      const a = row({ deleted: true })
      const r = await run([a])
      expect(r.deleted).toEqual([a.id])
      expect(await authRows(a.id)).toEqual([])
      expect(await identityRows(a.id)).toEqual([])
      expect(await usersRow(a.id)).toEqual([{ invalid: true }])
      await inRun("INSERT INTO public.import_probe VALUES ($1, $2)", [
        randomUUID(),
        a.id,
      ])
      // повтор — той самий стан, не помилка
      const again = await run([a])
      expect(again.deleted).toEqual([a.id])
      expect(await usersRow(a.id)).toEqual([{ invalid: true }])
    })

    it("a row imported as written, then repeated as deleted, ends deleted", async () => {
      const a = row()
      await run([a])
      const r = await run([{ ...a, deleted: true }])
      expect(r.deleted).toEqual([a.id])
      expect(await authRows(a.id)).toEqual([])
      expect(await usersRow(a.id)).toEqual([{ invalid: true }])
    })

    it("a failing DELETE of a fresh id leaves no auth row, no identity, and its own SQLSTATE", async () => {
      await inRun(`CREATE OR REPLACE FUNCTION public.import_probe_refuse() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'probe'; END $$`)
      await inRun(
        `CREATE TRIGGER import_probe_refuse BEFORE DELETE ON better_auth."user"
         FOR EACH ROW EXECUTE FUNCTION public.import_probe_refuse()`
      )
      const a = row({ deleted: true })
      try {
        const e = await run([a]).then(
          () => undefined,
          (x: unknown) => x
        )
        expect(e).toBeDefined()
        expect((e as { code?: string }).code).not.toMatch(/^accounts\./)
        let cause: unknown = e
        let code: unknown
        for (
          let i = 0;
          i < 6 && cause;
          i++, cause = (cause as { cause?: unknown }).cause
        )
          code ??= (cause as { code?: unknown }).code
        expect(code).toBe("23514")
      } finally {
        await inRun('DROP TRIGGER import_probe_refuse ON better_auth."user"')
      }
      expect(await authRows(a.id)).toEqual([])
      expect(await identityRows(a.id)).toEqual([])
      expect(await usersRow(a.id)).toEqual([])
    })
  })

  it("a file with a password hash or a non-JSON line is file-invalid, with no bytes of the line (7)", () => {
    for (const text of [
      JSON.stringify({ ...row(), encrypted_password: "$2a$10$abcdef" }),
      "not json {secret-bytes",
    ]) {
      const e = (() => {
        try {
          parseAccountsFile(text)
        } catch (x) {
          return x as Error
        }
      })()
      expect(e).toMatchObject({ code: "accounts.file-invalid" })
      expect(e!.message).not.toMatch(/abcdef|secret-bytes|@example/)
    }
  })

  it("a blocked id returns as accounts.user-invalid until Users clears it (9, §6)", async () => {
    const a = row({ deleted: true })
    await run([a])
    const back = { ...a, deleted: false }
    const e = await refusalOf([back])
    expect(e).toMatchObject({ code: "accounts.user-invalid" })
    expect(e!.message).toContain(a.id)
    expect(e!.message).toMatch(/line 1/)
    expect(e!.message).not.toContain(a.email)
    expect(await authRows(a.id)).toEqual([])
    expect(await identityRows(a.id)).toEqual([])
    await clearInvalid(a.id)
    const r = await run([back])
    expect(r.written).toEqual([a.id])
    expect(await identityRows(a.id)).toHaveLength(1)
    expect(await usersRow(a.id)).toEqual([{ invalid: false }])
  })

  it("an interrupted run keeps finished rows and a rerun completes it", async () => {
    const blocked = row({ deleted: true })
    await run([blocked])
    const ok = row()
    const e = await refusalOf([ok, { ...blocked, deleted: false }])
    expect(e).toMatchObject({ code: "accounts.user-invalid" })
    expect(await authRows(ok.id)).toHaveLength(1)
    await clearInvalid(blocked.id)
    const r = await run([ok, { ...blocked, deleted: false }])
    expect(r.present).toEqual([ok.id])
    expect(r.written).toEqual([blocked.id])
  })
})
