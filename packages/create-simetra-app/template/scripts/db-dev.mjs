// Стек розробника застосунку (`docker/compose.yaml`): `up` пише `.env.dev`
// при першому запуску, піднімає Postgres із `plpgsql_check` і ставить ознаку
// бази розробника на `postgres`; `up --signals`
// додає Centrifugo (після `pnpm db:setup`); `up --files` — Garage (S3) із ключем
// і бакетом та змінними `SIMETRA_S3_*` у `.env.dev`; `down [--volumes]` зупиняє.
// Docker-а скрипт не обходить: усе йде через `docker compose` проєкту.
//
//   pnpm db:dev up [--signals] [--files]
//   pnpm db:dev down [--volumes]
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { filesEnvironment, initGarage } from "./garage-init.mjs"
import { simetraBin } from "./simetra-bin.mjs"
import { generateSignalsKeys } from "./signals-keys.mjs"
import config from "../simetra.config.ts"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const COMPOSE = join(ROOT, "docker/compose.yaml")
export const ENV_FILE = join(ROOT, ".env.dev")
const CENTRIFUGO_CONFIG = join(ROOT, "docker/centrifugo/config.json")

/** База застосунку, яку створює `simetra roles`. */
export const DATABASE = "app"
const APP_PORT = 3000

// Імена ролей входу профілю `postgres`, які створює `simetra roles`. Скрипт
// працює в чистому Node, а `simetra/model` у монорепо — сирий TS, тож імена
// тут літерали; тест звіряє їх із T0
export const LOGIN_ROLES = {
  owner: "simetra_owner",
  auth: "simetra_auth",
  runtime: "simetra_runtime",
  signals: "simetra_signals",
}

const secret = () => randomBytes(18).toString("hex")

/**
 * Змінні `.env.dev`: паролі розробки, адреси ролей входу й ключі сигналів.
 * Паролі — hex, тож у DSN їх не треба кодувати. Імена ролей — `LOGIN_ROLES`.
 */
export async function devEnvironment({
  port = 54329,
  centrifugoPort = 8000,
  passwords = {},
} = {}) {
  const pw = (name) => passwords[name] ?? secret()
  const superuser = pw("superuser")
  const owner = pw("owner")
  const auth = pw("auth")
  const runtime = pw("runtime")
  const signals = pw("signals")
  const dsn = (role, password) =>
    `postgresql://${role}:${password}@127.0.0.1:${port}/${DATABASE}`
  const origin = `http://localhost:${APP_PORT}`
  return {
    SIMETRA_PG_PORT: String(port),
    SIMETRA_PG_SUPERUSER_PASSWORD: superuser,
    SIMETRA_OWNER_DEV_PASSWORD: owner,
    SIMETRA_AUTH_DEV_PASSWORD: auth,
    SIMETRA_RUNTIME_DEV_PASSWORD: runtime,
    SIMETRA_SIGNALS_DEV_PASSWORD: signals,
    SIMETRA_SUPERUSER_DATABASE_URL: dsn("postgres", superuser),
    SIMETRA_OWNER_DATABASE_URL: dsn(LOGIN_ROLES.owner, owner),
    SIMETRA_AUTH_DATABASE_URL: dsn(LOGIN_ROLES.auth, auth),
    SIMETRA_RUNTIME_DATABASE_URL: dsn(LOGIN_ROLES.runtime, runtime),
    SIMETRA_SIGNALS_DATABASE_URL: dsn(LOGIN_ROLES.signals, signals),
    SIMETRA_CENTRIFUGO_PORT: String(centrifugoPort),
    SIMETRA_APP_ORIGIN: origin,
    BETTER_AUTH_SECRET: secret(),
    SIMETRA_SIGNALS_URL: `ws://127.0.0.1:${centrifugoPort}/connection/websocket`,
    // Значення — JSON в одному рядку; лапки навколо нього для `--env-file`
    SIMETRA_SIGNALS_KEYS: `'${await generateSignalsKeys()}'`,
  }
}

export const renderEnvFile = (env) =>
  `# Development secrets of the local stack; written by \`pnpm db:dev up\`, never commit.\n${Object.entries(
    env
  )
    .map(([name, value]) => `${name}=${value}`)
    .join("\n")}\n`

/**
 * Ім'я проєкту compose з назви застосунку: два застосунки на одній машині
 * інакше ділили б том `pg-data`, і `down --volumes` одного стер би базу іншого.
 */
export function composeProject() {
  const { name } = JSON.parse(
    readFileSync(join(ROOT, config.metadataDir, "project.meta.json"), "utf8")
  )
  return `simetra-${String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")}`
}

function compose(args, { signals = false, files = false, input } = {}) {
  const result = spawnSync(
    "docker",
    [
      "compose",
      "-p",
      composeProject(),
      "-f",
      COMPOSE,
      "--env-file",
      ENV_FILE,
      ...(signals ? ["--profile", "signals"] : []),
      ...(files ? ["--profile", "files"] : []),
      ...args,
    ],
    {
      // SQL — у stdin `psql`, а не в argv
      ...(input === undefined ? { stdio: "inherit" } : { input }),
      encoding: "utf8",
      cwd: ROOT,
    }
  )
  if (result.status !== 0) {
    if (input !== undefined)
      process.stderr.write(`${result.stdout ?? ""}${result.stderr ?? ""}`)
    process.exit(result.status ?? 1)
  }
  return result.stdout ?? ""
}

