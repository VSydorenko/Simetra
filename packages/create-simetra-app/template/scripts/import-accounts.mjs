// Імпорт облікових записів з файлу JSON Lines (спека маршруту на postgres
// §5.3): скрипт оператора, поза `src/` і поза збіркою. На відміну від
// `dev-user` він не лише для розробки — ним переносять облікові записи у
// робочу базу, тож запобіжника «база розробника» тут немає: захист — закрита
// схема файлу, передперевірка «усе або нічого» й перевірка тригера провізії
// в `importAccounts`. Пароль не пишеться; вхід імпортованого — кодом на пошту
// чи провайдером.
import { readFile } from "node:fs/promises"
import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { importAccounts, parseAccountsFile } from "@simetrajs/designer/accounts"
import { betterAuth } from "better-auth"
import pg from "pg"
import { authSchemaOptions, withAuthOptions } from "./auth-options.mjs"

/**
 * Читає файл і імпортує його рядки; повертає звіт за `id` (без email).
 * `dsn` — роль `simetra_auth`. Відмова розбору чи імпорту — виняток
 * `AccountsError` до першого запису.
 */
export async function importAccountsFile(o) {
  // Файл розбирається до з'єднання: хибний рядок не відкриває пулу
  const accounts = parseAccountsFile(await readFile(o.file, "utf8"))
  const pool = new pg.Pool({
    connectionString: withAuthOptions(o.dsn),
    max: 2,
  })
  // Обрив з'єднання між запитами не має валити процес
  pool.on("error", () => {})
  try {
    // Реєстрація вимкнена: імпорт пише облікові записи ядром, не маршрутами
    const auth = betterAuth(
      authSchemaOptions(pool, { origin: o.origin, secret: o.secret })
    )
    return await importAccounts({ auth, accounts })
  } finally {
    await pool.end()
  }
}

/** Звіт рядками: лічильник і `id` кожного запису, жодного email. */
export function formatReport(report) {
  const lines = []
  for (const key of ["written", "present", "deleted", "unverified"]) {
    lines.push(`${key}: ${report[key].length}`)
    for (const id of report[key]) lines.push(`  ${id}`)
  }
  return lines.join("\n")
}

/**
 * Текст відмови для оператора: лише код і повідомлення, без стека й `detail`
 * pg, у яких можуть бути значення рядка.
 */
export function describeFailure(error) {
  const code =
    error !== null && typeof error === "object" && "code" in error
      ? `${String(error.code)}: `
      : ""
  return `${code}${error instanceof Error ? error.message : String(error)}`
}

function invokedAsCommand() {
  const invoked = process.argv[1]
  if (invoked === undefined) return false
  try {
    return (
      realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url))
    )
  } catch {
    return false
  }
}

function fail(message) {
  console.error(message)
  process.exit(1)
}

if (invokedAsCommand()) {
  const flag = process.argv.indexOf("--file")
  const file = flag === -1 ? undefined : process.argv[flag + 1]
  if (file === undefined || file === "")
    fail("import-accounts: usage: import-accounts.mjs --file <accounts.jsonl>")
  const dsn = process.env.SIMETRA_AUTH_DATABASE_URL
  if (dsn === undefined || dsn === "")
    fail("import-accounts: SIMETRA_AUTH_DATABASE_URL is not set")
  importAccountsFile({
    dsn,
    file,
    origin: process.env.SIMETRA_APP_ORIGIN ?? "http://localhost:3000",
    secret: process.env.BETTER_AUTH_SECRET,
  })
    .then((report) => console.log(formatReport(report)))
    .catch((error) => {
      fail(describeFailure(error))
    })
}
