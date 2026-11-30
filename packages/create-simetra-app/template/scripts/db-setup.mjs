// База розробника (спека П4-D §4.3, порядок спеки профілю `postgres` §4.2):
// `simetra roles` від суперкористувача → міграція Better Auth від
// `simetra_auth` → повторний `simetra roles` (адресні гранти на
// `better_auth."user"`) → `simetra plan` і `simetra apply` від `simetra_owner`.
// DSN беруться лише зі змінних оточення: argv видно в `ps`. Пункти плану, які
// `apply` дозволяє лише явно, — у `SIMETRA_DB_SETUP_ALLOW` (значення `--allow`).
import { assertLoopback, DevGuardRefusal } from "./dev-guard.mjs"
import { runDbSetup, runSimetra } from "./db-setup-steps.mjs"
import pg from "pg"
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

// Ознаки рівня бази ще немає (її ставить оператор після `roles`), тож до
// першого запису перевіряється лише хост: суперкористувач не має бити по
// чужому серверу
try {
  for (const url of [superuserUrl, authUrl, ownerUrl]) assertLoopback(url)
} catch (error) {
  if (!(error instanceof DevGuardRefusal)) throw error
  console.error(`db-setup ${error.message}`)
  process.exit(1)
}

// Крок 1 створює ролі й схему `better_auth`; без нього міграції немає де йти.
// Після міграції таблиця ідентичності з'явилась: повторний запуск дає
// власнику гранти на неї
// Пароли ролей входу бази розробника (`pnpm db:dev up` пише їх у `.env.dev`):
// `roles --dev-passwords` ставить їх лише ролям, яких сам щойно створив
const withDevPasswords = [
  "SIMETRA_OWNER_DEV_PASSWORD",
  "SIMETRA_AUTH_DEV_PASSWORD",
  "SIMETRA_RUNTIME_DEV_PASSWORD",
  "SIMETRA_SIGNALS_DEV_PASSWORD",
].every((name) => (process.env[name] ?? "") !== "")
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
  // Ознака бази розробника: без неї `dev-user` і `seed` відмовляють. Скрипт
  // працює лише з loopback (перевірка вище), тож ознака ставиться тут
  await markDevelopment(superuserUrl)
  console.log(
    applied === undefined
      ? "db-setup: the database already matches the metadata"
      : `db-setup: applied ${applied}`
  )
} catch (error) {
  console.error(`db-setup: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
}

async function markDevelopment(url) {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    const { rows } = await client.query("SELECT current_database() AS name")
    const name = rows[0].name.replaceAll('"', '""')
    await client.query(
      `ALTER DATABASE "${name}" SET simetra.environment = 'development'`
    )
  } finally {
    await client.end()
  }
}
