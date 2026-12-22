import { execFile } from "node:child_process"
import { resolve } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)
const TEMPLATE = resolve(import.meta.dirname, "..")

export interface ScriptRun {
  code: number
  stdout: string
  stderr: string
}

/** `scripts/import-accounts.mjs` дочірнім процесом чистого `node`, як `pnpm accounts:import`. */
export async function runImportScript(
  args: string[],
  env: Record<string, string>
): Promise<ScriptRun> {
  try {
    const { stdout, stderr } = await exec(
      process.execPath,
      ["scripts/import-accounts.mjs", ...args],
      { cwd: TEMPLATE, env: { PATH: process.env.PATH ?? "", ...env } }
    )
    return { code: 0, stdout, stderr }
  } catch (error) {
    const e = error as ScriptRun
    return { code: e.code, stdout: e.stdout, stderr: e.stderr }
  }
}

/** Імпорт файлу; `written` — id зі звіту скрипта. Відмова — виняток із його stderr. */
export async function importAccountsFile(o: {
  dsn: string
  file: string
  origin: string
  secret: string
}): Promise<{ written: string[] }> {
  const run = await runImportScript(["--file", o.file], {
    SIMETRA_AUTH_DATABASE_URL: o.dsn,
    SIMETRA_APP_ORIGIN: o.origin,
    BETTER_AUTH_SECRET: o.secret,
  })
  if (run.code !== 0)
    throw new Error(`import-accounts exited with ${run.code}: ${run.stderr}`)
  const section = /^written: \d+\n((?: {2}.+\n)*)/m.exec(run.stdout)?.[1] ?? ""
  return {
    written: section
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => line.trim()),
  }
}