/**
 * Ознака бази розробника на базі обслуговування `postgres`: від неї вхід
 * `@simetrajs/designer/testing` створює бази прогону. Повтор нічого не
 * змінює (`ALTER DATABASE … SET` перезаписує те саме значення).
 */
export const DEVELOPMENT_FLAG_SQL =
  "ALTER DATABASE postgres SET simetra.environment = 'development';\n"

/** `docker compose exec … psql` від суперкористувача; SQL — у stdin. */
export const POSTGRES_PSQL_ARGS = [
  "exec",
  "-T",
  "postgres",
  "psql",
  "-v",
  "ON_ERROR_STOP=1",
  "-U",
  "postgres",
  "-d",
  "postgres",
  "-f",
  "-",
]

/**
 * Старт стека: `up … --wait`, потім ознака — на кожному `up`, а не лише
 * першому: том міг пережити образ. Образ ознаки не несе: його можуть
 * перевикористати поза розробкою, а `initdb` бачить лише порожній том.
 */
export function startStack(run, { signals = false, files = false } = {}) {
  run(["up", "-d", "--build", "--wait"], { signals, files })
  run(POSTGRES_PSQL_ARGS, { input: DEVELOPMENT_FLAG_SQL })
}

/** Конфіг Centrifugo: ним `simetra signals-config` (без секретів). */
function writeCentrifugoConfig(env) {
  const origin = env.SIMETRA_APP_ORIGIN
  const input = JSON.stringify({
    origin,
    issuer: origin,
    jwksUrl: `http://127.0.0.1:${APP_PORT}/simetra/signals/jwks`,
  })
  const result = spawnSync(
    process.execPath,
    [
      simetraBin(),
      "signals-config",
      input,
      join(ROOT, config.metadataDir),
      "--format=json",
    ],
    { encoding: "utf8", cwd: ROOT }
  )
  if (result.status !== 0)
    throw new Error(`signals-config failed:\n${result.stdout}${result.stderr}`)
  mkdirSync(dirname(CENTRIFUGO_CONFIG), { recursive: true })
  writeFileSync(
    CENTRIFUGO_CONFIG,
    `${JSON.stringify(JSON.parse(result.stdout).config, null, 2)}\n`
  )
}

function readEnvFile() {
  return Object.fromEntries(
    readFileSync(ENV_FILE, "utf8")
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("#"))
      .map((line) => {
        const at = line.indexOf("=")
        return [line.slice(0, at), line.slice(at + 1)]
      })
  )
}

/**
 * Змінні файлів дописуються до наявного `.env.dev`, а не перегенеровуються:
 * паролі бази вже діють, а ключ Garage мусить пережити повторний `up --files`.
 */
function ensureFilesEnvironment() {
  const present = readEnvFile()
  const missing = Object.entries(
    filesEnvironment({
      s3Port: Number(process.env.SIMETRA_GARAGE_S3_PORT) || undefined,
    })
  ).filter(([name]) => present[name] === undefined)
  if (missing.length > 0)
    appendFileSync(
      ENV_FILE,
      `${missing.map(([name, value]) => `${name}=${value}`).join("\n")}\n`
    )
}

async function main(argv) {
  const [command, ...flags] = argv
  if (command === "up") {
    if (!existsSync(ENV_FILE))
      writeFileSync(
        ENV_FILE,
        renderEnvFile(
          await devEnvironment({
            port: Number(process.env.SIMETRA_PG_PORT) || undefined,
          })
        ),
        {
          mode: 0o600,
        }
      )
    const signals = flags.includes("--signals")
    if (signals) writeCentrifugoConfig(readEnvFile())
    const files = flags.includes("--files")
    if (files) ensureFilesEnvironment()
    startStack(compose, { signals, files })
    if (files) {
      // Одним `up` Garage піднятий, але без layout S3 не відповідає
      initGarage((args) => compose(args, { files, input: "" }), readEnvFile())
    }
    const parts = [
      "Postgres",
      ...(signals ? ["Centrifugo"] : []),
      ...(files ? ["Garage"] : []),
    ]
    console.log(
      signals || files
        ? `db:dev: ${parts.join(", ")} are up`
        : "db:dev: Postgres is up; run `pnpm db:setup` next"
    )
  } else if (command === "down") {
    if (!existsSync(ENV_FILE)) {
      console.log("db:dev: nothing to stop (no .env.dev)")
      return
    }
    compose([
      "--profile",
      "signals",
      "--profile",
      "files",
      "down",
      ...flags.filter((f) => f === "--volumes"),
    ])
  } else {
    console.error(
      "usage: pnpm db:dev up [--signals] [--files] | down [--volumes]"
    )
    process.exit(1)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  await main(process.argv.slice(2))
