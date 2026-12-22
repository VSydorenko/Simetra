import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { runImportScript } from "./import-accounts-script"

// `pnpm accounts:import` — обгортка над `simetra accounts-import` (поведінка
// команди — тест designer `accounts-import-command.test.ts`). Тут — що обгортка
// вантажиться чистим `node` і передає DSN `simetra_auth`.
const dir = mkdtempSync(join(tmpdir(), "simetra-import-script-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const file = join(dir, "accounts.jsonl")
writeFileSync(file, "")
const DSN = "postgresql://simetra_auth:secret-pw@127.0.0.1:1/app"

describe("accounts:import script", () => {
  it("refuses without --file", async () => {
    const run = await runImportScript([], { SIMETRA_AUTH_DATABASE_URL: DSN })
    expect(run.code).toBe(2)
    expect(run.stderr).toContain("(accounts-file-missing)")
  }, 60_000)

  it("refuses without SIMETRA_AUTH_DATABASE_URL, whatever SIMETRA_DATABASE_URL holds", async () => {
    const run = await runImportScript(["--file", file], {
      SIMETRA_DATABASE_URL: DSN,
    })
    expect(run.code).toBe(2)
    expect(run.stderr).toContain("(accounts-database-url-missing)")
    expect(run.stderr).toContain("SIMETRA_AUTH_DATABASE_URL")
  }, 60_000)

  it("loads the Better Auth module of the application and names the target", async () => {
    const run = await runImportScript(["--file", file], {
      SIMETRA_AUTH_DATABASE_URL: DSN,
      BETTER_AUTH_SECRET: "simetra-import-script-test-secret-0123456789",
    })
    // Порт 1 закритий: модуль завантажено, відмовило саме з'єднання
    expect(run.code).toBe(1)
    expect(run.stderr).toContain("127.0.0.1:1/app")
    expect(run.stderr).toContain("ECONNREFUSED")
    expect(run.stdout + run.stderr).not.toContain("secret-pw")
  }, 60_000)
})
