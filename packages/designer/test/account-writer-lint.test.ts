import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

// Одне місце запису рядків `user`/`account`: ядро — єдиний писар, інакше
// форма рядка й перевірка id розходяться між шляхами
const SRC = join(dirname(fileURLToPath(import.meta.url)), "../src")
const CORE = "accounts/write-account.ts"
const WRITE =
  /\.(?:create|delete|update)\(\s*\{\s*model:\s*["'`](?:user|account)["'`]/

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name)
    if (e.isDirectory())
      return e.name === "__tests__" ? [] : productionFiles(path)
    return /\.ts$/.test(e.name) && !/\.(?:test|support)\.ts$/.test(e.name)
      ? [path]
      : []
  })
}

function offenders(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([name, text]) => name !== CORE && WRITE.test(text))
    .map(([name]) => name)
}

describe("account rows are written only by the core", () => {
  it("finds no write of user/account outside the core in src", () => {
    const files = Object.fromEntries(
      productionFiles(SRC).map((f) => [
        relative(SRC, f),
        readFileSync(f, "utf8"),
      ])
    )
    expect(Object.keys(files)).toContain(CORE)
    expect(offenders(files)).toEqual([])
  })

  it("flags an adapter.create of a user outside the core", () => {
    expect(
      offenders({
        "testing/x.ts": 'await ctx.adapter.create({\n model: "user", data })',
        [CORE]: 'await trx.create({ model: "user", data })',
      })
    ).toEqual(["testing/x.ts"])
  })
})
