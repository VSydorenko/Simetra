// Фікстура e2e: тегована база прогону з ознакою `simetra.environment =
// 'development'` рівня бази, `db-setup`, засів (`seedStand`: користувачі
// Better Auth, права командами, рядки `Client`; той самий, що в `pnpm demo`),
// production-збірка шаблону в режимі Vite `e2e` (відмінний лише `#mail`, умова
// `simetra-e2e`) і сервер `node-server` на 127.0.0.1. Усе піднімає один воркерний `app`; збірку він бере
// з метаданих проєкту Playwright (шов #210: нові ноги — рядки матриці).
import { test as base } from "@playwright/test"
import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import net from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import pg from "pg"
import { betterAuth } from "better-auth"
import type { RuntimeCatalog, SessionClaims } from "simetra/model"
import {
  createCommandRuntime,
  fromPgPool,
  type CommandRuntime,
  type FileStorageConfig,
} from "simetra/server"
import { reportPageErrors } from "./browser"
import { authOptions } from "../template/src/server/auth"
import { objectModules } from "../template/generated/object-modules.server"
import type { AuthSettings } from "../template/src/server/config"
import {
  TEMPLATE,
  appDsns,
  appServerEnv,
  buildTemplate,
  prepareDatabase,
  simetraOf,
  startServer,
  stopServer,
  waitReady,
  withClient,
  withDatabase,
  type ServerRun,
} from "../scripts/lib/app-database.mts"
import {
  databasePorts,
  seedStand,
  type SeedSpec,
} from "../scripts/lib/seed.mts"
import {
  generateSigningKeys,
  signalsDsn,
  startSignals,
} from "../scripts/lib/signals-stand.mts"
import {
  createRunBucket,
  deleteRunBucket,
  runBucketName,
  runContainerLabels,
} from "../../simetra/test/db/external"
import { s3ConfigOf, s3Of, type S3ClientLike } from "../../simetra/test/db/s3"
import { INSTANCE_MARKER_KEY } from "simetra/server"
import { RUNTIME_CATALOG } from "../template/scripts/db-setup-steps.mjs"
import {
  runObjectPatterns,
  runTag,
  testDatabaseName,
  testSuperuserUrl,
} from "../../simetra/test/db/connection"
import { dropTestDatabase } from "../../simetra/test/db/drop-database"
import {
  LOGIN_SECRETS_FILE,
  devSecret,
  testStack,
} from "../../simetra/test/db/profile"
import { cookieHeader, send } from "./http"
import { documentTemplate } from "./document-overlay"
import { momentTemplate } from "./moment-overlay"
import { recordNamesTemplate } from "./record-names-overlay"
import { removeCopies, viteBuild } from "./template-copy"

export { TEMPLATE }

/** Кількість `Client` засіву: дві повні сторінки по 100 і неповна. */
export const SEED_COUNT = 250
/** Власні рядки користувача B: їх бачить лише B. */
export const B_ROWS = 3
/** Власні рядки користувача R (`ClientReader`): ціль відкликання права. */
export const R_ROWS = 3

export interface TestUser {
  id: string
  email: string
  /** Пароль: форма входу в браузері (вхід B поверх живої сесії A). */
  password: string
  /** Заголовок `Cookie` дійсної сесії. */
  cookie: string
  /** Адреса сокета, з якої користувач увійшов (межа частоти рахує її). */
  address: string
}

export type { ServerRun }

