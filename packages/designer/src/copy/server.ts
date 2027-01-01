// Тимчасовий сервер копії цілі (спека промоції §8.4): контейнер без мережі,
// що живе, доки живий прогін. Прибирання чужих залишків тут свідомо немає:
// контейнер іде з `--rm` і гине сам, а «зайвий» контейнер на машині може
// бути живою копією іншого прогону.
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import {
  connect,
  createServer,
  type AddressInfo,
  type NetConnectOpts,
  type Socket,
} from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import pg from "pg"
import {
  diagnostic,
  type Diagnostic,
  type DiagnosticParams,
  type RuleCode,
} from "simetra/compiler"
import { docker } from "../io/docker"
import { COPY_SERVER_IMAGE } from "./image"
import { DIAL, LISTEN, joinRelay } from "./relay"

/** Живий демон відповідає за частки секунди, навіть на завантаженій машині. */
const DAEMON_MS = 30_000
/** `initdb` і перший старт; довше — сервер уже не підніметься. */
const START_MS = 120_000
/** Здоровий демон прибирає контейнер за частки секунди. */
const CLOSE_MS = 10_000

/**
 * `pg` бере з оточення все, чого не каже адреса, а `PG*` розробника стосуються
 * цілі: `PGSSLMODE=require` чи роль у `PGOPTIONS` не пустили б на копію. TLS
 * тут немає від чого боронити: шлях — 127.0.0.1 і ввід процесу. Пробіл в
 * `options` — порожній перелік: порожній рядок `pg` вважає відсутнім.
 */
const OWN_SETTINGS =
  "sslmode=disable&sslnegotiation=postgres&replication=false&options=%20"

const PASSAGE_FAILED = "the passage in the copy container did not open"

/**
 * Головний процес контейнера. Кінець вводу — кінець прогону або зниклий
 * designer: процес виходить, а ядро знімає решту. М'якої зупинки сервера
 * немає: дані копії нікому не потрібні, а `initdb` сигналу не слухав би.
 * `wait -n` — щоб і сервер, який упав, закінчив контейнер.
 *
 * Пароль приходить першим рядком вводу й лежить у пам'яті: прапорець `-e`
 * показав би його в `docker inspect`. `scram-sha-256` — для всіх входів: образ
 * інакше пускає з 127.0.0.1 без пароля.
 */
const MAIN = `
umask 077
IFS= read -r password
printf %s "$password" >/dev/shm/password
unset password
exec 3<&0
POSTGRES_PASSWORD_FILE=/dev/shm/password POSTGRES_INITDB_ARGS=--auth=scram-sha-256 \\
  docker-entrypoint.sh postgres -c listen_addresses=127.0.0.1 "$@" </dev/null 3<&- &
cat <&3 >/dev/null &
wait -n
`

/** A refusal to make the copy; the target stays as it was. */
export class CopyServerRefused extends Error {
  override name = "CopyServerRefused"
  readonly diagnostic: Diagnostic
  constructor(code: RuleCode, params?: DiagnosticParams) {
    const refusal = diagnostic(code, "", "", params)
    super(refusal.message)
    this.diagnostic = refusal
  }
}

/** Settings of the target that size its lock table. */
export type LockLimits = Readonly<
  Record<
    | "max_locks_per_transaction"
    | "max_connections"
    | "max_prepared_transactions",
    number
  >
>

/** The end of one command of {@link CopyServer.exec}. */
export interface CopyCommandResult {
  readonly code: number | null
  readonly stdout: string
  /** May hold row values and connection details: never goes into a message. */
  readonly stderr: string
}

/** A running temporary server made by {@link startCopyServer}. */
export interface CopyServer {
  /**
   * Connection string of the superuser to its own database: a port of this
   * process on 127.0.0.1. No target has a role or a database of that name.
   */
  readonly adminUrl: string
  /**
   * Runs `command` in the container. A secret goes only into `input`, never
   * into `command`: arguments are visible to every process of the machine.
   * An aborted call closes the whole server and throws the abort reason: a
   * command in a container outlives its docker client.
   */
  exec(
    command: readonly string[],
    o?: { input?: string; signal?: AbortSignal }
  ): Promise<CopyCommandResult>
  /**
   * Opens a connection from this process to `target` and returns the port on
   * 127.0.0.1 inside the container that leads to it. One passage carries one
   * connection: each client command opens its own. A connection that carries
   * nothing for `idleMs` is closed, and `stalled` then answers `true`.
   */
  openPassage(
    target: NetConnectOpts,
    o?: { idleMs?: number }
  ): Promise<{ readonly port: number; stalled(): boolean; close(): void }>
  /** Removes the container with its data; safe to repeat. */
  close(): Promise<void>
}

