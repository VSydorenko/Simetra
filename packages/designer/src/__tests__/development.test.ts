import { inspect } from "node:util"
import pg from "pg"
import type { ApplyDatabase, ApplyTransaction } from "simetra/schema"
import { describe, expect, it, vi } from "vitest"
import { runDevCheck } from "../commands/dev-check"
import { identityPool, withAuthContext } from "../testing/auth-pool"
import {
  assertDevelopmentDatabase,
  assertLocalHost,
  developmentApplyDatabase,
  type DevelopmentClient,
} from "../testing/development"

// Спека тестового входу §3: хост перевіряють усі три точки, і кожна —
// до запиту. Фейк завжди відповідає «ознака є», тож відмову дає лише хост
const REMOTE = "postgresql://u:secret@db.example.test:5432/app"
const LOCAL = "postgresql://u:secret@127.0.0.1:5432/app"

const refusal = (code: string) => ({ name: "TestingError", code })

function fakeClient(
  host: string | undefined,
  development: boolean,
  database = "app"
) {
  const query = vi.fn(() =>
    Promise.resolve({ rows: [{ development, database }] })
  )
  const client: DevelopmentClient = { host, query }
  return { client, query }
}

/**
 * Порт apply: кожна транзакція — свій `tx` зі своїм журналом запитів, тож
 * перевірка в окремій транзакції видна як другий журнал. Ознака — `development`.
 */
function fakeApply(development: boolean) {
  const transactions: string[][] = []
  const transaction = vi.fn(
    (_db: unknown, _end: unknown, fn: (t: ApplyTransaction) => unknown) => {
      const queries: string[] = []
      transactions.push(queries)
      const tx: ApplyTransaction = {
        query: <R extends Record<string, unknown>>(sql: string) => {
          queries.push(sql)
          return Promise.resolve([
            { development, database: "app" },
          ] as unknown as R[])
        },
        extract: () => Promise.reject(new Error("unused")),
      }
      return Promise.resolve(fn(tx))
    }
  )
  const inner = {
    transaction,
    statement: vi.fn(() => Promise.resolve()),
  } as unknown as ApplyDatabase
  return { inner, transaction, transactions }
}

describe("assertLocalHost", () => {
  it.each([
    REMOTE,
    // `host` у параметрах перекриває хост адреси, повторний — останній
    "postgresql://u:secret@localhost/app?host=db.example.test",
    "postgresql://u:secret@localhost/app?host=127.0.0.1&host=db.example.test",
    "postgresql://u:secret@[bad/x",
  ])("refuses %s as testing.not-local without quoting it", (dsn) => {
    let error: unknown
    try {
      assertLocalHost(dsn)
    } catch (e) {
      error = e
    }
    expect(error).toMatchObject(refusal("testing.not-local"))
    expect((error as Error).message).not.toContain("secret")
  })

  it.each([
    LOCAL,
    "postgresql://u@[::1]:5432/app",
    "postgresql://u@localhost/app?host=/var/run/postgresql",
  ])("lets %s through", (dsn) => {
    expect(() => assertLocalHost(dsn)).not.toThrow()
  })
})

describe("assertDevelopmentDatabase", () => {
  it("refuses a client on a remote host before any query", async () => {
    const { client, query } = fakeClient("db.example.test", true)
    await expect(assertDevelopmentDatabase(client)).rejects.toMatchObject(
      refusal("testing.not-local")
    )
    expect(query).not.toHaveBeenCalled()
  })

  it("refuses a database without the flag", async () => {
    const { client } = fakeClient("127.0.0.1", false)
    await expect(assertDevelopmentDatabase(client)).rejects.toMatchObject(
      refusal("testing.not-development")
    )
  })

  it.each([
    ["app", "app"],
    ["My App", '"My App"'],
    ['a"; DROP', '"a""; DROP"'],
  ])("gives the ready command for the database %s", async (name, quoted) => {
    const { client } = fakeClient("127.0.0.1", false, name)
    await expect(assertDevelopmentDatabase(client)).rejects.toThrow(
      `ALTER DATABASE ${quoted} SET simetra.environment = 'development';`
    )
  })

  it("asks about the current database, or the named one", async () => {
    const { client, query } = fakeClient("/var/run/postgresql", true)
    await assertDevelopmentDatabase(client)
    await assertDevelopmentDatabase(client, { database: "tmpl" })
    expect(query.mock.calls.map((c) => (c as unknown[])[1])).toEqual([
      [null],
      ["tmpl"],
    ])
  })
})