export interface App {
  origin: string
  port: number
  secret: string
  /** Id Server Function за ім'ям експорту з маніфесту збірки. */
  functionId: (name: "dataFn") => string
  /** Усі Server Function маніфесту збірки: ім'я експорту → id. */
  serverFunctions: Record<string, string>
  /**
   * Centrifugo прогону: WebSocket-адреса й `kid` ключа підпису. Є лише в
   * воркері з опцією `signals` (`signals.spec`); решта специфікацій ганяє
   * застосунок без сигналів, тож їхній бюджет запитів не знає хвилі
   * приєднання (`docs/architecture/realtime.md` «Потік»).
   */
  signals?: { url: string; kid: string }
  /**
   * Сховище файлів прогону: бакет `run-<тег>` на Garage стека, прив'язаний до
   * бази (`files:bind`), клієнт S3 тестів і вхід адміністратора (`markDeletion`
   * через `dataFn`). Є лише у воркері з опцією `files`.
   */
  files?: { bucket: string; s3: S3ClientLike; admin: TestUser }
  /** Оточення основного сервера: запуск ще одного з однією зміненою змінною. */
  serverEnv: Record<string, string>
  users: { a: TestUser; b: TestUser; r: TestUser }
  /** `CommandRuntime` користувача B з його claims: зовнішні зміни даних. */
  runtimeB: { runtime: CommandRuntime; claims: SessionClaims }
  /** Той самий рантайм з claims адміністратора (`Administrator`): команди прав. */
  runtimeAdmin: { runtime: CommandRuntime; claims: SessionClaims }
  /** Адреса тегованої бази від суперкористувача (звірка стану у тестах). */
  adminUrl: string
  /** Запит від суперкористувача до тегованої бази. */
  query: <T extends pg.QueryResultRow>(
    sql: string,
    params?: unknown[]
  ) => Promise<T[]>
  serverOutput: () => string
  /** Окремий запуск збірки з іншим оточенням (відмова старту). */
  start: (env: Record<string, string | undefined>) => ServerRun
  freePort: () => Promise<number>
}

/** Прибирає лише базу з тегом цього прогону; чужу відмовляється чіпати. */
async function dropDatabase(database: string): Promise<void> {
  if (!runObjectPatterns(runTag()).databases.test(database))
    throw new Error(`Refusing to drop the database "${database}": not tagged`)
  await withClient(withDatabase(testSuperuserUrl(), "postgres"), (client) =>
    dropTestDatabase(client, database)
  )
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolvePort(port))
    })
  })
}

/**
 * Збірка шаблону: цільова ноги `build` матриці; поки є лише production. Режим
 * Vite — `e2e` (`build:e2e`): production-збірка, від якої відмінний лише
 * `#mail` (умова `simetra-e2e`): він веде на файловий транспорт, тож лист коду
 * входу читає скринька тесту. `root` — застосунок: шаблон чи його накладка.
 */
async function build(kind: string, root: string): Promise<void> {
  if (kind !== "production")
    throw new Error(`the e2e build "${kind}" is not supported yet (#210)`)
  if (root === TEMPLATE) await buildTemplate("e2e")
  else await viteBuild(root, {}, "e2e")
}

/** Id Server Function з маніфесту збірки `e2e`: `<sha256>` за іменем експорту. */
function functionIds(root: string): Record<string, string> {
  const ids: Record<string, string> = {}
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith(".mjs")) {
        const text = readFileSync(path, "utf8")
        for (const m of text.matchAll(
          /"([0-9a-f]{64})":\s*\{\s*functionName:\s*"(\w+?)_createServerFn_handler"/g
        ))
          ids[m[2]!] = m[1]!
      }
    }
  }
  walk(join(root, ".output/server"))
  return ids
}

/**
 * Прибирання бакета прогону: маркер прив'язки — об'єкт фікстури, ключі файлів
 * прибирає сама специфікація (`afterEach`), а її останній тест звіряє, що в
 * бакеті лишився лише маркер. Залишок тут — збій прогону, але бакет прогону
 * не лишається на спільному стеку й тоді: залишок (усе в `run-<тег>` створив
 * цей прогін) видаляється до відмови.
 */
async function removeRunBucket(
  s3: S3ClientLike,
  bucket: string
): Promise<void> {
  await s3.deleteObject({ Bucket: bucket, Key: INSTANCE_MARKER_KEY })
  const left = await s3.listObjectsV2({ Bucket: bucket })
  const keys = (left.Contents ?? []).flatMap((o) =>
    o.Key === undefined ? [] : [o.Key]
  )
  for (const key of keys) await s3.deleteObject({ Bucket: bucket, Key: key })
  await deleteRunBucket(runTag(), testStack(), { fetch })
  if (keys.length > 0)
    throw new Error(
      `the run bucket ${bucket} held ${keys.length} object(s) the e2e did not remove (deleted now): ${keys.join(", ")}`
    )
}

