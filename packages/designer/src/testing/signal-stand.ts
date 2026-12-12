// Стенд сигналів (спека тестового входу §2–§3): власний контейнер Centrifugo
// на базу прогону. Конфіг — рівно вихід генератора `centrifugoConfig`, тож
// стенд перевіряє токени так само, як production (`aud`, `iss`, origin, JWKS).
// Ключі нові на кожен стенд, і JWKS віддає сам стенд на 127.0.0.1: host
// споживача підписує ними через `SIMETRA_SIGNALS_KEYS`. Споживач outbox
// видаляє доставлені рядки, тож базу перевірено до будь-якого кроку стенда.
import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer, type Server } from "node:http"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pg from "pg"
import {
  SIGNALS_JWKS_PATH,
  createCentrifugoTokens,
  type SigningKey,
} from "simetra/server/signals"
import { SIGNAL_CONSUMER_ENV, centrifugoConfig } from "../tools/signals-config"
import { CENTRIFUGO_IMAGE } from "./centrifugo-image"
import { assertDevelopmentDatabase, assertLocalHost } from "./development"
import { compileProject, type RunDatabase } from "./run-database"

const HEALTH_TIMEOUT_MS = 30_000
const DOCKER_MS = 120_000

/** A running signal stand made by {@link startSignalStand}. */
export interface SignalStand {
  /** HTTP origin of Centrifugo, `http://127.0.0.1:<port>`. */
  readonly url: string
  /** Client WebSocket address (`/connection/websocket`): the host's `SIMETRA_SIGNALS_URL`. */
  readonly wsUrl: string
  /**
   * Signing keys whose JWKS the stand serves: pass them to the host as
   * `SIMETRA_SIGNALS_KEYS` (`JSON.stringify(keys)`) or to
   * `createCentrifugoTokens` of `simetra/server/signals`.
   */
  readonly keys: readonly SigningKey[]
  /** Removes the container, its config and the JWKS server; safe to repeat. */
  stop(): Promise<void>
}

function docker(args: readonly string[], env?: Record<string, string>) {
  return new Promise<string>((resolve, reject) => {
    execFile(
      "docker",
      [...args],
      {
        encoding: "utf8",
        timeout: DOCKER_MS,
        killSignal: "SIGKILL",
        env: { ...process.env, ...env },
      },
      (error, stdout, stderr) =>
        error === null
          ? resolve(stdout)
          : reject(
              new Error(`docker ${args[0]}: ${stderr.trim() || error.message}`)
            )
    )
  })
}

/** Журнал: Centrifugo пише в stderr, тож лише stdout не годиться. */
function dockerLogs(name: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      "docker",
      ["logs", name],
      { encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024 },
      (_error, stdout, stderr) => resolve(`${stdout}${stderr}`)
    )
  })
}

// Журнал іде в текст помилки (а отже, у вивід CI): пароль DSN — геть
function redact(text: string, dsn: string): string {
  let password: string
  try {
    password = new pg.Client({ connectionString: dsn }).password ?? ""
  } catch {
    return text
  }
  if (password === "") return text
  return [password, encodeURIComponent(password)].reduce(
    (out, p) => out.split(p).join("***"),
    text
  )
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })
}

/**
 * Новий ключ Ed25519 і новий `kid`: Centrifugo не візьме ключ із кешу JWKS
 * іншого стенда. `addedAt` = зараз — перший ключ без відставок підписує одразу.
 */
async function newSigningKey(): Promise<SigningKey> {
  // Тип пари — явно: типи DOM у Node віддають `CryptoKey` замість пари
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as unknown as {
    privateKey: Parameters<typeof crypto.subtle.exportKey>[1]
  }
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
  return {
    kid: `stand-${randomBytes(6).toString("hex")}`,
    privateJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, d: jwk.d },
    addedAt: new Date(),
  }
}

async function serveJwks(
  jwks: unknown
): Promise<{ server: Server; port: number }> {
  const body = JSON.stringify(jwks)
  const server = createHttpServer((request, response) => {
    if (request.method !== "GET" || request.url !== SIGNALS_JWKS_PATH) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { "content-type": "application/json" }).end(body)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  return { server, port: (server.address() as { port: number }).port }
}

/**
 * DSN споживача outbox у контейнері — з полів з'єднання, на якому перевірено
 * ознаку, а не сирий рядок: pgx контейнера читає `?dbname=` поверх шляху й
 * власні `PG*` змінні, а `pg` — ні, тож сирий рядок міг би назвати іншу базу,
 * ніж перевірена. Інші параметри запиту не переносяться. Форма та сама, що в
 * `runDatabaseDsn`: хост параметром, бо адреса IPv6 чи шлях сокета не
 * пишуться в authority URL без екранування
 */
export function containerDsn(
  client: Pick<pg.Client, "host" | "port" | "database" | "user" | "password">
): string {
  const out = new URL("postgresql://localhost")
  out.pathname = `/${encodeURIComponent(client.database ?? "")}`
  out.searchParams.set("host", client.host)
  out.searchParams.set("port", String(client.port))
  if (client.user) out.searchParams.set("user", client.user)
  if (client.password) out.searchParams.set("password", client.password)
  return out.toString()
}

const closeServer = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => resolve())
  })

/** Стан контейнера; `undefined`, коли docker його не знає. */
const containerStatus = (name: string) =>
  docker(["inspect", "-f", "{{.State.Status}}", name]).then(
    (out) => out.trim(),
    () => undefined
  )

