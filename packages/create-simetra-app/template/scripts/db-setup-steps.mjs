// Кроки бази розробника, спільні для `db-setup.mjs` і фікстури e2e: міграція
// Better Auth від `simetra_auth` і `simetra plan` / `apply` від `simetra_owner`.
// Крок `simetra roles` сюди не входить: його робить лише `db-setup.mjs`, а
// фікстура на спільному стеку замінює його власним (там логіни Simetra мають
// `CONNECT` до інших баз, і `roles` відмовляє, `roles.shared-cluster`).
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { getMigrations } from "better-auth/db/migration"
import pg from "pg"
import config from "../simetra.config.ts"
import { authSchemaOptions, withAuthOptions } from "./auth-options.mjs"
import { runSimetra } from "./run-process.mjs"

/** Каталог рантайму, над яким команди файлів відкривають рантайм (шлях від `ROOT`). */
export const RUNTIME_CATALOG = "generated/runtime-catalog.json"

async function migrateBetterAuth(authUrl, { origin, secret }) {
  const pool = new pg.Pool({
    connectionString: withAuthOptions(authUrl),
    max: 1,
  })
  try {
    const { runMigrations } = await getMigrations(
      authSchemaOptions(pool, { origin, secret })
    )
    await runMigrations()
  } finally {
    await pool.end()
  }
}

// DDL таблиць сервера авторизації агентів — файл пакета `simetra`, тож з
// оновленням пакета приходить і він. Шлях, а не `import`: скрипт іде звичайним
// `node`, який входів пакета у воркспейсі (сирий TS) не вантажить
const AGENT_OAUTH_SCHEMA = createRequire(import.meta.url).resolve(
  "simetra/shell/agent-oauth/schema.sql"
)

/**
 * Крок DDL `agent_oauth` від `simetra_auth`; після міграції Better Auth (FK на
 * `user`). Схему `agent_oauth` створює кластер профілю з власником
 * `simetra_auth`, тож тут лише таблиці. Ідемпотентно.
 */
export async function migrateAgentOauth(authUrl) {
  const ddl = await readFile(AGENT_OAUTH_SCHEMA, "utf8")
  const client = new pg.Client({ connectionString: authUrl })
  await client.connect()
  try {
    await client.query(ddl)
  } finally {
    await client.end()
  }
}

/**
 * Порядок кроків: `beforeMigration` (ролі й схема `better_auth`) → міграція
 * Better Auth → таблиці `agent_oauth` → `afterMigration` (гранти власнику на таблицю ідентичності) →
 * `plan` і `apply` від власника. Повертає шлях застосованого плану чи
 * `undefined`, коли база вже збігається з метаданими. `allow` — значення
 * `--allow` для `apply`.
 */
export async function runDbSetup({
  authUrl,
  ownerUrl,
  beforeMigration,
  afterMigration,
  origin = "http://localhost:3000",
  secret,
  allow = undefined,
}) {
  await beforeMigration()
  await migrateBetterAuth(authUrl, { origin, secret })
  await migrateAgentOauth(authUrl)
  await afterMigration()
  const planned = JSON.parse(
    await runSimetra(["plan", config.metadataDir, "--format=json"], ownerUrl)
  )
  if (planned.planHash === undefined || planned.file === undefined)
    return undefined
  await runSimetra(
    [
      "apply",
      planned.file,
      config.metadataDir,
      `--plan-hash=${planned.planHash}`,
      // `apply` — руйнівний інструмент, і без підтвердження CLI відмовляє;
      // рішення — за людиною, що запустила `db-setup`
      "--yes",
      // Пункти плану, які `apply` дозволяє лише явно (`drift`, `delete:…`);
      // перелік іде з оточення, бо рішення — за людиною, що запустила `db-setup`
      ...(allow === undefined || allow === "" ? [] : [`--allow=${allow}`]),
    ],
    ownerUrl
  )
  return planned.file
}