async function bringUp(
  buildKind: string,
  withSignals: boolean,
  withFiles: boolean,
  overlay: (() => Promise<string>) | undefined,
  cleanups: Array<() => Promise<void>>
): Promise<App> {
  cleanups.push(removeCopies)
  const root = overlay === undefined ? TEMPLATE : await overlay()
  const runtimeCatalog = JSON.parse(
    readFileSync(join(root, RUNTIME_CATALOG), "utf8")
  ) as RuntimeCatalog
  const database = testDatabaseName("e2e")
  // Роль cluster-wide, але пароль і ім'я — стека: `roles` лише знаходить їх
  cleanups.push(() => dropDatabase(database))
  const dsns = appDsns(testSuperuserUrl(), database, {
    SIMETRA_OWNER_DEV_PASSWORD: devSecret(
      "SIMETRA_OWNER_DEV_PASSWORD",
      LOGIN_SECRETS_FILE
    ),
    SIMETRA_AUTH_DEV_PASSWORD: devSecret(
      "SIMETRA_AUTH_DEV_PASSWORD",
      LOGIN_SECRETS_FILE
    ),
    SIMETRA_RUNTIME_DEV_PASSWORD: devSecret(
      "SIMETRA_RUNTIME_DEV_PASSWORD",
      LOGIN_SECRETS_FILE
    ),
  })
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  // Випадковий на прогін, без секретів репозиторію
  const secret = randomBytes(32).toString("base64url")
  await prepareDatabase({
    database,
    maintenanceUrl: withDatabase(testSuperuserUrl(), "postgres"),
    dsns,
    origin,
    secret,
    root,
  })
  const query = <T extends pg.QueryResultRow>(
    sql: string,
    params?: unknown[]
  ) =>
    withClient(
      dsns.SIMETRA_SUPERUSER_DATABASE_URL,
      async (client) => (await client.query<T>(sql, params)).rows
    )

  // Права: `ClientOwner` рівня `everyUser` діє на всіх без призначень; R
  // отримує `ClientReader`, адміністратор — `Administrator` (засів, команди).
  // `CommandRuntime` — той самий пул ролі рантайму, каталог і шлях, що в
  // сервері: через нього засів призначає ролі від адміністратора, B пише
  // власні рядки й міняє дані «ззовні» (D3), а відкликання (`acceptance.spec.ts`) іде
  // командою адміністратора
  const runtimePool = new pg.Pool({
    connectionString: dsns.SIMETRA_RUNTIME_DATABASE_URL,
  })
  cleanups.push(() => runtimePool.end())
  const runtime = await createCommandRuntime({
    database: fromPgPool(runtimePool),
    catalog: runtimeCatalog,
    objectModules,
  })
  const emailOf = (key: string) => `${key}-${runTag()}@e2e.test`
  const spec: SeedSpec = {
    admin: {
      email: emailOf("admin"),
      name: "User Admin",
      role: "Administrator",
    },
    users: [
      {
        email: emailOf("a"),
        name: "User A",
        roles: [],
        rows: { kind: "shared", count: SEED_COUNT },
      },
      {
        email: emailOf("b"),
        name: "User B",
        roles: [],
        rows: {
          kind: "own",
          count: B_ROWS,
          prefix: "B",
          description: "placeholder",
        },
      },
      {
        email: emailOf("r"),
        name: "User R",
        roles: ["ClientReader"],
        rows: {
          kind: "own",
          count: R_ROWS,
          prefix: "R",
          // `A` — перед `B-only` і `Client N` у порядку списку за описом:
          // рядки R видно в першому екрані списку, і відкликання (acceptance,
          // сценарій в) перевіряє, що вони там лишаються. Не цифра: заголовок
          // картки «Client <опис>» читався б як значення A (`Client N`)
          description: "A R-only",
        },
      },
    ],
  }
  const seeded = await seedStand(
    databasePorts({ dsns, origin, secret, runtime, root }),
    spec
  )
  const users = {} as App["users"]
  const passwords: Record<string, string> = {}
  for (const [key, address] of [
    ["a", "127.0.0.2"],
    ["b", "127.0.0.3"],
    ["r", "127.0.0.4"],
  ] as const) {
    const user = seeded.users.get(emailOf(key))!
    passwords[key] = user.password
    users[key] = {
      id: user.id,
      email: user.email,
      password: user.password,
      cookie: "",
      address,
    }
  }
  const claimsB: SessionClaims = { sub: users.b.id, is_anonymous: false }
  const runtimeB = { runtime, claims: claimsB }
  const runtimeAdmin = {
    runtime,
    claims: { sub: seeded.admin.id, is_anonymous: false } as SessionClaims,
  }
  // Початкові рядки B вставив засів, значення міняє вже рантайм B своїми
  // claims: це і є «зовнішня зміна» його рядків. Новий рядок під час тесту
  // (сценарій 9) створюється вже через `create` рантайму B
  const client = { kind: "Catalog", name: "Client" } as const
  const own = await runtime.read(claimsB, { object: client, limit: 50 })
  if (own.rows.length !== B_ROWS)
    throw new Error(`B sees ${own.rows.length} rows, expected ${B_ROWS}`)
  for (const [i, row] of own.rows.entries())
    await runtime.run(claimsB, {
      action: "update",
      object: client,
      id: String(row.ref),
      expectedVersion: Number(row.version),
      values: { description: `B-only ${i}` },
    })

  // Власний Centrifugo прогону (спека профілю `postgres` §10.1) — лише для воркера з сигналами: мітки
  // прогону дають сторожу стека лише ЗВІТУВАТИ про контейнер, що пережив
  // SIGKILL (чужого він не видаляє); на збої й у teardown контейнер знімає
  // сама фікстура
  let signals: { wsUrl: string; kid: string; keysJson: string } | undefined
  if (withSignals) {
    const stand = await startSignals({
      name: `simetra-e2e-signals-${runTag()}`,
      labels: runContainerLabels(runTag()),
      origin,
      hostPort: port,
      databaseUrl: signalsDsn(testSuperuserUrl(), database, {
        SIMETRA_SIGNALS_DEV_PASSWORD: devSecret(
          "SIMETRA_SIGNALS_DEV_PASSWORD",
          LOGIN_SECRETS_FILE
        ),
      }),
    })
    cleanups.push(() => stand.down())
    // Новий ключ і `kid` на прогін (`docs/architecture/realtime.md` «Токени»):
    // жодного ключа в git
    const keys = await generateSigningKeys()
    signals = { wsUrl: stand.wsUrl, kid: keys.kid, keysJson: keys.json }
  }

  // Бакет прогону (спека профілю `postgres` §10.3): прибирання стоїть у черзі
  // до сервера, тож іде після його зупинки й на збої підйому
  let files: { bucket: string; s3: S3ClientLike } | undefined
  let fileStorage: FileStorageConfig | undefined
  if (withFiles) {
    const stack = testStack()
    const bucket = runBucketName(runTag())
    await createRunBucket(runTag(), stack, fetch)
    const s3 = s3Of(stack)
    cleanups.push(() => removeRunBucket(s3, bucket))
    files = { bucket, s3 }
    fileStorage = { ...s3ConfigOf(stack), bucket }
  }

  await build(buildKind, root)
  const ids = functionIds(root)
  const serverEnv = appServerEnv({
    dsns,
    origin,
    port,
    host: "127.0.0.1",
    secret,
    ...(signals === undefined
      ? {}
      : { signals: { url: signals.wsUrl, keys: signals.keysJson } }),
    ...(fileStorage === undefined ? {} : { files: fileStorage }),
  })
  if (fileStorage !== undefined) {
    // Перша прив'язка — командою оператора `simetra files-bind`, як після
    // `db:setup`: без неї завантаження дають `no-binding`. Причину відмови
    // команда друкує сама, як оператору
    const runSimetra = await simetraOf(root)
    const code = await runSimetra(
      ["files-bind", RUNTIME_CATALOG],
      serverEnv.SIMETRA_RUNTIME_DATABASE_URL ?? "",
      { output: "inherit", env: { ...process.env, ...serverEnv } }
    )
    if (code !== 0) throw new Error(`simetra files-bind exited with ${code}`)
  }
  const start: App["start"] = (env) => startServer(env, { root })
  const server = start(serverEnv)
  cleanups.push(() => stopServer(server))
  await waitReady(`${origin}/`, server)

  for (const key of ["a", "b", "r"] as const) {
    const user = users[key]
    const reply = await send(
      { port },
      {
        method: "POST",
        path: "/api/auth/sign-in/email",
        localAddress: user.address,
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ email: user.email, password: passwords[key] }),
      }
    )
    if (reply.status !== 200)
      throw new Error(
        `sign-in of ${key} answered ${reply.status}: ${reply.text}`
      )
    user.cookie = cookieHeader(reply.setCookie)
  }
  let admin: TestUser | undefined
  if (files !== undefined) {
    const seededAdmin = seeded.admin
    const address = "127.0.0.5"
    const reply = await send(
      { port },
      {
        method: "POST",
        path: "/api/auth/sign-in/email",
        localAddress: address,
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({
          email: spec.admin.email,
          password: seededAdmin.password,
        }),
      }
    )
    if (reply.status !== 200)
      throw new Error(
        `sign-in of admin answered ${reply.status}: ${reply.text}`
      )
    admin = {
      id: seededAdmin.id,
      email: spec.admin.email,
      password: seededAdmin.password,
      cookie: cookieHeader(reply.setCookie),
      address,
    }
  }

  return {
    origin,
    port,
    secret,
    functionId: (name) => {
      const id = ids[name]
      if (id === undefined)
        throw new Error(`no server function "${name}" in the build manifest`)
      return id
    },
    serverFunctions: ids,
    ...(signals === undefined
      ? {}
      : { signals: { url: signals.wsUrl, kid: signals.kid } }),
    ...(files === undefined || admin === undefined
      ? {}
      : { files: { ...files, admin } }),
    serverEnv,
    users,
    runtimeB,
    runtimeAdmin,
    adminUrl: dsns.SIMETRA_SUPERUSER_DATABASE_URL!,
    query,
    serverOutput: server.output,
    start,
    freePort,
  }
}