/**
 * Starts the temporary Postgres server of a rehearsal copy. It has no network
 * and lives until {@link CopyServer.close} or the end of this process,
 * whatever ends it. Throws {@link CopyServerRefused}. `signal` stops only the
 * start, the pull of the image included: it removes the container and throws
 * the abort reason.
 */
export async function startCopyServer(o: {
  lockLimits: LockLimits
  labels?: Readonly<Record<string, string>>
  signal?: AbortSignal
}): Promise<CopyServer> {
  const { signal } = o
  signal?.throwIfAborted()
  const host = ["--host", await localEndpoint(signal)]
  await ensureImage(host, signal)

  const name = `simetra-copy-${randomBytes(6).toString("hex")}`
  const password = randomBytes(24).toString("base64url")
  // Ціль може мати власну роль `postgres` без прав суперкористувача; випадкової
  // назви вона не має. База з цією ж назвою лишає `postgres` цілі вільною
  const admin = `copy_admin_${randomBytes(6).toString("hex")}`
  const labels = { "simetra-copy": "true", ...o.labels }
  const container = spawn(
    "docker",
    [
      ...host,
      "run",
      "--interactive",
      "--rm",
      "--name",
      name,
      ...Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]),
      "--network=none",
      // Журнал сервера містить значення рядків, а docker писав би його на диск
      "--log-driver=none",
      // Типових 64 МБ замало паралельному запиту звірки; пам'ять береться
      // лише в міру потреби
      "--shm-size=1g",
      `--env=POSTGRES_USER=${admin}`,
      "--entrypoint=bash",
      COPY_SERVER_IMAGE,
      "-c",
      MAIN,
      "main",
      ...Object.entries(o.lockLimits).flatMap(([k, v]) => ["-c", `${k}=${v}`]),
    ],
    {
      stdio: ["pipe", "ignore", "ignore"],
      // Своя група процесів: Ctrl-C іде всій групі термінала, а клієнт, убитий
      // між створенням і пуском контейнера, лишив би його назавжди — `--rm`
      // діє лише на запущений. Кінець вводу клієнт побачить і сам
      detached: true,
      windowsHide: true,
    }
  )
  let ended: { code: number | null } | undefined
  const gone = new Promise<void>((resolve) => {
    const end = (code: number | null) => {
      ended ??= { code }
      resolve()
    }
    container.once("exit", end)
    container.once("error", () => end(null))
  })
  container.stdin.on("error", () => undefined)
  container.stdin.write(`${password}\n`)

  const run = (command: readonly string[]) =>
    spawn("docker", [...host, "exec", "--interactive", name, ...command])
  const sockets = new Set<Socket>()
  const track = (socket: Socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
  }
  const door = createServer(
    { allowHalfOpen: true, noDelay: true },
    (socket) => {
      track(socket)
      joinRelay(socket, run(DIAL))
    }
  )
  let closed = false
  const close = async () => {
    closed = true
    door.close()
    for (const socket of sockets) socket.destroy()
    container.stdin.end()
    // Завислий демон не мусить тримати ні прогону, ні відмови старту
    const timer = setTimeout(() => container.kill("SIGKILL"), CLOSE_MS)
    await gone
    clearTimeout(timer)
  }

  try {
    door.listen(0, "127.0.0.1")
    await once(door, "listening")
    const { port } = door.address() as AddressInfo
    const adminUrl = `postgresql://${admin}:${password}@127.0.0.1:${port}/${admin}?${OWN_SETTINGS}`

    const until = Date.now() + START_MS
    for (;;) {
      const up = await answers(adminUrl)
      signal?.throwIfAborted()
      if (up) break
      if (ended !== undefined)
        throw new CopyServerRefused("apply.copy-server-failed", {
          exitCode: ended.code ?? "unknown",
        })
      if (Date.now() > until)
        throw new CopyServerRefused("apply.copy-server-failed", {
          seconds: START_MS / 1000,
        })
      await delay(200)
    }

    return {
      adminUrl,
      async exec(command, { input = "", signal } = {}) {
        if (closed) throw new Error("the copy server is closed")
        const child = run(command)
        const stop = () => child.kill("SIGKILL")
        signal?.addEventListener("abort", stop)
        if (signal?.aborted) stop()
        const stdout: Buffer[] = []
        const stderr: Buffer[] = []
        child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk))
        child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk))
        child.stdin.on("error", () => undefined)
        child.stdin.end(input)
        const [code] = (await once(child, "close").finally(() =>
          signal?.removeEventListener("abort", stop)
        )) as [number | null]
        if (signal?.aborted) {
          await close()
          throw signal.reason
        }
        return {
          code,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
        }
      },
      async openPassage(target, { idleMs = 0 } = {}) {
        if (closed) throw new Error(PASSAGE_FAILED)
        // Ціль набирає designer: так діють DNS, VPN і тунелі цієї машини, а
        // недосяжна ціль видна тут, а не збоєм команди в контейнері
        const socket = connect({
          ...target,
          allowHalfOpen: true,
          noDelay: true,
        })
        track(socket)
        // До з'єднання: мовчати може й воно
        let stalled = false
        socket.setTimeout(idleMs, () => {
          stalled = true
          socket.destroy()
        })
        await new Promise<void>((resolve, reject) => {
          socket.once("connect", resolve)
          socket.once("error", reject)
          // `close()` сервера обриває з'єднання без помилки
          socket.once("close", () => reject(new Error(PASSAGE_FAILED)))
        })
        const relay = run(LISTEN)
        const port = new Promise<number>((resolve, reject) => {
          // Збій самого `docker exec` приходить тим самим потоком, а рядок порту
          // docker може віддати частинами
          let line = ""
          relay.stderr.on("data", (chunk: Buffer) => {
            line += chunk.toString()
            if (!line.includes("\n")) return
            if (/^\d+\n/.test(line)) resolve(Number.parseInt(line, 10))
            else reject(new Error(PASSAGE_FAILED))
          })
          relay.once("close", () => reject(new Error(PASSAGE_FAILED)))
        })
        joinRelay(socket, relay)
        return {
          port: await port,
          stalled: () => stalled,
          close: () => void socket.destroy(),
        }
      },
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

