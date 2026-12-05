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
import { checkTag, compileProject, type RunDatabase } from "./run-database"

/** Label every stand container carries; its value is the run database name. */
export const SIGNAL_STAND_LABEL = "simetra-signal-stand"
// Мітка прогону, за якою прибиральник стека монорепо шукає контейнери
const RUN_LABEL = "simetra-run"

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

const closeServer = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => resolve())
  })

/**
 * Starts a Centrifugo container (the image pinned at build time) whose outbox
 * consumer reads the run database `db` as the signals login. Its config is
 * the generator output for the project in `project` (the audience is
 * `centrifugo:<project name>`) with `origin` as the token issuer and the
 * allowed origin: tokens are checked as in production. New Ed25519 signing
 * keys are made for each stand; the stand serves their JWKS on 127.0.0.1.
 * The container runs with `--network host`, HTTP on 127.0.0.1 and a free
 * port; `tag` adds the run label the stack cleaner looks for. Before anything
 * is started the run database is checked as a development database on a
 * connection of the signals login: the consumer deletes delivered outbox
 * rows, so in another database it would steal signals. Needs Docker. Throws
 * {@link TestingError} `testing.not-local`, `testing.not-development`,
 * `testing.invalid-tag` (nothing started) or `testing.apply-failed` (the
 * metadata does not compile).
 */
export async function startSignalStand(o: {
  db: Pick<RunDatabase, "name" | "urls">
  project: string
  origin: string
  tag?: string
}): Promise<SignalStand> {
  const dsn = o.db.urls.signals
  // І1 — першим кроком: хост до з'єднання, далі ознака на з'єднанні тим самим
  // DSN, яким читатиме споживач (пул на одну базу за одним DSN)
  assertLocalHost(dsn)
  const client = new pg.Client({ connectionString: dsn })
  await client.connect()
  try {
    await assertDevelopmentDatabase(client)
  } finally {
    await client.end()
  }
  if (o.tag !== undefined) checkTag(o.tag)
  const model = await compileProject(o.project)

  const keys = [await newSigningKey()]
  const audience = `centrifugo:${model.project.name}`
  // JWKS — тим самим портом токенів, яким підписує host: ті самі правила
  // активних ключів
  const tokens = await createCentrifugoTokens({
    keys,
    audience,
    issuer: o.origin,
  })
  const jwks = await serveJwks(tokens.jwks())
  const port = await freePort()
  const url = `http://127.0.0.1:${port}`
  const name = `simetra-signal-stand-${randomBytes(6).toString("hex")}`
  const dir = mkdtempSync(join(tmpdir(), "simetra-signal-stand-"))

  let stopped = false
  const stand: SignalStand = {
    url,
    wsUrl: `ws://127.0.0.1:${port}/connection/websocket`,
    keys,
    async stop() {
      if (stopped) return
      // Лише після успішного `rm`: збій лишає повтор можливим
      await docker(["rm", "-f", "-v", name])
      stopped = true
      rmSync(dir, { recursive: true, force: true })
      await closeServer(jwks.server)
    },
  }
  try {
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
      [SIGNAL_CONSUMER_ENV.dsn]: dsn,
      [SIGNAL_CONSUMER_ENV.notificationDsn]: dsn,
    }
    await docker(
      [
        "run",
        "-d",
        "--name",
        name,
        "--network",
        "host",
        "--label",
        `${SIGNAL_STAND_LABEL}=${o.db.name}`,
        ...(o.tag === undefined ? [] : ["--label", `${RUN_LABEL}=${o.tag}`]),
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
    const until = Date.now() + HEALTH_TIMEOUT_MS
    for (;;) {
      const ok = await fetch(`${url}/health`)
        .then((r) => r.ok)
        .catch(() => false)
      if (ok) break
      if (Date.now() > until)
        throw new Error(
          `Centrifugo ${name} did not become healthy:\n${redact(await dockerLogs(name), dsn)}`
        )
      await new Promise((r) => setTimeout(r, 100))
    }
  } catch (error) {
    await stand.stop().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
    await closeServer(jwks.server)
    throw error
  }
  return stand
}