/**
 * Окремий сервер, чия сторінка `/login` має обидві форми: пароль і код з листа.
 * Окремий, бо друга форма на основному змінила б `/login` решти специфікацій.
 * Лист із кодом читає `mailFile`.
 */
export async function withEmailCodeServer(
  app: App,
  run: (server: {
    origin: string
    port: number
    mailFile: string
    output: () => string
  }) => Promise<void>,
  env: Record<string, string> = {}
): Promise<void> {
  const port = await app.freePort()
  const origin = `http://127.0.0.1:${port}`
  const mailFile = join(
    tmpdir(),
    `simetra-e2e-mail-${process.pid}-${port}.jsonl`
  )
  const server = app.start({
    ...app.serverEnv,
    PORT: String(port),
    SIMETRA_APP_ORIGIN: origin,
    SIMETRA_SIGN_IN_METHODS: "password,email-code",
    SIMETRA_TEST_MAIL_FILE: mailFile,
    ...env,
  })
  try {
    // Відмова старту несе вивід сервера в помилці
    await waitReady(`${origin}/`, server)
    await run({ origin, port, mailFile, output: server.output })
  } finally {
    await stopServer(server)
    await rm(mailFile, { force: true })
  }
}

/** Налаштування входу фікстури: лише пароль, як типове `authSettings()`. */
const PASSWORD_ONLY: AuthSettings = {
  signUp: "closed",
  password: true,
  emailCode: false,
  providers: [],
}

