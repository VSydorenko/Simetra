import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { runTag } from "../../../simetra/test/support"
import {
  type AccountWriteContext,
  writeAccount,
} from "../accounts/write-account"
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

// DB-рівень ядра запису облікового запису: справжній Better Auth на базі
// прогону; відкат, збережений id, тригери провізії й недійсності та
// сторож форми рядків (Р-494-5)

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
const email = () => `core${++seq}-${runTag()}@example.test`

/** Контекст справжнього екземпляра застосунку на пулі ідентичності бази. */
async function withContext<T>(
  fn: (
    ctx: AccountWriteContext,
    auth: ReturnType<typeof appAuth>
  ) => Promise<T>,
  extra: Record<string, unknown> = {}
): Promise<T> {
  const pool = identityPool(db.urls.auth)
  try {
    const auth = appAuth(pool, extra)
    return await fn(
      (await auth.$context) as unknown as AccountWriteContext,
      auth
    )
  } finally {
    await pool.end()
  }
}

const userRows = (id: string) =>
  inRun('SELECT * FROM better_auth."user" WHERE id = $1', [id])

describe("db writeAccount", () => {
  it("keeps the given id, lowercases the email and provisions the Users row", async () => {
    const id = randomUUID()
    const address = email()
    const r = await withContext((ctx) =>
      writeAccount(ctx, {
        id,
        email: address.toUpperCase(),
        name: "",
        emailVerified: true,
        password: "pw-1",
      })
    )
    expect(r).toEqual({ id, email: address })
    expect(
      await inRun(
        'SELECT email, name, "emailVerified" AS v FROM better_auth."user" WHERE id = $1',
        [id]
      )
    ).toEqual([{ email: address, name: "", v: true }])
    expect(
      await inRun(
        `SELECT "providerId" AS p, "accountId" AS a FROM better_auth.account WHERE "userId" = $1`,
        [id]
      )
    ).toEqual([{ p: "credential", a: id }])
    expect(
      await inRun("SELECT invalid FROM app.users WHERE id = $1", [id])
    ).toEqual([{ invalid: false }])
  })

  it("rolls the user back when the account write fails midway", async () => {
    const id = randomUUID()
    await withContext(async (ctx) => {
      const failing: AccountWriteContext = {
        password: ctx.password,
        adapter: {
          ...ctx.adapter,
          transaction: (cb) =>
            ctx.adapter.transaction((trx) =>
              cb({
                ...trx,
                create: (a) =>
                  a.model === "account"
                    ? Promise.reject(new Error("boom"))
                    : trx.create(a),
              })
            ),
        },
      }
      await expect(
        writeAccount(failing, {
          id,
          email: email(),
          name: "n",
          emailVerified: true,
          password: "pw",
        })
      ).rejects.toThrow("boom")
    })
    expect(await userRows(id)).toEqual([])
    expect(await inRun("SELECT id FROM app.users WHERE id = $1", [id])).toEqual(
      []
    )
  })

  it("refuses an id the adapter would replace, with nothing written", async () => {
    const id = "0192f4a0-1b2c-7d3e-8f4a-5b6c7d8e9f01"
    const address = email()
    await withContext(async (ctx) => {
      await expect(
        writeAccount(ctx, {
          id,
          email: address,
          name: "n",
          emailVerified: true,
        })
      ).rejects.toMatchObject({ code: "accounts.id-not-accepted" })
    })
    expect(
      await inRun('SELECT id FROM better_auth."user" WHERE email = $1', [
        address,
      ])
    ).toEqual([])
  })

  it("rolls back and refuses when the adapter stores another id (id-not-kept)", async () => {
    const id = randomUUID()
    const address = email()
    await withContext(async (ctx) => {
      const swapping: AccountWriteContext = {
        password: ctx.password,
        adapter: {
          ...ctx.adapter,
          transaction: (cb) =>
            ctx.adapter.transaction((trx) =>
              cb({
                ...trx,
                // адаптер, що відкинув явний id, — те, від чого стереже звірка
                create: (a) =>
                  trx.create(
                    a.model === "user"
                      ? { ...a, data: { ...a.data, id: randomUUID() } }
                      : a
                  ),
              })
            ),
        },
      }
      await expect(
        writeAccount(swapping, {
          id,
          email: address,
          name: "n",
          emailVerified: true,
          password: "pw",
        })
      ).rejects.toMatchObject({ code: "accounts.id-not-kept" })
    })
    expect(
      await inRun('SELECT id FROM better_auth."user" WHERE email = $1', [
        address,
      ])
    ).toEqual([])
    expect(
      await inRun('SELECT 1 FROM better_auth.account WHERE "userId" = $1', [id])
    ).toEqual([])
  })

  it("leaves a deleted account absent and its Users row invalid", async () => {
    const id = randomUUID()
    const address = email()
    await withContext((ctx) =>
      writeAccount(ctx, {
        id,
        email: address,
        name: "n",
        emailVerified: true,
        password: "pw",
        deleted: true,
      })
    )
    expect(await userRows(id)).toEqual([])
    expect(
      await inRun('SELECT 1 FROM better_auth.account WHERE "userId" = $1', [id])
    ).toEqual([])
    expect(
      await inRun("SELECT invalid FROM app.users WHERE id = $1", [id])
    ).toEqual([{ invalid: true }])
  })

  it("deletes an existing account's row for a deleted input", async () => {
    const id = randomUUID()
    await withContext(async (ctx) => {
      await writeAccount(ctx, {
        id,
        email: email(),
        name: "n",
        emailVerified: true,
      })
      await writeAccount(ctx, {
        id,
        email: email(),
        name: "n",
        emailVerified: true,
        deleted: true,
      })
    })
    expect(await userRows(id)).toEqual([])
    expect(
      await inRun("SELECT invalid FROM app.users WHERE id = $1", [id])
    ).toEqual([{ invalid: true }])
  })

  // Р-494-5: оновлення Better Auth, що змінює форму рядків, червонить тест
  it("writes the same row shape as Better Auth does itself", async () => {
    const written = randomUUID()
    let referenceId = ""
    await withContext((ctx) =>
      writeAccount(ctx, {
        id: written,
        email: email(),
        name: "n",
        emailVerified: true,
        password: "pw",
      })
    )
    // Еталон: штатні виклики Better Auth; екземпляр без `validateUserInfo`,
    // бо поза endpoint-ом хук відмовляє `validation_context_missing`
    await withContext(
      async (ctx, auth) => {
        const internal = (await auth.$context).internalAdapter
        const user = await internal.createUser(
          { email: email(), name: "n", emailVerified: true },
          { method: "admin" }
        )
        await internal.linkAccount({
          userId: user.id,
          providerId: "credential",
          accountId: user.id,
          password: await ctx.password.hash("pw"),
        })
        referenceId = user.id
      },
      { user: {} }
    )
    const shape = (rows: Record<string, unknown>[]) =>
      Object.fromEntries(
        Object.entries(rows[0]!).map(([k, v]) => [
          k,
          v === null ? "null" : v instanceof Date ? "date" : typeof v,
        ])
      )
    for (const [table, col] of [
      ["user", "id"],
      ["account", "userId"],
    ] as const) {
      const sql = `SELECT * FROM better_auth."${table}" WHERE "${col}" = $1`
      const ours = await inRun(sql, [written])
      const theirs = await inRun(sql, [referenceId])
      expect(ours).toHaveLength(1)
      expect(theirs).toHaveLength(1)
      expect(shape(ours)).toEqual(shape(theirs))
    }
  })
})
