// Кроки бази розробника, спільні для `db-setup.mjs` і фікстури e2e: міграція
// Better Auth від `simetra_auth` і `simetra plan` / `apply` від `simetra_owner`.
// Крок `simetra roles` сюди не входить: його робить лише `db-setup.mjs`, а
// фікстура на спільному стеку замінює його власним (там логіни Simetra мають
// `CONNECT` до інших баз, і `roles` відмовляє, `roles.shared-cluster`).
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { getMigrations } from "better-auth/db/migration"
import pg from "pg"
import config from "../simetra.config.ts"
import { authSchemaOptions, withAuthOptions } from "./auth-options.mjs"
import { simetraBin } from "./simetra-bin.mjs"

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

// Хвости stdout і stderr у повідомленні: достатньо для причини, не заливають
// термінал. CLI designer пише діагностику `ok:false` у stdout, тож лише stderr
// губив би причину.
const OUTPUT_TAIL = 2000

/**
 * Запускає виконуваний файл Node і читає stdout потоком без межі буфера
 * (`spawnSync` з типовим `maxBuffer` обривав довгий вивід `plan`). Збій —
 * виняток із командою, кодом чи сигналом і хвостами stdout та stderr. DSN іде в змінній
 * `SIMETRA_DATABASE_URL` (argv видно в `ps`).
 */
export function runNodeEntry(entry, args, databaseUrl) {
  const command = `simetra ${args[0]}`
  const failure = (cause) =>
    new Error(
      `${command} failed: ${cause}. ` +
        "Rule: every simetra step of the template scripts must exit 0. " +
        "Fix: read the stdout and stderr tails below, correct the cause and rerun the script. " +
        "(template.simetra-failed)"
    )
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: ROOT,
      env: { ...process.env, SIMETRA_DATABASE_URL: databaseUrl },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const out = []
    const err = []
    child.stdout.on("data", (chunk) => out.push(chunk))
    child.stderr.on("data", (chunk) => err.push(chunk))
    child.on("error", (error) => {
      reject(failure(`cannot start the process (${error.message})`))
    })
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolvePromise(Buffer.concat(out).toString("utf8"))
        return
      }
      const tail = (chunks) =>
        Buffer.concat(chunks).toString("utf8").slice(-OUTPUT_TAIL)
      const how = signal === null ? `exit code ${code}` : `signal ${signal}`
      reject(
        failure(
          `${how}\nstdout tail:\n${tail(out)}\nstderr tail:\n${tail(err)}`
        )
      )
    })
  })
}

/**
 * Запускає `simetra <args>` з DSN у змінній `SIMETRA_DATABASE_URL`; повертає
 * весь stdout.
 */
export function runSimetra(args, databaseUrl) {
  return runNodeEntry(simetraBin(), args, databaseUrl)
}

/** Каталог рантайму, над яким команди файлів відкривають рантайм (шлях від `ROOT`). */
export const RUNTIME_CATALOG = "generated/runtime-catalog.json"

/**
 * Запускає `simetra <args>` з виводом прямо в цей процес і повертає код виходу.
 * Для команд оператора (`files:bind`, `files:reconcile`): звіт у stdout і журнал
 * звірки в stderr мають дійти до cron і при успіху, і при відмові, а не лише
 * хвостами в повідомленні збою, як у `runSimetra`. `env` — оточення дочірнього
 * процесу без DSN (фікстура e2e передає оточення сервера).
 */
export function runSimetraStreamed(args, databaseUrl, env = process.env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [simetraBin(), ...args], {
      cwd: ROOT,
      env: { ...env, SIMETRA_DATABASE_URL: databaseUrl },
      stdio: ["ignore", "inherit", "inherit"],
    })
    child.on("error", reject)
    child.on("close", (code) => resolvePromise(code ?? 1))
  })
}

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

/**
 * Таблиці сервера авторизації агентів (спека П4-F §5.4, Р-F4-3). Схему
 * `agent_oauth` створює кластер профілю з власником `simetra_auth`, тож тут
 * лише таблиці від цієї ролі: `CREATE SCHEMA IF NOT EXISTS` вимагав би
 * `CREATE` на базу. Строкових типових значень немає: усі строки ставить
 * годинник JS (Р-F4-11). Ідемпотентно.
 */
export const AGENT_OAUTH_DDL = `
CREATE TABLE IF NOT EXISTS agent_oauth.models (
  model       text        NOT NULL,
  id_hash     text        NOT NULL,
  grant_id    text,
  uid         text,
  payload     jsonb       NOT NULL,
  consumed_at timestamptz,
  expires_at  timestamptz,
  PRIMARY KEY (model, id_hash)
);
CREATE INDEX IF NOT EXISTS models_grant_id ON agent_oauth.models (grant_id);
CREATE INDEX IF NOT EXISTS models_uid ON agent_oauth.models (uid);
CREATE INDEX IF NOT EXISTS models_expires_at ON agent_oauth.models (expires_at);
CREATE TABLE IF NOT EXISTS agent_oauth.agent_grants (
  grant_id     text        PRIMARY KEY,
  user_id      uuid        NOT NULL REFERENCES better_auth."user" (id) ON DELETE CASCADE,
  client_id    text        NOT NULL,
  tenant       uuid,
  created_at   timestamptz NOT NULL,
  last_used_at timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz
);
CREATE INDEX IF NOT EXISTS agent_grants_user_id ON agent_oauth.agent_grants (user_id);
`

/** Крок DDL `agent_oauth` від `simetra_auth`; після міграції Better Auth (FK на `user`). */
export async function migrateAgentOauth(authUrl) {
  const client = new pg.Client({ connectionString: authUrl })
  await client.connect()
  try {
    await client.query(AGENT_OAUTH_DDL)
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