/**
 * Starts a Centrifugo container (the image pinned at build time) whose outbox
 * consumer reads the run database `db` as the signals login. Its config is
 * the generator output for the project in `project` (the audience is
 * `centrifugo:<project name>`) with `origin` as the token issuer and the
 * allowed origin: tokens are checked as in production. New Ed25519 signing
 * keys are made for each stand; the stand serves their JWKS on 127.0.0.1.
 * The container runs with `--network host`, HTTP on 127.0.0.1 and a free
 * port, and carries `labels` (for example the labels a stack cleaner looks
 * for). The signals connection string must reach the database over TCP: a
 * unix socket of the host is not visible in the container. Before anything
 * is started the run database is checked as a development database on a
 * connection of the signals login: the consumer deletes delivered outbox
 * rows, so in another database it would steal signals. Needs Docker. Throws
 * {@link TestingError} `testing.not-local`, `testing.not-development`
 * (nothing started) or `testing.apply-failed` (the metadata does not
 * compile).
 */
export async function startSignalStand(o: {
  db: Pick<RunDatabase, "urls">
  project: string
  origin: string
  labels?: Readonly<Record<string, string>>
}): Promise<SignalStand> {
  const dsn = o.db.urls.signals
  // Першим кроком (спека тестового входу §3): хост до з'єднання, далі ознака на з'єднанні; DSN
  // споживача будується з полів саме цього з'єднання (`containerDsn`)
  assertLocalHost(dsn)
  const client = new pg.Client({ connectionString: dsn })
  await client.connect()
  let consumerDsn: string
  try {
    await assertDevelopmentDatabase(client)
    // Після `connect`: пароль з `.pgpass` `pg` підставляє лише під час входу
    consumerDsn = containerDsn(client)
  } finally {
    await client.end()
  }
  const model = await compileProject(o.project)

  const keys = [await newSigningKey()]
  // JWKS — тим самим портом токенів, яким підписує host: ті самі правила
  // активних ключів
  const tokens = await createCentrifugoTokens({
    keys,
    audience: `centrifugo:${model.project.name}`,
    issuer: o.origin,
  })
  const name = `simetra-signal-stand-${randomBytes(6).toString("hex")}`
  // Ресурси стенда — у порядку створення; прибирання бере лише створені, тож
  // збій будь-якого кроку старту нічого не лишає
  let jwks: { server: Server; port: number } | undefined
  let dir: string | undefined
  let started = false
  let stopped = false
  const release = async () => {
    try {
      if (started) await docker(["rm", "-f", "-v", name])
      // Лише після успішного `rm`: збій лишає повтор можливим
      started = false
    } finally {
      // Каталог і сервер JWKS — і тоді, коли `rm` впав (Docker недоступний):
      // живий сервер тримав би процес, а помилку старту прибирання ковтає
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
      dir = undefined
      if (jwks !== undefined) await closeServer(jwks.server)
      jwks = undefined
    }
  }
  try {
    jwks = await serveJwks(tokens.jwks())
    const port = await freePort()
    const url = `http://127.0.0.1:${port}`
    dir = mkdtempSync(join(tmpdir(), "simetra-signal-stand-"))
    const config = centrifugoConfig({
      projectName: model.project.name,
      origin: o.origin,
      issuer: o.origin,
      jwksUrl: `http://127.0.0.1:${jwks.port}${SIGNALS_JWKS_PATH}`,
    })
    // Контейнер працює не від root: каталог і файл мають бути читабельні
    chmodSync(dir, 0o755)
    writeFileSync(join(dir, "config.json"), JSON.stringify(config), {
      mode: 0o644,
    })
    // Пароль DSN — лише в середовищі клієнта docker: argv несе імена змінних
    const env = {
      CENTRIFUGO_HTTP_SERVER_ADDRESS: "127.0.0.1",
      CENTRIFUGO_HTTP_SERVER_PORT: String(port),
      [SIGNAL_CONSUMER_ENV.dsn]: consumerDsn,
      [SIGNAL_CONSUMER_ENV.notificationDsn]: consumerDsn,
    }
    // До запуску: `docker run`, що впав після створення контейнера, теж
    // прибирається
    started = true
    await docker(
      [
        "run",
        "-d",
        "--name",
        name,
        "--network",
        "host",
        ...Object.entries(o.labels ?? {}).flatMap(([key, value]) => [
          "--label",
          `${key}=${value}`,
        ]),
        ...Object.keys(env).flatMap((variable) => ["-e", variable]),
        "-v",
        `${dir}:/stand:ro`,
        CENTRIFUGO_IMAGE,
        "centrifugo",
        "-c",
        "/stand/config.json",
      ],
      env
    )
    const unhealthy = async (why: string) =>
      new Error(
        `Centrifugo ${name} ${why}:\n${redact(await dockerLogs(name), dsn)}`
      )
    const until = Date.now() + HEALTH_TIMEOUT_MS
    for (;;) {
      const ok = await fetch(`${url}/health`)
        .then((r) => r.ok)
        .catch(() => false)
      if (ok) break
      // Контейнер, що вийшов (недосяжна база, хибний конфіг), здоровим не
      // стане: помилка одразу, а не після тайм-ауту
      const status = await containerStatus(name)
      if (status !== "running" && status !== "created")
        throw await unhealthy(`exited (${status ?? "gone"})`)
      if (Date.now() > until) throw await unhealthy("did not become healthy")
      await new Promise((r) => setTimeout(r, 100))
    }
    return {
      url,
      wsUrl: `ws://127.0.0.1:${port}/connection/websocket`,
      keys,
      async stop() {
        if (stopped) return
        await release()
        stopped = true
      },
    }
  } catch (error) {
    await release().catch(() => undefined)
    throw error
  }
}