describe("developmentApplyDatabase", () => {
  it("refuses a remote target before opening the transaction", async () => {
    const { inner, transaction } = fakeApply(true)
    const body = vi.fn()
    await expect(
      developmentApplyDatabase(inner).transaction(
        { url: REMOTE },
        "commit",
        body
      )
    ).rejects.toMatchObject(refusal("testing.not-local"))
    expect(transaction).not.toHaveBeenCalled()
    expect(body).not.toHaveBeenCalled()
  })

  it("checks the flag first on the same transaction and skips the body without it", async () => {
    const { inner, transactions } = fakeApply(false)
    const body = vi.fn()
    await expect(
      developmentApplyDatabase(inner).transaction(
        { url: LOCAL },
        "commit",
        body
      )
    ).rejects.toMatchObject(refusal("testing.not-development"))
    expect(body).not.toHaveBeenCalled()
    expect(transactions).toEqual([
      [expect.stringContaining("pg_db_role_setting")],
    ])
  })

  it("runs the body on the checked transaction", async () => {
    const { inner, transactions } = fakeApply(true)
    const result = await developmentApplyDatabase(inner).transaction(
      { url: LOCAL },
      "rollback",
      async (tx) => {
        await tx.query("SELECT 1")
        return 42
      }
    )
    expect(result).toBe(42)
    // Одна транзакція: тіло йде на тому самому `tx`, що отримав перевірку
    expect(transactions).toEqual([
      [expect.stringContaining("pg_db_role_setting"), "SELECT 1"],
    ])
  })

  it("does not pass a statement outside a transaction through", async () => {
    const { inner } = fakeApply(true)
    await expect(
      developmentApplyDatabase(inner).statement({ url: LOCAL }, "SELECT 1")
    ).rejects.toThrow("transactions only")
    expect(inner.statement).not.toHaveBeenCalled()
  })
})

describe("withAuthContext", () => {
  // Другий рядок `URL` не розбирає: відмова має прийти раніше за `new URL`
  // пулу ідентичності, без пароля в помилці
  it.each([REMOTE, "postgresql://u:secret@/app?host=db.example.test"])(
    "refuses %s before the pool connects or the factory runs",
    async (url) => {
      const connect = vi
        .spyOn(pg.Pool.prototype, "connect")
        .mockImplementation(() =>
          Promise.reject(new Error("a connection was attempted"))
        )
      try {
        const factory = vi.fn()
        const fn = vi.fn()
        let error: unknown
        try {
          await withAuthContext(url, factory, fn)
        } catch (e) {
          error = e
        }
        expect(error).toMatchObject(refusal("testing.not-local"))
        expect(inspect(error)).not.toContain("secret")
        expect(connect).not.toHaveBeenCalled()
        expect(factory).not.toHaveBeenCalled()
        expect(fn).not.toHaveBeenCalled()
      } finally {
        connect.mockRestore()
      }
    }
  )
})

describe("identityPool", () => {
  // Форма libpq з порожнім хостом: `URL` її не розбирає, а його
  // `ERR_INVALID_URL` несе весь рядок з паролем у полі `input`
  const SOCKET = "postgresql://u:secret@/app?host=/var/run/postgresql"

  it("builds the pool of the libpq empty-host form, and no error out of withAuthContext carries the password", async () => {
    const pool = identityPool(SOCKET)
    try {
      expect(pool.options).toMatchObject({
        host: "/var/run/postgresql",
        user: "u",
        password: "secret",
        database: "app",
        options: "-c search_path=better_auth",
      })
    } finally {
      await pool.end()
    }
    const connect = vi
      .spyOn(pg.Pool.prototype, "connect")
      .mockImplementation(() => Promise.reject(new Error("no database here")))
    try {
      let error: unknown
      try {
        await withAuthContext(SOCKET, vi.fn(), vi.fn())
      } catch (e) {
        error = e
      }
      // Відмова — від з'єднання, а не від розбору рядка
      expect(error).toMatchObject({ message: "no database here" })
      expect(inspect(error)).not.toContain("secret")
    } finally {
      connect.mockRestore()
    }
  })
})

describe("simetra dev-check --host-only", () => {
  const env = (url: string) => ({ SIMETRA_DATABASE_URL: url })

  it("passes a loopback host without connecting", async () => {
    // Порт 1 ніхто не слухає: спроба з'єднання дала б код 1
    const result = await runDevCheck(
      { hostOnly: true },
      env("postgresql://u:secret@127.0.0.1:1/app")
    )
    expect(result).toMatchObject({ exitCode: 0, stderr: "" })
  })

  it("refuses a remote host with testing.not-local", async () => {
    const result = await runDevCheck({ hostOnly: true }, env(REMOTE))
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("testing.not-local")
    expect(result.stderr).not.toContain("secret")
  })
})
