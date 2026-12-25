// Робоча база шаблону на спільному стеку `postgres` і запуск його
// production-збірки: одне джерело для фікстури e2e і `pnpm demo`. Тестового
// коду тут немає — демо його не імпортує; адреси й паролі дає той, хто кличе.
import { spawn, execFile, type ChildProcess } from "node:child_process"
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto"
import { rmSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import pg from "pg"
import {
  PLATFORM_LOGIN_ROLES,
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
} from "simetra/model"
import { PROVIDER_SHADOW_TEMPLATES } from "simetra/schema"
// Той самий SQL грантів, що робить `simetra roles`: друга копія розійшлася б
import {
  identityGrantSql,
  POSTGRES_AUTH_SCHEMAS,
} from "../../../simetra/src/schema/apply/postgres-cluster"
import type { FileStorageConfig } from "simetra/server"

const exec = promisify(execFile)

export const TEMPLATE = resolve(import.meta.dirname, "../../template")

/** Рядки підключення застосунку до однієї бази стека. */
export interface AppDsns {
  SIMETRA_SUPERUSER_DATABASE_URL: string
  SIMETRA_OWNER_DATABASE_URL: string
  SIMETRA_AUTH_DATABASE_URL: string
  SIMETRA_RUNTIME_DATABASE_URL: string
}

export function withDatabase(dsn: string, database: string): string {
  const url = new URL(dsn)
  url.pathname = `/${database}`
  url.search = ""
  return url.toString()
}

/**
 * DSN ролей входу до бази `database`: `superuserUrl` — суперкористувач стека,
 * `secrets` — паролі за іменами `SIMETRA_*_DEV_PASSWORD` (`login-secrets.env`).
 */
export function appDsns(
  superuserUrl: string,
  database: string,
  secrets: Record<string, string>
): AppDsns {
  const login = (role: string, secret: string): string => {
    const password = secrets[secret]
    if (password === undefined || password === "")
      throw new Error(`${secret} is not set`)
    const url = new URL(withDatabase(superuserUrl, database))
    url.username = role
    url.password = password
    return url.toString()
  }
  const [authRole] = PROVIDER_LOGIN_ROLES
  if (authRole === undefined)
    throw new Error("PROVIDER_LOGIN_ROLES names no auth role")
  return {
    SIMETRA_SUPERUSER_DATABASE_URL: withDatabase(superuserUrl, database),
    SIMETRA_OWNER_DATABASE_URL: login(
      PROVIDER_OWNER_ROLES,
      "SIMETRA_OWNER_DEV_PASSWORD"
    ),
    SIMETRA_AUTH_DATABASE_URL: login(authRole, "SIMETRA_AUTH_DEV_PASSWORD"),
    SIMETRA_RUNTIME_DATABASE_URL: login(
      PLATFORM_LOGIN_ROLES.runtime,
      "SIMETRA_RUNTIME_DEV_PASSWORD"
    ),
  }
}

export async function withClient<T>(
  dsn: string,
  fn: (client: pg.Client) => Promise<T>
): Promise<T> {
  const client = new pg.Client({ connectionString: dsn })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}

/**
 * Підключення до бази застосунку: `PUBLIC` втрачає `CONNECT`, і його мають лише
 * ролі застосунку. Інакше будь-яка роль спільного стека (інший застосунок)
 * зайшла б у базу через `PUBLIC`. Власник бази підключається як власник, а
 * суперкористувач обходить перевірку; решті ролей грантів немає. Порядок
 * фіксований: спершу відкликання, потім гранти.
 */
export function connectPrivilegeSql(
  database: string,
  roles: readonly string[]
): string[] {
  return [
    `REVOKE CONNECT ON DATABASE "${database}" FROM PUBLIC`,
    ...roles.map(
      (role) => `GRANT CONNECT ON DATABASE "${database}" TO "${role}"`
    ),
  ]
}

/**
 * Схеми ролі `auth` у базі застосунку — той самий перелік, що створює
 * `simetra roles` (`better_auth` і `agent_oauth`): база стенда йде з шаблону
 * тінь-баз, де їх немає, а таблиці `agent_oauth` створює крок `runDbSetup`.
 */
export function authSchemaSql(authRole: string): string[] {
  return POSTGRES_AUTH_SCHEMAS.map(
    (schema) =>
      `CREATE SCHEMA IF NOT EXISTS "${schema}" AUTHORIZATION "${authRole}"`
  )
}

/**
 * `runSimetra` самого `root`: команда стартує з його теки, тож відносні шляхи
 * (метадані, каталог рантайму) ведуть у цей застосунок, а не в шаблон.
 */
export async function simetraOf(root: string) {
  const { runSimetra } = (await import(
    pathToFileURL(join(root, "scripts/run-process.mjs")).href
  )) as typeof import("../../template/scripts/run-process.mjs")
  return runSimetra
}

/**
 * База розробника тим самим `runDbSetup`, що й `scripts/db-setup.mjs`
 * (міграція Better Auth, `plan`, `apply --yes`), і ознака
 * `simetra.environment = 'development'` рівня бази. Крок `simetra roles`
 * замінено власним: на спільному стеку логіни Simetra мають явний `CONNECT` до
 * бази `simetra`, і `roles` відмовляє (`roles.shared-cluster`) для будь-якої
 * іншої бази. Замість нього — база з шаблону тінь-баз роллю-власником,
 * `CONNECT` і схеми ролі auth (`authSchemaSql`) до міграції та гранти власнику на таблицю
 * ідентичності після неї (`identityGrantSql`). `created` — одразу після
 * `CREATE DATABASE`: демо ставить на базу мітку власності до будь-якого
 * іншого кроку. `root` — застосунок, чиї метадані й кроки беруться: типово сам
 * шаблон.
 */
export async function prepareDatabase(o: {
  database: string
  /** Суперкористувач стека до бази обслуговування `postgres`. */
  maintenanceUrl: string
  dsns: AppDsns
  origin: string
  secret: string
  created?: (client: pg.Client) => Promise<void>
  root?: string
}): Promise<void> {
  const root = o.root ?? TEMPLATE
  // Кроки бази рахують шляхи від власного файлу, тож беруться з самого `root`
  const { runDbSetup } = (await import(
    pathToFileURL(join(root, "scripts/db-setup-steps.mjs")).href
  )) as typeof import("../../template/scripts/db-setup-steps.mjs")
  const owner = PROVIDER_OWNER_ROLES
  const [authRole] = PROVIDER_LOGIN_ROLES
  const template = PROVIDER_SHADOW_TEMPLATES
  if (authRole === undefined)
    throw new Error("PROVIDER_LOGIN_ROLES names no auth role")
  const { schema, name } = PROVIDER_IDENTITY_SOURCES.table
  const superuser = o.dsns.SIMETRA_SUPERUSER_DATABASE_URL
  const applied = await runDbSetup({
    authUrl: o.dsns.SIMETRA_AUTH_DATABASE_URL,
    ownerUrl: o.dsns.SIMETRA_OWNER_DATABASE_URL,
    origin: o.origin,
    secret: o.secret,
    beforeMigration: async () => {
      await withClient(o.maintenanceUrl, async (client) => {
        await client.query(
          `CREATE DATABASE "${o.database}" OWNER "${owner}" TEMPLATE "${template}"`
        )
        await o.created?.(client)
      })
      await withClient(superuser, async (client) => {
        // Логіни, якими хост справді підключається до цієї бази, крім власника
        // й суперкористувача: auth, runtime і споживач outbox власного Centrifugo
        for (const sql of connectPrivilegeSql(o.database, [
          authRole,
          PLATFORM_LOGIN_ROLES.runtime,
          PLATFORM_LOGIN_ROLES.signals,
        ]))
          await client.query(sql)
        for (const sql of authSchemaSql(authRole)) await client.query(sql)
      })
    },
    afterMigration: async () => {
      const grants = identityGrantSql(owner, { schema, name })
      await withClient(superuser, async (client) => {
        await client.query(grants.usage)
        await client.query(grants.table)
      })
    },
  })
  // Файл плану лежить у `plans` застосунку (git-ignored): підготовка його не лишає
  if (applied !== undefined) rmSync(resolve(root, applied), { force: true })
  await withClient(superuser, (client) =>
    client.query(
      `ALTER DATABASE "${o.database}" SET simetra.environment = 'development'`
    )
  )
}

/** Власні рядки `Client` користувача `owner`: коди `<prefix>00000000`… */
export async function insertOwnClients(
  ownerUrl: string,
  o: { owner: string; count: number; prefix: string; description: string }
): Promise<void> {
  await withClient(ownerUrl, async (client) => {
    for (let i = 0; i < o.count; i++)
      await client.query(
        "INSERT INTO app.client (id, code, description, owner_id) VALUES ($1, $2, $3, $4)",
        [
          randomUUID(),
          `${o.prefix}${String(i).padStart(8, "0")}`,
          o.description,
          o.owner,
        ]
      )
  })
}

/**
 * Production-збірка шаблону: `vite build`, а з `mode: "e2e"` — той самий режим,
 * що скрипт `build:e2e` шаблону (файловий транспорт пошти за `#mail`).
 */
export async function buildTemplate(
  mode: "production" | "e2e" = "production"
): Promise<void> {
  const vite = join(
    dirname(
      createRequire(join(TEMPLATE, "package.json")).resolve("vite/package.json")
    ),
    "bin/vite.js"
  )
  try {
    const args = mode === "e2e" ? ["build", "--mode", "e2e"] : ["build"]
    await exec(process.execPath, [vite, ...args], {
      cwd: TEMPLATE,
      env: { ...process.env, NODE_ENV: "production" },
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string }
    throw new Error(`vite build failed:\n${e.stdout ?? ""}${e.stderr ?? ""}`)
  }
}

/**
 * Ключі сервера авторизації агентів стенда (Р-F4-1): production без них не
 * стартує. Нові на кожен запуск, як ключі сигналів: жодного ключа в git.
 */
export function agentOauthKeyEnv(): Record<string, string> {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({
    format: "jwk",
  })
  return {
    SIMETRA_AGENT_OAUTH_COOKIE_KEYS: JSON.stringify([
      randomBytes(32).toString("base64url"),
    ]),
    SIMETRA_AGENT_OAUTH_SIGNING_KEY: JSON.stringify({
      kty: "OKP",
      crv: "Ed25519",
      x: jwk.x,
      d: jwk.d,
    }),
  }
}

/**
 * Оточення сервера збірки: лише рантайм, автентифікація й ключі сервера
 * авторизації агентів; DSN власника й суперкористувача серверу не потрібні.
 */
export function appServerEnv(o: {
  dsns: AppDsns
  origin: string
  port: number
  host: string
  secret: string
  /** Сигнали — опційно, обидві змінні разом (Р4). */
  signals?: { url: string; keys: string }
  /** Сховище файлів — опційно, усі п'ять `SIMETRA_S3_*` разом (Р-ПГ5Б-13). */
  files?: FileStorageConfig
}): Record<string, string> {
  return {
    NODE_ENV: "production",
    PORT: String(o.port),
    HOST: o.host,
    NITRO_HOST: o.host,
    SIMETRA_APP_ORIGIN: o.origin,
    BETTER_AUTH_SECRET: o.secret,
    SIMETRA_RUNTIME_DATABASE_URL: o.dsns.SIMETRA_RUNTIME_DATABASE_URL,
    SIMETRA_AUTH_DATABASE_URL: o.dsns.SIMETRA_AUTH_DATABASE_URL,
    ...agentOauthKeyEnv(),
    ...(o.signals === undefined
      ? {}
      : {
          SIMETRA_SIGNALS_URL: o.signals.url,
          SIMETRA_SIGNALS_KEYS: o.signals.keys,
        }),
    ...(o.files === undefined
      ? {}
      : {
          SIMETRA_S3_ENDPOINT: o.files.endpoint,
          SIMETRA_S3_BUCKET: o.files.bucket,
          SIMETRA_S3_ACCESS_KEY_ID: o.files.accessKeyId,
          SIMETRA_S3_SECRET_ACCESS_KEY: o.files.secretAccessKey,
          SIMETRA_S3_REGION: o.files.region,
        }),
  }
}

export interface ServerRun {
  child: ChildProcess
  output: () => string
  exited: Promise<number | null>
}

/**
 * Сервер збірки `.output/server/index.mjs` з оточенням лише `env` (+ `PATH`).
 * `echo` — дублювати вивід у власний процес (демо), а не лише збирати; `root` —
 * застосунок зі збіркою, типово сам шаблон.
 */
export function startServer(
  env: Record<string, string | undefined>,
  o: { echo?: boolean; root?: string } = {}
): ServerRun {
  const root = o.root ?? TEMPLATE
  const child = spawn(
    process.execPath,
    [join(root, ".output/server/index.mjs")],
    {
      cwd: root,
      env: { PATH: process.env.PATH, ...env } as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    }
  )
  let log = ""
  child.stdout!.on("data", (c: Buffer) => {
    log += c.toString()
    if (o.echo === true) process.stdout.write(c)
  })
  child.stderr!.on("data", (c: Buffer) => {
    log += c.toString()
    if (o.echo === true) process.stderr.write(c)
  })
  const exited = new Promise<number | null>((resolveExit) =>
    child.once("exit", (code) => resolveExit(code))
  )
  return { child, output: () => log, exited }
}

/** Чекає першої HTTP-відповіді сервера на `url`; вихід процесу — помилка. */
export async function waitReady(url: string, server: ServerRun): Promise<void> {
  const deadline = Date.now() + 30_000
  let exited = false
  void server.exited.then(() => (exited = true))
  while (Date.now() < deadline) {
    if (exited)
      throw new Error(`the server exited at start:\n${server.output()}`)
    try {
      await fetch(url, { redirect: "manual" })
      return
    } catch {
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  throw new Error(`the server did not answer in time:\n${server.output()}`)
}

/** Зупиняє сервер: `SIGTERM`, через 5 с — `SIGKILL`. */
export async function stopServer(server: ServerRun): Promise<void> {
  server.child.kill("SIGTERM")
  // Таймер знімається одразу після виходу: інакше він тримав би процес ще 5 с
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    server.exited,
    new Promise((r) => (timer = setTimeout(r, 5_000))),
  ])
  clearTimeout(timer)
  if (server.child.exitCode === null) server.child.kill("SIGKILL")
}
