// `pnpm demo` / `pnpm demo:drop`: шаблон на локальному стеку `postgres` для
// людини в браузері. База демо одна й постійна; створення й видалення — під
// замком стека, бо DB-прогін, що йде одночасно, побачив би нову чи зниклу базу
// у звірці сторожа. Сервер працює вже без замка: база в обох знімках
// сторожа однакова.
import { randomBytes } from "node:crypto"
import net from "node:net"
import { currentStack } from "../../../../scripts/db-stack.mjs"
import {
  postgresLockPath,
  loginSecrets,
  stackUrl,
  withStackLock,
} from "../../../../scripts/db-stack.mjs"
import pg from "pg"
import {
  createCommandRuntime,
  fromPgPool,
  type CommandRuntime,
} from "simetra/server"
import { assertLocalHost } from "../../../designer/src/testing/development"
import { createDevUser } from "../../template/scripts/dev-user.mjs"
import { objectModules } from "../../template/generated/object-modules.server.ts"
import runtimeCatalog from "../../template/generated/runtime-catalog.json" with { type: "json" }
import {
  appDsns,
  appServerEnv,
  buildTemplate,
  prepareDatabase,
  startServer,
  stopServer,
  waitReady,
  withClient,
  withDatabase,
  type AppDsns,
} from "./app-database.mts"
import {
  SEED_VERSION,
  databasePorts,
  grantRole,
  revokeRole,
  seedStand,
  type SeedAdmin,
  type SeedUser,
} from "./seed.mts"
import {
  generateSigningKeys,
  removeSignalsContainers,
  signalsDsn,
  startSignals,
} from "./signals-stand.mts"

/** The demo database on the postgres stack. */
export const DEMO_DATABASE = "simetra_demo"
export const DEMO_PORT = 3000
export const DEMO_ORIGIN = `http://localhost:${DEMO_PORT}`

// Мітка власності — коментар бази: демо видаляє лише базу зі своєю міткою.
// `incomplete` стоїть від `CREATE DATABASE` до кінця підготовки, тож
// обірвана підготовка впізнається й готується заново. Готова база несе хеш
// знімка згенерованого каталогу й версію засіву: зміна моделі чи складу
// робить базу застарілою, і її перестворюють
export const DEMO_MARK = {
  incomplete: "simetra-demo:incomplete",
  /** The bare prefix: every ready mark of this demo starts with it. */
  readyPrefix: "simetra-demo:ready",
} as const

/** The ready mark of a database prepared for this catalog and this seed. */
export const readyMark = (
  snapshotHash: string = runtimeCatalog.snapshotHash,
  seedVersion: string = SEED_VERSION
): string => `${DEMO_MARK.readyPrefix}:${snapshotHash}:${seedVersion}`

/**
 * Demo users. Everyone has `ClientOwner` (`everyUser`); by a command
 * Alice also gets `WarehouseKeeper` and Rita `ClientReader`. `Client` rows of each; Alice's come with the
 * shared `Country`, `Contract` and `Product` rows.
 */
export const DEMO_USERS: readonly (SeedUser & { key: string })[] = [
  {
    key: "alice",
    email: "alice@demo.test",
    name: "Alice",
    roles: ["WarehouseKeeper"],
    rows: { kind: "shared", count: 250 },
  },
  {
    key: "bob",
    email: "bob@demo.test",
    name: "Bob",
    roles: [],
    rows: { kind: "own", count: 5, prefix: "B", description: "Bob's client" },
  },
  {
    key: "rita",
    email: "rita@demo.test",
    name: "Rita",
    roles: ["ClientReader"],
    rows: { kind: "own", count: 5, prefix: "R", description: "Rita's client" },
  },
]

/** The rights actor of the demo: holds `Administrator`, runs `demo:rights`. */
export const DEMO_ADMIN: SeedAdmin = {
  email: "admin@demo.test",
  name: "Admin",
  role: "Administrator",
}

// Власний Centrifugo демо (спека профілю `postgres` §10.1): мітка й ім'я окремі від контейнерів
// стека, тож залишок попереднього запуску знімається лише за нею
export const DEMO_SIGNALS_LABEL = "simetra-demo=signals"
const DEMO_SIGNALS_NAME = "simetra-demo-signals"

export type DemoState = "absent" | "ready" | "stale" | "incomplete" | "foreign"