/**
 * Кінцева точка docker, якою піде кожен наступний виклик: її закріплено, бо
 * інший термінал міг би перемкнути контекст між перевіркою й пуском. Копія
 * несе дані людей, тож дозволено лише сокет цієї машини.
 */
async function localEndpoint(signal?: AbortSignal): Promise<string> {
  const endpoint = await docker(
    ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
    { timeoutMs: DAEMON_MS, signal }
  ).then(
    (out) => out.trim(),
    () => {
      signal?.throwIfAborted()
      throw new CopyServerRefused("apply.copy-docker-unavailable")
    }
  )
  // `npipe` назвав би й іншу машину Windows: своя — лише крапка
  if (!/^(?:unix:\/\/|npipe:\/\/\/\/\.\/)/.test(endpoint))
    throw new CopyServerRefused("apply.copy-docker-remote", {
      // Без адреси: у ній буває ім'я користувача
      scheme: endpoint.split(":", 1)[0]!,
    })
  return endpoint
}

/** Демон відповідає, і образ є на машині. */
async function ensureImage(
  host: readonly string[],
  signal?: AbortSignal
): Promise<void> {
  await docker([...host, "version"], {
    timeoutMs: DAEMON_MS,
    signal,
  }).catch(() => {
    signal?.throwIfAborted()
    throw new CopyServerRefused("apply.copy-docker-unavailable")
  })
  await docker([...host, "image", "inspect", COPY_SERVER_IMAGE], { signal })
    .catch(() =>
      docker([...host, "pull", COPY_SERVER_IMAGE], { timeoutMs: 0, signal })
    )
    .catch(() => {
      signal?.throwIfAborted()
      throw new CopyServerRefused("apply.copy-image-unavailable", {
        image: COPY_SERVER_IMAGE,
      })
    })
}

/** Чи приймає сервер вхід через увесь шлях, яким піде репетиція. */
async function answers(url: string): Promise<boolean> {
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: 5_000,
  })
  client.on("error", () => undefined)
  try {
    await client.connect()
    await client.query("SELECT 1")
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => undefined)
  }
}
