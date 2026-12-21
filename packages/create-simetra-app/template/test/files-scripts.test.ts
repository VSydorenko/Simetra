import { execFile } from "node:child_process"
import { resolve } from "node:path"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

// Скрипти `pnpm files:bind` / `pnpm files:reconcile` — обгортки над командами
// CLI `simetra files-bind` / `files-reconcile` (поведінка команд — тест
// designer `files-commands.test.ts`). Тут — що обгортка вантажиться чистим
// `node`, передає DSN ролі рантайму й віддає вивід і код команди.

const exec = promisify(execFile)
const TEMPLATE = resolve(__dirname, "..")

const S3 = {
  SIMETRA_S3_ENDPOINT: "http://127.0.0.1:3900",
  SIMETRA_S3_BUCKET: "app-files",
  SIMETRA_S3_ACCESS_KEY_ID: "GKabc",
  SIMETRA_S3_SECRET_ACCESS_KEY: "secret-value",
  SIMETRA_S3_REGION: "garage",
}

async function runScript(
  script: string,
  env: Record<string, string>
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await exec(
      process.execPath,
      [`scripts/${script}`],
      { cwd: TEMPLATE, env: { PATH: process.env.PATH ?? "", ...env } }
    )
    return { code: 0, stdout, stderr }
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string }
    return { code: e.code, stdout: e.stdout, stderr: e.stderr }
  }
}

describe("file operator scripts (Р-ПГ5Б-15)", () => {
  it.each([
    ["files-bind.mjs", "pnpm files:bind"],
    ["files-reconcile.mjs", "pnpm files:reconcile"],
  ])(
    "%s without S3 exits non-zero with the command's files-not-configured",
    async (script, hint) => {
      const result = await runScript(script, {})
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(hint)
      expect(result.stderr).toContain("(files-not-configured)")
    },
    60_000
  )

  it.each(["files-bind.mjs", "files-reconcile.mjs"])(
    "%s passes SIMETRA_RUNTIME_DATABASE_URL, not SIMETRA_DATABASE_URL, as the DSN",
    async (script) => {
      const result = await runScript(script, {
        ...S3,
        SIMETRA_DATABASE_URL: "postgresql://owner@127.0.0.1:1/app",
      })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain("(files-runtime-url-missing)")
      expect(result.stdout + result.stderr).not.toContain("secret-value")
    },
    60_000
  )
})