/**
 * Заголовок `Cookie` анонімної сесії Better Auth: серверним API, бо HTTP-шлях
 * анонімного входу вимкнено.
 */
export async function anonymousSession(
  app: App
): Promise<{ cookie: string; id: string }> {
  const pool = new pg.Pool({
    connectionString: app.adminUrl,
    options: "-c search_path=better_auth",
  })
  try {
    // Гейт `validateUserInfo` застосунку відмовляє анонімному запису
    // (`emailVerified: false`); тут він — лише тестова сесія, а HTTP-шлях
    // анонімного входу закрито `disabledPaths`
    const auth = betterAuth({
      ...authOptions(pool, app.origin, app.secret, PASSWORD_ONLY, undefined),
      user: undefined,
    })
    const result = await auth.api.signInAnonymous({ returnHeaders: true })
    return {
      cookie: result.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
      // Як `claims.sub`: id користувачів фікстури теж у нижньому регістрі
      id: result.response.user.id.toLowerCase(),
    }
  } finally {
    await pool.end()
  }
}

export const anonymousCookie = async (app: App): Promise<string> =>
  (await anonymousSession(app)).cookie

// Помилка підйому одна на прогін: без цього кожен із тестів перепідіймав би базу
// й сервер заново й повторював ту саму помилку. Воркер після падіння фікстури
// перезапускається, тож стан тримає ще й файл за тегом прогону.
let setupFailure: string | undefined
const failureFile = () =>
  join(TEMPLATE, "..", "test-results", `setup-failure-${runTag()}.txt`)

