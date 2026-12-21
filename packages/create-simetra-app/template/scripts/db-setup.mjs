// База розробника (`docs/architecture/host-template.md` «Сесія й claims»,
// порядок спеки профілю `postgres` §4.2):
// `simetra roles` від суперкористувача → міграція Better Auth від
// `simetra_auth` → повторний `simetra roles` (адресні гранти на
// `better_auth."user"`) → `simetra plan` і `simetra apply` від `simetra_owner`.
// DSN беруться лише зі змінних оточення: argv видно в `ps`. Пункти плану, які
// `apply` дозволяє лише явно, — у `SIMETRA_DB_SETUP_ALLOW` (значення `--allow`).
import { runDbSetup, runSimetra } from "./db-setup-steps.mjs"
import { fileStorageFromEnv } from "./files-config.mjs"
import config from "../simetra.config.ts"

function requiredEnv(name) {
  const value = process.env[name]
  if (value === undefined || value === "") {
    console.error(`db-setup: ${name} is not set`)
    process.exit(1)
  }
  return value
}

const superuserUrl = requiredEnv("SIMETRA_SUPERUSER_DATABASE_URL")
const authUrl = requiredEnv("SIMETRA_AUTH_DATABASE_URL")
const ownerUrl = requiredEnv("SIMETRA_OWNER_DATABASE_URL")

// База застосунку ще не існує, тож до першого запису перевіряється лише хост
// (`simetra dev-check --host-only`): суперкористувач не має бити по чужому
// серверу
try {
  for (const url of [superuserUrl, authUrl, ownerUrl])
    await runSimetra(["dev-check", "--host-only"], url)
} catch (error) {
  console.error(`db-setup: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}

// Крок 1 створює ролі й схему `better_auth`; без нього міграції немає де йти.
// Після міграції таблиця ідентичності з'явилась: повторний запуск дає
// власнику гранти на неї
// Пароли ролей входу бази розробника (`pnpm db:dev up` пише їх у `.env.dev`):
// `roles --dev-passwords` ставить їх лише ролям, яких сам щойно створив; коли
// задано хоч одну змінну, прапорець іде, і відсутні названо відмовою `roles`
const withDevPasswords = [
  "SIMETRA_OWNER_DEV_PASSWORD",
  "SIMETRA_AUTH_DEV_PASSWORD",
  "SIMETRA_RUNTIME_DEV_PASSWORD",
  "SIMETRA_SIGNALS_DEV_PASSWORD",
].some((name) => (process.env[name] ?? "") !== "")
const roles = () =>
  runSimetra(
    [
      "roles",
      config.metadataDir,
      ...(withDevPasswords ? ["--dev-passwords"] : []),
    ],
    superuserUrl
  )
try {
  const applied = await runDbSetup({
    authUrl,
    ownerUrl,
    beforeMigration: roles,
    afterMigration: roles,
    allow: process.env.SIMETRA_DB_SETUP_ALLOW,
  })
  console.log(
    applied === undefined
      ? "db-setup: the database already matches the metadata"
      : `db-setup: applied ${applied}`
  )
} catch (error) {
  console.error(`db-setup: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}

// Файли: коли S3 задано, бакет прив'язується до щойно налаштованої бази тут же
// (`files:bind`); без S3 крок не потрібен, а часткова множина змінних — відмова
let filesConfigured = false
try {
  filesConfigured = fileStorageFromEnv(process.env) !== undefined
} catch (error) {
  console.error(`db-setup: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}
if (filesConfigured) {
  // Динамічно: `simetra/server` і SDK вантажаться лише коли файли справді задано
  const { runBind } = await import("./files-bind.mjs")
  const code = await runBind(process.env)
  if (code !== 0) process.exit(code)
}
