import { execFile } from "node:child_process"
import { resolve } from "node:path"
import { promisify } from "node:util"
import pg from "pg"
import { describe, expect, it, vi } from "vitest"
import {
  authLoginRole,
  withSessionOptions,
} from "../../../simetra/test/support"
import { createApplyDatabase } from "../schema-engine"
import {
  assertDevelopmentDatabase,
  developmentApplyDatabase,
} from "../testing/development"
import {
  asSuperuser,
  markDevelopmentDatabase,
  query,
  withCopy,
  withRuntimeLogin,
} from "./support/db"

// DB-рівень: ознаку судить каталог самої бази (`pg_db_role_setting`), а
// підробку `options=-c` (спека тестового входу §3) приймає лише справжній сервер
const BIN = resolve(__dirname, "../../bin/simetra.mjs")
const FORGED = "-c simetra.environment=development"
const exec = promisify(execFile)

const refusal = (code: string) => ({ name: "TestingError", code })

async function withClient<T>(
  url: string,
  fn: (client: pg.Client) => Promise<T>
): Promise<T> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}

/** `simetra dev-check` так, як його кличуть скрипти шаблону: DSN у змінній. */
async function devCheck(
  url: string
): Promise<{ code: number; stderr: string }> {
  return exec(process.execPath, [BIN, "dev-check"], {
    env: { ...process.env, SIMETRA_DATABASE_URL: url },
  }).then(
    (r) => ({ code: 0, stderr: r.stderr }),
    (e: { code: number; stderr: string }) => ({
      code: e.code,
      stderr: e.stderr,
    })
  )
}

/** Тіло транзакції порту з перевіркою; повертає, чи тіло виконалось. */
async function applyBody(url: string): Promise<unknown> {
  const body = vi.fn(async () => "body")
  const outcome = await developmentApplyDatabase(
    createApplyDatabase({ readOnly: false })
  )
    .transaction({ url }, "rollback", body)
    .catch((error: unknown) => error)
  return body.mock.calls.length === 0 ? outcome : "body"
}

describe("development database check", () => {
  it("judges the flag by the database, not by the session, on every entry point", async () => {
    await withCopy("", async (url, name) => {
      const forged = withSessionOptions(url, FORGED)
      await withClient(forged, async (client) => {
        // Підробка справді діє на сесії: саме їй повірив би `current_setting`
        const { rows } = await client.query<{ v: string }>(
          "SELECT current_setting('simetra.environment') AS v"
        )
        expect(rows[0]!.v).toBe("development")
        await expect(assertDevelopmentDatabase(client)).rejects.toMatchObject(
          refusal("testing.not-development")
        )
        await expect(
          assertDevelopmentDatabase(client, { database: name })
        ).rejects.toMatchObject(refusal("testing.not-development"))
      })
      const cli = await devCheck(forged)
      expect(cli.code).toBe(1)
      expect(cli.stderr).toContain("testing.not-development")
      // Готова команда для бази з'єднання: ім'я дає каталог
      expect(cli.stderr).toMatch(
        new RegExp(
          `ALTER DATABASE "?${name}"? SET simetra\\.environment = 'development';`
        )
      )
      expect(await applyBody(forged)).toMatchObject(
        refusal("testing.not-development")
      )

      // Ознака іншої бази кластера — не ознака цієї: каталог спільний
      await withCopy("", async (otherUrl, other) => {
        await markDevelopmentDatabase(otherUrl)
        await withClient(url, async (client) => {
          await expect(assertDevelopmentDatabase(client)).rejects.toMatchObject(
            refusal("testing.not-development")
          )
          // Названа база читається за спільним каталогом із цього з'єднання
          await assertDevelopmentDatabase(client, { database: other })
        })
      })

      await markDevelopmentDatabase(url)
      await withClient(url, async (client) => {
        await assertDevelopmentDatabase(client)
        await assertDevelopmentDatabase(client, { database: name })
      })
      expect((await devCheck(url)).code).toBe(0)
      expect(await applyBody(url)).toBe("body")
    })
  })

  // Налаштування ролі (`ALTER ROLE … SET`) діє на сесії так само, як ознака,
  // але ставить його не оператор бази: оракул — `setrole = 0` запиту
  // `DEVELOPMENT_DATABASE_SQL`. Роль тегована, у формі ролі входу auth
  // профілю: спільних ролей стека тест не змінює
  it("is not fooled by a role-level setting, in this database or in all", async () => {
    await withCopy("", async (url, name) => {
      await withRuntimeLogin(
        url,
        [],
        async (loginUrl) => {
          const role = `"${decodeURIComponent(new URL(loginUrl).username)}"`
          for (const scope of [`IN DATABASE "${name}"`, ""]) {
            await query(
              asSuperuser(url),
              `ALTER ROLE ${role} ${scope} SET simetra.environment = 'development'`
            )
            try {
              await withClient(loginUrl, async (client) => {
                // Налаштування справді діє на сесії ролі
                const { rows } = await client.query<{ v: string }>(
                  "SELECT current_setting('simetra.environment') AS v"
                )
                expect(rows[0]!.v).toBe("development")
                await expect(
                  assertDevelopmentDatabase(client)
                ).rejects.toMatchObject(refusal("testing.not-development"))
                await expect(
                  assertDevelopmentDatabase(client, { database: name })
                ).rejects.toMatchObject(refusal("testing.not-development"))
              })
              const cli = await devCheck(loginUrl)
              expect(cli.code).toBe(1)
              expect(cli.stderr).toContain("testing.not-development")
              expect(await applyBody(loginUrl)).toMatchObject(
                refusal("testing.not-development")
              )
            } finally {
              await query(
                asSuperuser(url),
                `ALTER ROLE ${role} ${scope} RESET simetra.environment`
              )
            }
          }
        },
        authLoginRole()
      )
    })
  })
})
