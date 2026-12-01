import { inspect } from "node:util"
import pg from "pg"
import { parse } from "pg-connection-string"
import { describe, expect, it } from "vitest"
import { withSessionOptions } from "../../../simetra/test/db/connection"
import { runDatabaseDsn } from "../testing/run-database"

// DSN ролей бази прогону: `pg` має розібрати назад саме ту роль, базу й хост,
// і для TCP, і для обох форм unix-сокета, у яких URL хоста не має
const LOGIN = { user: "simetra_runtime", password: "p@ss:w/rd%" }

/** Що візьме `pg` під час з'єднання (конструктор з'єднання не відкриває). */
function seen(dsn: string) {
  const c = new pg.Client({ connectionString: dsn })
  return {
    user: c.user,
    password: c.password,
    database: c.database,
    host: c.host,
    port: c.port,
  }
}

describe("runDatabaseDsn", () => {
  it.each([
    [
      "tcp",
      withSessionOptions(
        "postgresql://postgres:secret@127.0.0.1:54332/postgres?sslmode=disable",
        "-c role=x"
      ),
      { host: "127.0.0.1", port: 54332 },
    ],
    [
      "libpq socket",
      "postgresql:///postgres?host=/var/run/postgresql&port=5433",
      { host: "/var/run/postgresql", port: 5433 },
    ],
    [
      "libpq socket with credentials and an empty host",
      "postgresql://postgres:secret@/postgres?host=/var/run/postgresql",
      { host: "/var/run/postgresql", port: 5432 },
    ],
    [
      "socket: form",
      "socket:/var/run/postgresql?db=postgres",
      { host: "/var/run/postgresql", port: 5432 },
    ],
  ])("keeps the login role, database and host of %s", (_form, admin, at) => {
    const dsn = runDatabaseDsn(admin, "simetra_run_abc_123456", LOGIN)
    expect(seen(dsn)).toEqual({
      ...LOGIN,
      database: "simetra_run_abc_123456",
      ...at,
    })
    // Сесійні `options` адміна (стартова роль) у DSN ролі не переходять
    expect(parse(dsn).options).toBeUndefined()
  })

  it("keeps the admin credentials without a login and other parameters of the admin URL", () => {
    const dsn = runDatabaseDsn(
      "postgresql://postgres:secret@localhost:5432/postgres?sslmode=disable",
      "simetra_template_abc_123456"
    )
    expect(seen(dsn)).toMatchObject({
      user: "postgres",
      password: "secret",
      database: "simetra_template_abc_123456",
      host: "localhost",
    })
    expect(new URL(dsn).searchParams.get("sslmode")).toBe("disable")
  })

  it("carries ssl, which pg reads as a flag, back in a form pg reads the same way", () => {
    for (const [ssl, expected] of [
      ["true", true],
      ["0", false],
    ] as const) {
      const dsn = runDatabaseDsn(
        `postgresql://postgres:secret@localhost/postgres?ssl=${ssl}`,
        "simetra_run_abc_123456"
      )
      expect(parse(dsn).ssl).toBe(expected)
    }
  })

  // Помилка розбору `URL` (`ERR_INVALID_URL`) несе весь рядок у полі `input`:
  // рядок, який не розбирається, відмовляє без пароля в жодному полі помилки
  it("refuses an unparsable admin URL without the password in the error", () => {
    let error: unknown
    try {
      runDatabaseDsn(
        "postgresql://postgres:secret@[bad/postgres",
        "simetra_run_abc_123456",
        LOGIN
      )
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(Error)
    expect(inspect(error)).not.toContain("secret")
  })
})