/**
 * State of the demo database from its row (`undefined` — no such database).
 * `stale` — the demo's own ready mark of another catalog or seed (or the old
 * bare mark): recreated, never `foreign`. A comment that merely starts with
 * the prefix (`simetra-demo:readyX`) is not the demo's.
 */
export function demoState(
  row: { comment: string | null } | undefined,
  current: string = readyMark()
): DemoState {
  if (row === undefined) return "absent"
  const { comment } = row
  if (comment === current) return "ready"
  if (comment === DEMO_MARK.incomplete) return "incomplete"
  if (
    comment === DEMO_MARK.readyPrefix ||
    comment?.startsWith(`${DEMO_MARK.readyPrefix}:`) === true
  )
    return "stale"
  return "foreign"
}

export type DemoStep = "create" | "recreate" | "reuse" | "drop" | "nothing"

/** What `command` does with the demo database in `state`; throws on a foreign one. */
export function demoStep(command: "up" | "drop", state: DemoState): DemoStep {
  if (state === "foreign")
    throw new Error(
      `refused: the database "${DEMO_DATABASE}" exists but was not created by the demo (no "${DEMO_MARK.readyPrefix}" comment); it is left untouched`
    )
  if (command === "drop") return state === "absent" ? "nothing" : "drop"
  // База з міткою ready до правила CONNECT лишає PUBLIC CONNECT, доки її не
  // перестворено (`pnpm demo:drop`)
  if (state === "ready") return "reuse"
  return state === "incomplete" || state === "stale" ? "recreate" : "create"
}

interface Stack {
  maintenanceUrl: string
  dsns: AppDsns
}

/** Адреси лише локального стека: нелокальний хост — відмова до першого запиту. */
export function demoStack(
  superuserUrl: string,
  secrets: Record<string, string>
): Stack {
  const dsns = appDsns(superuserUrl, DEMO_DATABASE, secrets)
  const maintenanceUrl = withDatabase(superuserUrl, "postgres")
  for (const url of [maintenanceUrl, ...Object.values(dsns)])
    assertLocalHost(url)
  return { maintenanceUrl, dsns }
}

/**
 * Позначка стека в повідомленнях: порожня для стека 1 (тексти без змін),
 * інакше змінна, якою обирають той самий стек для `demo` і `demo:drop`.
 */
export function stackNote(index: number): string {
  return index === 1 ? "" : ` (SIMETRA_STACK=${index})`
}

export function busyMessage(index: number, detail: string): string {
  return `DB run in progress on the postgres stack${stackNote(index)}, retry when it ends (${detail})`
}

export function noDemoMessage(index: number): string {
  return `demo: no ${DEMO_DATABASE} database${stackNote(index)}; nothing to drop`
}

async function readState(maintenanceUrl: string): Promise<DemoState> {
  const rows = await withClient(maintenanceUrl, async (client) => {
    const result = await client.query<{ comment: string | null }>(
      "SELECT pg_catalog.shobj_description(oid, 'pg_database') AS comment FROM pg_catalog.pg_database WHERE datname = $1",
      [DEMO_DATABASE]
    )
    return result.rows
  })
  return demoState(rows[0])
}

async function dropDemo(maintenanceUrl: string): Promise<void> {
  await withClient(maintenanceUrl, (client) =>
    client.query(`DROP DATABASE IF EXISTS "${DEMO_DATABASE}" WITH (FORCE)`)
  )
}

const comment = (mark: string): string =>
  `COMMENT ON DATABASE "${DEMO_DATABASE}" IS '${mark}'`

// Замок стека береться одразу або ніколи: демо — команда, а не прогін, що чекає
async function underLock(fn: () => Promise<void>): Promise<void> {
  try {
    await withStackLock(postgresLockPath(), fn)
  } catch (error) {
    if (
      error instanceof Error &&
      / stack is in use by PID /.test(error.message)
    )
      throw new Error(busyMessage(currentStack().index, error.message))
    throw error
  }
}

