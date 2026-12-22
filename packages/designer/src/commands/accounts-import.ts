import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { defineCommand } from "citty"
import {
  type AccountImportAuth,
  type AccountImportReport,
  importAccounts,
  parseAccountsFile,
} from "../accounts/import-accounts"
import type { RunResult } from "../cli/command"
import { describeConnection } from "../io/database"
import { DEFAULT_DATABASE_URL_ENV } from "../tools/hints"

// Команда оператора `pnpm accounts:import` шаблону: тут, а не в скрипті, бо
// лише CLI вантажить вихідники designer у монорепо. Екземпляр Better Auth
// віддає модуль застосунку (`--auth`): опції належать застосунку, а
// `better-auth` не стає залежністю designer. Запобіжника «база розробника»
// немає: командою переносять облікові записи в робочу базу. DSN — лише зі
// змінної: argv видно в `ps`.

/** What the `--auth` module returns: an instance over its own `pg` pool. */
interface AccountAuth {
  readonly auth: AccountImportAuth
  readonly close: () => Promise<void>
}

type OpenAccountAuth = (
  databaseUrl: string
) => AccountAuth | Promise<AccountAuth>

/** A refusal before the import starts: exit code 2. */
class AccountsRefusal extends Error {}

const firstLine = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0]

const AUTH_MODULE_FIX =
  "Pass a module that exports openAccountAuth(databaseUrl) returning { auth, close }, like scripts/account-auth.mjs of the application template. Nothing changed. (accounts-auth-module-invalid)"

async function loadOpenAuth(path: string): Promise<OpenAccountAuth> {
  let loaded: Record<string, unknown>
  try {
    loaded = (await import(
      /* @vite-ignore */ pathToFileURL(path).href
    )) as Record<string, unknown>
  } catch (error) {
    throw new AccountsRefusal(
      `cannot load the --auth module ${path} (${firstLine(error)}): the import writes through the Better Auth instance of the application. ${AUTH_MODULE_FIX}`
    )
  }
  if (typeof loaded.openAccountAuth !== "function")
    throw new AccountsRefusal(
      `the --auth module ${path} exports no function openAccountAuth: the import writes through the Better Auth instance of the application. ${AUTH_MODULE_FIX}`
    )
  return loaded.openAccountAuth as OpenAccountAuth
}

/** The report as lines: a count and the `id` of each account, no emails. */
export function formatReport(report: AccountImportReport): string {
  const lines: string[] = []
  for (const key of ["written", "present", "deleted", "unverified"] as const) {
    lines.push(`${key}: ${report[key].length}`)
    for (const id of report[key]) lines.push(`  ${id}`)
  }
  return lines.join("\n")
}

/**
 * Текст відмови імпорту: лише код і повідомлення, без стека й `detail` pg, у
 * яких можуть бути значення рядка.
 */
export function describeFailure(error: unknown): string {
  const code =
    error !== null && typeof error === "object" && "code" in error
      ? `${String(error.code)}: `
      : ""
  return `${code}${error instanceof Error ? error.message : String(error)}`
}

/**
 * `simetra accounts-import`: imports a JSON Lines accounts file through the
 * application's Better Auth instance. Never calls `process.exit`: tests run
 * it in process. `announce` gets the target (`host:port/db`) before the first
 * connection, so a forgotten variable does not pass unnoticed.
 */
export async function runAccountsImport(
  o: { file: string | undefined; auth: string | undefined },
  env: NodeJS.ProcessEnv,
  announce: (line: string) => void
): Promise<RunResult> {
  try {
    if (o.file === undefined || o.file === "")
      throw new AccountsRefusal(
        "--file is not set: the import reads the accounts from a JSON Lines file. Run pnpm accounts:import --file <accounts.jsonl>. Nothing changed. (accounts-file-missing)"
      )
    if (o.auth === undefined || o.auth === "")
      throw new AccountsRefusal(
        `--auth is not set: the import writes through the Better Auth instance of the application. ${AUTH_MODULE_FIX}`
      )
    const dsn = env[DEFAULT_DATABASE_URL_ENV] ?? ""
    if (dsn === "")
      throw new AccountsRefusal(
        `${DEFAULT_DATABASE_URL_ENV} is not set: the import runs under the login role of Better Auth. Set it to the DSN of simetra_auth; pnpm accounts:import passes SIMETRA_AUTH_DATABASE_URL. Nothing changed. (accounts-database-url-missing)`
      )
    const path = resolve(o.file)
    const text = await readFile(path, "utf8").catch((error: unknown) => {
      throw new AccountsRefusal(
        `cannot read the accounts file ${path} (${firstLine(error)}): the import reads one JSON object per line from it. Pass the path of an existing file. Nothing changed. (accounts-file-unreadable)`
      )
    })
    // Файл розбирається до з'єднання: хибний рядок не відкриває пулу
    const accounts = parseAccountsFile(text)
    const openAuth = await loadOpenAuth(resolve(o.auth))
    announce(
      `simetra accounts-import: importing ${accounts.length} account(s) into ${describeConnection(dsn)}\n`
    )
    const { auth, close } = await openAuth(dsn)
    try {
      const report = await importAccounts({ auth, accounts })
      return {
        exitCode: 0,
        stdout: `${formatReport(report)}\n`,
        stderr: "",
      }
    } finally {
      await close()
    }
  } catch (error) {
    const refused = error instanceof AccountsRefusal
    return {
      exitCode: refused ? 2 : 1,
      stdout: "",
      stderr: `simetra accounts-import: ${refused ? error.message : describeFailure(error)}\n`,
    }
  }
}

export default defineCommand({
  meta: {
    name: "accounts-import",
    description: `Import accounts from a JSON Lines file into the database of ${DEFAULT_DATABASE_URL_ENV} through the application's Better Auth instance; prints account ids only`,
  },
  // Обидва необов'язкові для citty: відмову з кодом дає сама команда
  args: {
    file: {
      type: "string",
      description: "Accounts file, one JSON object per line",
    },
    auth: {
      type: "string",
      description:
        "Application module that exports openAccountAuth(databaseUrl) returning { auth, close }",
    },
  },
  async run({ args }) {
    const result = await runAccountsImport(
      { file: args.file, auth: args.auth },
      process.env,
      (line) => process.stderr.write(line)
    )
    process.stdout.write(result.stdout)
    process.stderr.write(result.stderr)
    process.exitCode = result.exitCode
  },
})
