// База на прогін (спека тестового входу §2–§3): шаблон раз на прогін і копії
// з нього. Рецепт — `prepareDatabase` (`create-simetra-app/scripts/lib/
// app-database.mts`), але модель застосовує рушій designer у процесі, а кожне
// з'єднання, яким функція пише, спершу перевіряє базу розробника.
import { randomBytes } from "node:crypto"
import { resolve } from "node:path"
import pg from "pg"
import { parse } from "pg-connection-string"
import {
  buildRuntimeCatalog,
  canonicalSnapshot,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import {
  APPLIED_SNAPSHOT_HASH_FUNCTION_NAME,
  PLATFORM_LOGIN_ROLES,
  PLATFORM_SCHEMA,
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
  quoteIdent,
} from "simetra/model"
import {
  buildPlan,
  executePlan,
  identityGrantSql,
  POSTGRES_AUTH_SCHEMAS,
  PROVIDER_SHADOW_TEMPLATES,
} from "simetra/schema"
import { readMetadataDir } from "../io/metadata-dir"
import { createApplyDatabase, createPgDeltaEngine } from "../schema-engine"
import { type TestingAuthFactory, withAuthContext } from "./auth-pool"
import {
  assertDevelopmentDatabase,
  assertLocalHost,
  developmentApplyDatabase,
} from "./development"
import { TestingError } from "./errors"

/** Passwords of the cluster login roles (`db:setup` of the developer). */
export interface TestingLogins {
  owner: string
  auth: string
  runtime: string
  signals: string
}

/** Connection strings of the four login roles to one run database. */
export type RunDatabaseUrls = TestingLogins

/** The run template made by {@link prepareRunTemplate}. */
export interface RunTemplate {
  /** Database name; pass it to {@link createRunDatabase} as `template`. */
  name: string
  /** Unmarks the template and drops it. */
  drop(): Promise<void>
}

/** A run database copied from the run template. */
export interface RunDatabase {
  name: string
  urls: RunDatabaseUrls
  /** Ends the connections to the database and drops it. */
  drop(): Promise<void>
}

const LOGIN_ENV: Record<keyof TestingLogins, string> = {
  owner: "SIMETRA_OWNER_DEV_PASSWORD",
  auth: "SIMETRA_AUTH_DEV_PASSWORD",
  runtime: "SIMETRA_RUNTIME_DEV_PASSWORD",
  signals: "SIMETRA_SIGNALS_DEV_PASSWORD",
}

const OWNER = PROVIDER_OWNER_ROLES.postgres
const AUTH_ROLE = PROVIDER_LOGIN_ROLES.postgres[0]!
const LOGIN_ROLES: Record<keyof TestingLogins, string> = {
  owner: OWNER,
  auth: AUTH_ROLE,
  runtime: PLATFORM_LOGIN_ROLES.runtime,
  signals: PLATFORM_LOGIN_ROLES.signals,
}
const IDENTITY = PROVIDER_IDENTITY_SOURCES.postgres.table
const TAG = /^[a-z0-9]{1,16}$/
const FLAG_SQL = (name: string) =>
  `ALTER DATABASE ${quoteIdent(name)} SET simetra.environment = 'development'`

/** Паролі з `logins` або зі змінних, які пише `db-dev` шаблону (спека тестового входу §2). */
function resolveLogins(logins: TestingLogins | undefined): TestingLogins {
  const out = {} as TestingLogins
  for (const key of Object.keys(LOGIN_ENV) as (keyof TestingLogins)[]) {
    const value =
      logins === undefined ? process.env[LOGIN_ENV[key]] : logins[key]
    if (value === undefined || value === "")
      throw new TestingError(
        "testing.login-missing",
        logins === undefined
          ? `The password of login role ${LOGIN_ROLES[key]} is missing: set ${LOGIN_ENV[key]} (db-dev writes it) or pass the \`logins\` option. Nothing changed.`
          : `The password of login role ${LOGIN_ROLES[key]} is missing in \`logins.${key}\`. Nothing changed.`
      )
    out[key] = value
  }
  return out
}

/** Ім'я бази з тегом, яке впізнає прибиральник стека: `simetra_<label>_<tag>_<хвіст>`. */
function databaseName(label: string, tag: string | undefined): string {
  if (tag !== undefined && !TAG.test(tag))
    throw new TestingError(
      "testing.invalid-tag",
      "The tag must be 1 to 16 characters of [a-z0-9]. Nothing changed."
    )
  return `simetra_${label}_${tag ?? random6()}_${random6()}`
}

function random6(): string {
  return randomBytes(4).readUInt32BE().toString(36).padStart(6, "0").slice(-6)
}

// Параметри, які DSN ролі задає сам; сесійні `options` адміна не переносяться
const DSN_OWN_PARAMS = new Set([
  "options",
  "host",
  "port",
  "user",
  "password",
  "db",
  "dbname",
  "database",
  "encoding",
])

/**
 * DSN до бази `database` на сервері `adminUrl` — від імені `login` або тих
 * самих облікових даних. Будується з розібраної конфігурації, а не сетерами
 * `URL`: у формі unix-сокета (`postgresql:///db?host=/run/…`, `socket:/run/…`)
 * хоста в URL немає, і `URL` мовчки відкинув би роль і пароль — з'єднання
 * пішло б від PGUSER чи користувача ОС. Тож хост, порт, роль і пароль — явні
 * параметри запиту, які `pg` ставить понад частини URL.
 */
export function runDatabaseDsn(
  adminUrl: string,
  database: string,
  login?: { user: string; password: string }
): string {
  // Параметри — з конфігурації `parse`, а не з `new URL(adminUrl)`: `URL` не
  // розбирає форму libpq з порожнім хостом (`user:pw@/db?host=/sock`), а його
  // `ERR_INVALID_URL` несе весь рядок з паролем; `parse` її розбирає й
  // власну помилку редагує
  const config = parse(adminUrl)
  const out = new URL("postgresql://localhost")
  out.pathname = `/${encodeURIComponent(database)}`
  for (const [key, value] of Object.entries(config)) {
    if (DSN_OWN_PARAMS.has(key)) continue
    // `ssl` з параметра `parse` робить прапорцем; об'єкт `ssl` він виводить з
    // `sslmode` чи `sslcert`, які й так переносяться рядками
    if (typeof value === "string") out.searchParams.append(key, value)
    else if (key === "ssl" && typeof value === "boolean")
      out.searchParams.append(key, value ? "true" : "0")
  }
  if (config.host) out.searchParams.set("host", config.host)
  if (config.port) out.searchParams.set("port", config.port)
  const user = login?.user ?? config.user
  const password = login?.password ?? config.password
  if (user) out.searchParams.set("user", user)
  if (password) out.searchParams.set("password", password)
  return out.toString()
}

function loginUrls(
  adminUrl: string,
  database: string,
  logins: TestingLogins
): RunDatabaseUrls {
  const url = (key: keyof TestingLogins): string =>
    runDatabaseDsn(adminUrl, database, {
      user: LOGIN_ROLES[key],
      password: logins[key],
    })
  return {
    owner: url("owner"),
    auth: url("auth"),
    runtime: url("runtime"),
    signals: url("signals"),
  }
}

async function withClient<T>(
  dsn: string,
  fn: (client: pg.Client) => Promise<T>
): Promise<T> {
  const client = new pg.Client({ connectionString: dsn })
  // Обрив з'єднання не має валити процес тестів: причина дійде запитом
  client.on("error", () => {})
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}

/**
 * Підключення лише ролям застосунку: `PUBLIC` втрачає `CONNECT` (інакше будь-яка
 * роль спільного кластера зайшла б), власник і суперкористувач не потребують
 * гранту. Порядок — спершу відкликання.
 */
async function restrictConnect(admin: pg.Client, name: string): Promise<void> {
  const db = quoteIdent(name)
  await admin.query(`REVOKE CONNECT ON DATABASE ${db} FROM PUBLIC`)
  for (const role of [AUTH_ROLE, LOGIN_ROLES.runtime, LOGIN_ROLES.signals])
    await admin.query(`GRANT CONNECT ON DATABASE ${db} TO ${quoteIdent(role)}`)
}

/** Видаляє базу, також позначену шаблоном; її відсутність — не помилка. */
async function dropDatabase(admin: pg.Client, name: string): Promise<void> {
  const { rows } = await admin.query<{ template: boolean }>(
    "SELECT datistemplate AS template FROM pg_catalog.pg_database WHERE datname = $1",
    [name]
  )
  if (rows[0]?.template === true)
    await admin.query(
      `ALTER DATABASE ${quoteIdent(name)} WITH IS_TEMPLATE false`
    )
  await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`)
}

/**
 * Збій після `CREATE DATABASE` прибирає щойно створену базу; збій прибирання
 * не ховає ні першої помилки, ні імені залишку.
 */
async function dropAfter(
  admin: pg.Client,
  name: string,
  error: unknown
): Promise<never> {
  try {
    await dropDatabase(admin, name)
  } catch (dropError) {
    throw new AggregateError(
      [error, dropError],
      `The step failed and database ${name} could not be dropped; drop it by hand.`,
      { cause: dropError }
    )
  }
  throw error
}

const applyFailed = (what: string, lines: string[]) =>
  new TestingError(
    "testing.apply-failed",
    `${what}:\n${lines.map((l) => `  ${l}`).join("\n")}`
  )

export async function compileProject(project: string): Promise<CompiledModel> {
  const compiled = await compile(await readMetadataDir(resolve(project)))
  if (compiled.model === undefined)
    throw applyFailed(
      `The metadata in ${project} does not compile`,
      compiled.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => `${d.code} ${d.message}`)
    )
  return compiled.model
}

/**
 * План і застосування від входу власника. Пише лише `writer` — він під
 * обгорткою перевірки бази (спека тестового входу §3); `reader` лише читає ціль, а `scratch` пише
 * в жертовну тінь без ознаки, тож обгортка їм не потрібна.
 */
async function applyModel(
  model: CompiledModel,
  ownerUrl: string
): Promise<void> {
  const planned = await buildPlan(
    createPgDeltaEngine(),
    {
      reader: createApplyDatabase({ readOnly: true }),
      scratch: createApplyDatabase({ readOnly: false }),
    },
    model,
    { target: { url: ownerUrl } },
    []
  )
  if (planned.status !== "planned")
    throw applyFailed(
      `The model was not planned (${planned.status})`,
      planned.diagnostics.map((d) => `${d.code} ${d.message}`)
    )
  const { artifact } = planned
  const outcome = await executePlan(
    developmentApplyDatabase(createApplyDatabase({ readOnly: false })),
    { url: ownerUrl },
    artifact,
    {
      mode: "apply",
      planHash: artifact.planHash,
      allow: artifact.requiredPermissions,
      snapshot: canonicalSnapshot(model),
      runtimeCatalog: buildRuntimeCatalog(model),
    }
  )
  if (outcome.status !== "committed")
    throw applyFailed(
      `The model was not applied (${outcome.status})`,
      outcome.diagnostics.map((d) => `${d.code} ${d.message}`)
    )
}

/**
 * Схема Better Auth інстансом фабрики, побудованим на пулі вже перевіреної
 * бази (спека §1); перевірки пулу — у `withAuthContext`.
 */
function migrateIdentity(
  authUrl: string,
  factory: TestingAuthFactory
): Promise<void> {
  return withAuthContext(authUrl, factory, (ctx) => ctx.runMigrations())
}

/**
 * Prepares the run template once per test run (Vitest `globalSetup`): a new
 * database from the provider's shadow template, flagged as a development
 * database, with every schema of the auth role (`POSTGRES_AUTH_SCHEMAS`, as
 * `roles` creates them) owned by that role, the Better Auth schema migrated by
 * the application's `auth` factory (the other schemas stay empty: their tables
 * are the application's code) and the model of `project` (the metadata directory, as the CLI
 * `--dir`) applied as `simetra_owner`; then sealed as a template. `adminUrl`
 * is a superuser of the development cluster on its maintenance database, which
 * must carry the development flag. Throws {@link TestingError}:
 * `testing.login-missing`, `testing.invalid-tag`, `testing.not-local`,
 * `testing.not-development`, `testing.auth-pool`, `testing.apply-failed`; a
 * failure after the database is created drops it.
 *
 * The instance is built before its tables are migrated, so Better Auth logs a
 * schema mismatch once per call; a test factory may set
 * `advanced.database.validateSchema: false` or a `logger` to silence it.
 */
export async function prepareRunTemplate(o: {
  adminUrl: string
  project: string
  auth: TestingAuthFactory
  tag?: string
  logins?: TestingLogins
}): Promise<RunTemplate> {
  const logins = resolveLogins(o.logins)
  const name = databaseName("template", o.tag)
  assertLocalHost(o.adminUrl)
  const shadowTemplate = PROVIDER_SHADOW_TEMPLATES.postgres!
  // Метадані — до бази: проєкт, що не компілюється, не створює нічого
  const model = await compileProject(o.project)
  const urls = loginUrls(o.adminUrl, name, logins)
  await withClient(o.adminUrl, async (admin) => {
    await assertDevelopmentDatabase(admin)
    await admin.query(
      `CREATE DATABASE ${quoteIdent(name)} OWNER ${quoteIdent(OWNER)} TEMPLATE ${quoteIdent(shadowTemplate)}`
    )
    try {
      await admin.query(FLAG_SQL(name))
      await restrictConnect(admin, name)
      await withClient(runDatabaseDsn(o.adminUrl, name), async (su) => {
        await assertDevelopmentDatabase(su)
        // Усі схеми ролі auth — як `roles`: перелік один, з платформи
        for (const schema of POSTGRES_AUTH_SCHEMAS)
          await su.query(
            `CREATE SCHEMA ${quoteIdent(schema)} AUTHORIZATION ${quoteIdent(AUTH_ROLE)}`
          )
        await migrateIdentity(urls.auth, o.auth)
        const grants = identityGrantSql(OWNER, IDENTITY)
        await su.query(grants.usage)
        await su.query(grants.table)
      })
      await applyModel(model, urls.owner)
      await admin.query(
        `ALTER DATABASE ${quoteIdent(name)} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`
      )
    } catch (error) {
      await dropAfter(admin, name, error)
    }
  })
  return {
    name,
    drop: () => withClient(o.adminUrl, (admin) => dropDatabase(admin, name)),
  }
}

/**
 * Copies the run template `template` (its name from
 * {@link prepareRunTemplate}) into a new run database for one test file or
 * test, flagged as a development database, with `CONNECT` for the identity,
 * runtime and signals logins. `urls` are the connection strings of the four
 * login roles to it. Both the maintenance database of `adminUrl` and the
 * template must carry the development flag. Throws {@link TestingError}:
 * `testing.login-missing`, `testing.invalid-tag`, `testing.not-local`,
 * `testing.not-development`, and `testing.template-not-applied` when the copy
 * holds no applied model (the copy is dropped).
 */
export async function createRunDatabase(o: {
  adminUrl: string
  template: string
  tag?: string
  logins?: TestingLogins
}): Promise<RunDatabase> {
  const logins = resolveLogins(o.logins)
  const name = databaseName("run", o.tag)
  assertLocalHost(o.adminUrl)
  await withClient(o.adminUrl, async (admin) => {
    await assertDevelopmentDatabase(admin)
    // До шаблону з `ALLOW_CONNECTIONS false` не під'єднатися: його ознака —
    // за спільним каталогом з цього ж з'єднання
    await assertDevelopmentDatabase(admin, { database: o.template })
    await admin.query(
      `CREATE DATABASE ${quoteIdent(name)} OWNER ${quoteIdent(OWNER)} TEMPLATE ${quoteIdent(o.template)}`
    )
    try {
      // Налаштування бази `TEMPLATE` не копіює: ознака — заново
      await admin.query(FLAG_SQL(name))
      await restrictConnect(admin, name)
      await withClient(runDatabaseDsn(o.adminUrl, name), async (copy) => {
        await assertDevelopmentDatabase(copy)
        const fn = `${quoteIdent(PLATFORM_SCHEMA)}.${quoteIdent(APPLIED_SNAPSHOT_HASH_FUNCTION_NAME)}()`
        const { rows } = await copy.query<{ exists: boolean }>(
          "SELECT pg_catalog.to_regprocedure($1) IS NOT NULL AS exists",
          [fn]
        )
        const hash =
          rows[0]?.exists === true
            ? (
                await copy.query<{ hash: string | null }>(
                  `SELECT ${fn} AS hash`
                )
              ).rows[0]?.hash
            : undefined
        if (hash === undefined || hash === null || hash === "")
          throw new TestingError(
            "testing.template-not-applied",
            `Refused: template ${o.template} holds no applied model; prepare it with prepareRunTemplate. The copy was dropped.`
          )
      })
    } catch (error) {
      await dropAfter(admin, name, error)
    }
  })
  return {
    name,
    urls: loginUrls(o.adminUrl, name, logins),
    drop: () => withClient(o.adminUrl, (admin) => dropDatabase(admin, name)),
  }
}