function knownFailure(): string | undefined {
  if (setupFailure !== undefined) return setupFailure
  try {
    return readFileSync(failureFile(), "utf8")
  } catch {
    return undefined
  }
}

function recordFailure(error: unknown): void {
  // `CommandFailure` несе лише код у повідомленні: поля помилки — у `error.error`
  const detail = (error as { error?: unknown }).error
  setupFailure =
    (error instanceof Error ? error.message : String(error)) +
    (detail === undefined ? "" : ` ${JSON.stringify(detail)}`)
  mkdirSync(dirname(failureFile()), { recursive: true })
  writeFileSync(failureFile(), setupFailure)
}

export const test = base.extend<
  object,
  {
    app: App
    signals: boolean
    files: boolean
    moment: boolean
    document: boolean
    recordNames: boolean
  }
>({
  // Опція воркера: `test.use({ signals: true })` у файлі дає окремий воркер
  // (і окрему базу, сервер, Centrifugo) лише для цієї специфікації
  signals: [false, { scope: "worker", option: true }],
  // Так само `test.use({ files: true })`: бакет прогону один на тег, тож
  // сховище тримає один воркер за раз: `files.spec` і `record-names.spec`
  // мають його по черзі
  files: [false, { scope: "worker", option: true }],
  // `test.use({ moment: true })`: застосунок — накладка з реквізитом `DateTime`
  moment: [false, { scope: "worker", option: true }],
  // `test.use({ document: true })`: застосунок — накладка з документом `Order`
  document: [false, { scope: "worker", option: true }],
  // `test.use({ recordNames: true })`: накладка з екранами файлів і посиланнями
  // клієнта на файл та іншого клієнта
  recordNames: [false, { scope: "worker", option: true }],
  browser: [
    async ({ browser }, use) => {
      reportPageErrors(browser)
      await use(browser)
    },
    { scope: "worker" },
  ],
  app: [
    async (
      { signals, files, moment, document, recordNames },
      use,
      workerInfo
    ) => {
      const earlier = knownFailure()
      if (earlier !== undefined)
        throw new Error(`the e2e setup failed earlier in this run:\n${earlier}`)
      const cleanups: Array<() => Promise<void>> = []
      const failures: unknown[] = []
      try {
        const kind = String(workerInfo.project.metadata.build)
        let app: App
        try {
          const overlay = document
            ? () => documentTemplate()
            : moment
              ? momentTemplate
              : recordNames
                ? recordNamesTemplate
                : undefined
          app = await bringUp(kind, signals, files, overlay, cleanups)
        } catch (error) {
          recordFailure(error)
          throw error
        }
        await use(app)
      } finally {
        // Навіть коли підйом упав на півдорозі: тегована база не лишається на стеку
        for (const cleanup of cleanups.reverse())
          await cleanup().catch((error: unknown) => failures.push(error))
      }
      if (failures.length > 0) throw failures[0]
    },
    { scope: "worker", timeout: 300_000 },
  ],
})

export { expect } from "@playwright/test"

/** Дані Centrifugo прогону: кидає, якщо специфікація забула `test.use({ signals: true })`. */
export function signalsOf(app: App): { url: string; kid: string } {
  if (app.signals === undefined)
    throw new Error("the app runs without signals: test.use({ signals: true })")
  return app.signals
}