async function createDemo(
  stack: Stack,
  origin: string,
  secret: string
): Promise<Record<string, string>> {
  const { dsns } = stack
  await prepareDatabase({
    database: DEMO_DATABASE,
    maintenanceUrl: stack.maintenanceUrl,
    dsns,
    origin,
    secret,
    created: (client) =>
      client.query(comment(DEMO_MARK.incomplete)).then(() => undefined),
  })
  // Користувачі, права й рядки — одна функція засіву; паролі випадкові, їх
  // створює вона ж
  const passwords: Record<string, string> = {}
  await withRuntime(dsns, async (runtime) => {
    const result = await seedStand(
      databasePorts({ dsns, origin, secret, runtime }),
      { admin: DEMO_ADMIN, users: DEMO_USERS }
    )
    passwords[DEMO_ADMIN.email] = result.admin.password
    for (const [email, user] of result.users) passwords[email] = user.password
  })
  await withClient(stack.maintenanceUrl, (client) =>
    client.query(comment(readyMark()))
  )
  return passwords
}

/** Рантайм від ролі рантайму бази демо; пул закривається на будь-якому виході. */
async function withRuntime<T>(
  dsns: AppDsns,
  fn: (runtime: CommandRuntime) => Promise<T>
): Promise<T> {
  const pool = new pg.Pool({
    connectionString: dsns.SIMETRA_RUNTIME_DATABASE_URL,
  })
  try {
    const runtime = await createCommandRuntime({
      database: fromPgPool(pool),
      catalog: runtimeCatalog,
      objectModules,
    })
    return await fn(runtime)
  } finally {
    await pool.end()
  }
}

// Пароль випадковий і друкується щоразу: повторний запуск
// міняє його наявному користувачу, у файл він не пишеться
async function setPasswords(
  dsns: AppDsns,
  origin: string,
  secret: string
): Promise<Record<string, string>> {
  const passwords: Record<string, string> = {}
  for (const user of [...DEMO_USERS, DEMO_ADMIN]) {
    const result = await createDevUser({
      dsn: dsns.SIMETRA_AUTH_DATABASE_URL,
      email: user.email,
      name: user.name,
      origin,
      secret,
    })
    passwords[user.email] = result.password
  }
  return passwords
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolvePort) => {
    const server = net.createServer()
    server.once("error", () => resolvePort(false))
    server.listen(port, "127.0.0.1", () =>
      server.close(() => resolvePort(true))
    )
  })
}

function stackFromEnvironment(): Stack {
  return demoStack(stackUrl("postgres", "postgres"), loginSecrets())
}

/**
 * Виконує `run` і знімає стенд на будь-якому виході: помилка генерації ключа
 * чи старту сервера теж не лишає контейнер. Помилка `down` не затуляє помилку
 * `run`.
 */
export async function withStand<T>(
  stand: { down: () => Promise<void> },
  run: () => Promise<T>
): Promise<T> {
  let result: T
  try {
    result = await run()
  } catch (error) {
    await stand.down().catch(() => undefined)
    throw error
  }
  await stand.down()
  return result
}

/** `pnpm demo`: prepares (or reuses) the demo database, builds and serves the template. */
export async function demoUp(): Promise<number> {
  const stack = stackFromEnvironment()
  if (!(await portFree(DEMO_PORT)))
    throw new Error(
      `refused: port ${DEMO_PORT} is busy; stop what listens there and rerun`
    )
  // Секрет на запуск: сесії попереднього запуску просто перестають діяти
  const secret = randomBytes(32).toString("base64url")
  let passwords: Record<string, string> = {}
  await underLock(async () => {
    const step = demoStep("up", await readState(stack.maintenanceUrl))
    if (step === "recreate") {
      console.log(
        `demo: the previous setup was interrupted or is out of date; recreating ${DEMO_DATABASE}`
      )
      await dropDemo(stack.maintenanceUrl)
    }
    if (step === "reuse") {
      console.log(`demo: reusing the database ${DEMO_DATABASE}`)
      passwords = await setPasswords(stack.dsns, DEMO_ORIGIN, secret)
    } else {
      console.log(`demo: creating the database ${DEMO_DATABASE}`)
      passwords = await createDemo(stack, DEMO_ORIGIN, secret)
    }
  })
  console.log("demo: building the template (production)")
  await buildTemplate()
  // Залишок: контейнер попереднього запуску міг пережити SIGKILL
  await removeSignalsContainers(DEMO_SIGNALS_LABEL)
  console.log("demo: starting Centrifugo")
  const signals = await startSignals({
    name: DEMO_SIGNALS_NAME,
    labels: ["--label", DEMO_SIGNALS_LABEL],
    origin: DEMO_ORIGIN,
    hostPort: DEMO_PORT,
    databaseUrl: signalsDsn(
      stackUrl("postgres", "postgres"),
      DEMO_DATABASE,
      loginSecrets()
    ),
  })
  return withStand(signals, async () => {
    // Новий ключ і `kid` на кожен запуск (`docs/architecture/realtime.md`
    // «Токени»): жодного ключа в git
    const keys = await generateSigningKeys()
    const server = startServer(
      appServerEnv({
        dsns: stack.dsns,
        origin: DEMO_ORIGIN,
        port: DEMO_PORT,
        host: "127.0.0.1",
        secret,
        signals: { url: signals.wsUrl, keys: keys.json },
      }),
      { echo: true }
    )
    const stop = (): void => void stopServer(server)
    process.once("SIGINT", stop)
    process.once("SIGTERM", stop)
    try {
      await waitReady(`${DEMO_ORIGIN}/`, server)
    } catch (error) {
      // Сервер, що не відповів вчасно, не лишається висіти на порту
      await stopServer(server)
      throw error
    }
    console.log(
      [
        "",
        `Simetra demo: ${DEMO_ORIGIN}`,
        ...[...DEMO_USERS, DEMO_ADMIN].map(
          (u) => `  ${u.name}: ${u.email}  password: ${passwords[u.email]}`
        ),
        "Alice and Bob see only their own clients; Rita also holds ClientReader and reads all of them; Admin holds Administrator.",
        "Show the revocation: `pnpm demo:rights revoke rita ClientReader` (and `grant` to give it back).",
        "Ctrl-C stops the server; `pnpm demo:drop` removes the demo database.",
        "",
      ].join("\n")
    )
    return (await server.exited) ?? 0
  })
}

