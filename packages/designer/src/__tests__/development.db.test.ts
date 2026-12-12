import { execFile } from "node:child_process"
import { resolve } from "node:path"
import { promisify } from "node:util"
import pg from "pg"
import { describe, expect, it, vi } from "vitest"
import { withSessionOptions } from "../../../simetra/test/support"
import { createApplyDatabase } from "../schema-engine"
import {
  assertDevelopmentDatabase,
  developmentApplyDatabase,
} from "../testing/development"
import { markDevelopmentDatabase, withCopy } from "./support/db"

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
})
