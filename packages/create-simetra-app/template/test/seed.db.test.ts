import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  testDatabaseName,
  testSuperuserUrl,
} from "../../../simetra/test/support"

// DB-рівень: `seed` перевіряє ознаку каталогом бази через `simetra dev-check`,
// і лише справжня база показує, що до відмови не записано жодного рядка.
// Сід пише від суперкористувача: тут перевіряється запобіжник, а не ролі
const SEED = fileURLToPath(new URL("../scripts/seed.mjs", import.meta.url))
const exec = promisify(execFile)

let database: string
let url: string

function withDatabase(dsn: string, name: string): string {
  const parsed = new URL(dsn)
  parsed.pathname = `/${name}`
  return parsed.toString()
}

async function sql<R extends pg.QueryResultRow>(
  dsn: string,
  text: string
): Promise<R[]> {
  const client = new pg.Client({ connectionString: dsn })
  await client.connect()
  try {
    return (await client.query<R>(text)).rows
  } finally {
    await client.end()
  }
}

const rows = async () =>
  Number(
    (
      await sql<{ n: string }>(
        url,
        "SELECT (SELECT count(*) FROM app.country) + (SELECT count(*) FROM app.client) AS n"
      )
    )[0]!.n
  )

async function runSeed(): Promise<{ code: number; stderr: string }> {
  return exec(process.execPath, [SEED, "2"], {
    env: { ...process.env, SIMETRA_OWNER_DATABASE_URL: url },
  }).then(
    () => ({ code: 0, stderr: "" }),
    (e: { code: number; stderr: string }) => ({
      code: e.code,
      stderr: e.stderr,
    })
  )
}

beforeAll(async () => {
  database = testDatabaseName("seed")
  await sql(testSuperuserUrl(), `CREATE DATABASE "${database}"`)
  url = withDatabase(testSuperuserUrl(), database)
  // Лише колонки, які пише `seed`
  await sql(
    url,
    `CREATE SCHEMA app;
     CREATE TABLE app.country (id uuid PRIMARY KEY, code text, description text);
     CREATE TABLE app.client (id uuid PRIMARY KEY, code text, description text,
       country_id uuid, owner_id uuid);`
  )
}, 60_000)

afterAll(async () => {
  if (database !== undefined)
    await sql(
      testSuperuserUrl(),
      `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`
    )
}, 60_000)

describe("seed", () => {
  it("refuses a database without the database-level flag before writing, and seeds one with it", async () => {
    const refused = await runSeed()
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain("testing.not-development")
    expect(await rows()).toBe(0)

    await sql(
      testSuperuserUrl(),
      `ALTER DATABASE "${database}" SET simetra.environment = 'development'`
    )
    expect((await runSeed()).code).toBe(0)
    expect(await rows()).toBe(4)
  }, 60_000)
})
