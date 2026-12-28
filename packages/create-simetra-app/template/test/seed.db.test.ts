import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import type { RunDatabase } from "@simetrajs/designer/testing"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { asAdmin, openRunDatabase, setDevelopmentFlag } from "./run-database"

// DB-рівень: `seed` перевіряє ознаку каталогом бази через `simetra dev-check`,
// і лише справжня база показує, що до відмови не записано жодного рядка. База
// прогону — з моделлю шаблону; сід пише від власника, як у розробника
const SEED = fileURLToPath(new URL("../scripts/seed.mjs", import.meta.url))
const exec = promisify(execFile)

let db: RunDatabase | undefined

const rows = () =>
  asAdmin(db!.name, async (client) =>
    Number(
      (
        await client.query<{ n: string }>(
          "SELECT (SELECT count(*) FROM app.country) + (SELECT count(*) FROM app.client) + (SELECT count(*) FROM app.contract) AS n"
        )
      ).rows[0]!.n
    )
  )

const prices = () =>
  asAdmin(db!.name, async (client) =>
    (
      await client.query<{ n: string }>(
        "SELECT count(*) FILTER (WHERE r.period <= now()) AS n FROM app.product p JOIN app.product_prices r ON r.product_id = p.id GROUP BY p.code ORDER BY p.code"
      )
    ).rows.map((row) => Number(row.n))
  )

async function runSeed(): Promise<{ code: number; stderr: string }> {
  return exec(process.execPath, [SEED, "2"], {
    env: { ...process.env, SIMETRA_OWNER_DATABASE_URL: db!.urls.owner },
  }).then(
    () => ({ code: 0, stderr: "" }),
    (e: { code: number; stderr: string }) => ({
      code: e.code,
      stderr: e.stderr,
    })
  )
}

beforeAll(async () => {
  db = await openRunDatabase()
  // База прогону народжується з ознакою, а перший кейс — відмова без неї
  await setDevelopmentFlag(db.name, false)
}, 60_000)

afterAll(() => db?.drop(), 60_000)

describe("seed", () => {
  it("refuses a database without the database-level flag before writing, and seeds one with it", async () => {
    const refused = await runSeed()
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain("testing.not-development")
    expect(await rows()).toBe(0)

    await setDevelopmentFlag(db!.name, true)
    expect((await runSeed()).code).toBe(0)
    // 2 країни, 2 клієнти й по два договори на кожного
    expect(await rows()).toBe(8)
    // Ціни: по дві дати на кожен із п'яти товарів, у двох — третя, жодна не в
    // майбутньому
    expect(await prices()).toEqual([3, 3, 2, 2, 2])
  }, 60_000)
})