/** `pnpm demo:drop`: drops the demo database, and only it. */
export async function demoDrop(): Promise<void> {
  const stack = stackFromEnvironment()
  // Centrifugo тримає з'єднання з базою демо: знімається до видалення бази
  await removeSignalsContainers(DEMO_SIGNALS_LABEL)
  await underLock(async () => {
    const step = demoStep("drop", await readState(stack.maintenanceUrl))
    if (step === "nothing") {
      console.log(noDemoMessage(currentStack().index))
      return
    }
    await dropDemo(stack.maintenanceUrl)
    console.log(`demo: dropped the database ${DEMO_DATABASE}`)
  })
}

/**
 * `pnpm demo:rights <grant|revoke> <user> <role>`: grants or revokes a global
 * role of a demo user by a command of the admin's runtime (the seed's own
 * functions). `user` is a demo key (`rita`) or an email.
 */
export async function demoRights(args: readonly string[]): Promise<void> {
  const [verb, who, role] = args
  if ((verb !== "grant" && verb !== "revoke") || !who || !role)
    throw new Error("usage: pnpm demo:rights <grant|revoke> <user> <role>")
  const demoUser = DEMO_USERS.find((u) => u.key === who || u.email === who)
  if (demoUser === undefined)
    throw new Error(
      `unknown demo user "${who}" (${DEMO_USERS.map((u) => u.key).join(", ")})`
    )
  const stack = stackFromEnvironment()
  const state = demoState(
    (
      await withClient(stack.maintenanceUrl, (client) =>
        client.query<{ comment: string | null }>(
          "SELECT pg_catalog.shobj_description(oid, 'pg_database') AS comment FROM pg_catalog.pg_database WHERE datname = $1",
          [DEMO_DATABASE]
        )
      )
    ).rows[0]
  )
  if (state !== "ready")
    throw new Error(`the demo database is ${state}; run \`pnpm demo\` first`)
  const ids = await withClient(
    stack.dsns.SIMETRA_SUPERUSER_DATABASE_URL,
    async (client) =>
      new Map(
        (
          await client.query<{ id: string; email: string }>(
            'SELECT id, email FROM better_auth."user" WHERE email = ANY($1)',
            [[demoUser.email, DEMO_ADMIN.email]]
          )
        ).rows.map((r) => [r.email, r.id.toLowerCase()])
      )
  )
  const admin = ids.get(DEMO_ADMIN.email)!
  const user = ids.get(demoUser.email)!
  await withRuntime(stack.dsns, (runtime) =>
    (verb === "grant" ? grantRole : revokeRole)(runtime, admin, user, role)
  )
  console.log(
    `demo: ${verb === "grant" ? "granted" : "revoked"} ${role} ${verb === "grant" ? "to" : "from"} ${demoUser.name}; the open pages catch up through signals`
  )
}
