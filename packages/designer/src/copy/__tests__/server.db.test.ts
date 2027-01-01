import { execFile, spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import pg from "pg"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest"
import { runTag } from "../../../../simetra/test/support"
import { runContainerLabels } from "../../../../simetra/test/db/external"
import { startCopyServer, type CopyServer } from "../server"

// DB-рівень: життя контейнера, вхід і прохід вирішують справжні docker і
// Postgres, а не виклики, які їм передано

const LIMITS = {
  max_locks_per_transaction: 71,
  max_connections: 23,
  max_prepared_transactions: 5,
}
/** Сервер зникає за частки секунди; межа — запас на завантажену машину. */
const GONE_MS = 10_000

const docker = async (...args: string[]) => {
  const { stdout, stderr } = await promisify(execFile)("docker", args)
  return stdout + stderr
}

// Кожен старт має власну мітку: оракул і прибирання бачать лише свій
// контейнер, а мітки прогону показують його сторожеві стека
const ATTEMPT = "simetra-copy-test"
const attempts: string[] = []
function labelled() {
  const attempt = randomUUID()
  attempts.push(attempt)
  const labels = Object.fromEntries(
    runContainerLabels(runTag())
      .filter((arg) => arg !== "--label")
      .map((arg) => arg.split("=", 2) as [string, string])
  )
  return { attempt, labels: { ...labels, [ATTEMPT]: attempt } }
}

const containersOf = async (attempt: string) =>
  (
    await docker(
      "ps",
      "-aq",
      "--no-trunc",
      "--filter",
      `label=${ATTEMPT}=${attempt}`
    )
  )
    .split("\n")
    .filter((id) => id !== "")

/** Єдиний контейнер спроби і його том; без них перевірка зникнення порожня. */
async function runningCopy(attempt: string) {
  const ids = await containersOf(attempt)
  expect(ids).toHaveLength(1)
  const volume = await docker(
    "inspect",
    "--format",
    "{{range .Mounts}}{{.Name}}{{end}}",
    ids[0]!
  )
  expect(volume.trim()).toMatch(/^[0-9a-f]{64}$/)
  return { id: ids[0]!, volume: volume.trim() }
}

async function expectGone(attempt: string, volume: string) {
  const until = Date.now() + GONE_MS
  while ((await containersOf(attempt)).length > 0 && Date.now() < until)
    await delay(100)
  expect(await containersOf(attempt)).toEqual([])
  expect(await docker("volume", "ls", "-q", "--filter", `name=${volume}`)).toBe(
    ""
  )
}

async function connected<T>(url: string, fn: (c: pg.Client) => Promise<T>) {
  const client = new pg.Client({ connectionString: url })
  client.on("error", () => undefined)
  try {
    await client.connect()
    return await fn(client)
  } finally {
    await client.end()
  }
}

const withUrl = (url: string, change: (url: URL) => void) => {
  const changed = new URL(url)
  change(changed)
  return changed.toString()
}

const refusalOf = (start: Promise<CopyServer>) =>
  start.then(
    async (server) => {
      await server.close()
      throw new Error("the server started")
    },
    (error: unknown) => {
      if (!(error instanceof Error) || !("diagnostic" in error)) throw error
      return error.diagnostic
    }
  )

// Червоний тест чи мутація не лишає контейнера: лише свої, за точним id
afterAll(async () => {
  for (const attempt of attempts)
    for (const id of await containersOf(attempt))
      await docker("rm", "-f", "-v", id)
})

describe("a running copy server", () => {
  let server: CopyServer
  let attempt: string

  beforeAll(async () => {
    const own = labelled()
    attempt = own.attempt
    server = await startCopyServer({ lockLimits: LIMITS, labels: own.labels })
  }, 150_000)
  afterAll(() => server?.close())
  afterEach(() => vi.unstubAllEnvs())

  it("has no network, the lock limits of the target and room for parallel queries", async () => {
    const { id } = await runningCopy(attempt)
    expect(
      (
        await docker("inspect", "--format", "{{.HostConfig.NetworkMode}}", id)
      ).trim()
    ).toBe("none")
    const { rows } = await connected(server.adminUrl, (c) =>
      c.query(
        `SELECT name, setting::int AS value FROM pg_settings
         WHERE name = ANY ($1) ORDER BY name`,
        [Object.keys(LIMITS)]
      )
    )
    expect(rows).toEqual([
      { name: "max_connections", value: 23 },
      { name: "max_locks_per_transaction", value: 71 },
      { name: "max_prepared_transactions", value: 5 },
    ])
    const shm = await server.exec(["df", "-B1", "--output=size", "/dev/shm"])
    expect(Number(shm.stdout.split("\n")[1])).toBe(1024 ** 3)
  })

  it("refuses a login without the password on every way in", async () => {
    await expect(
      connected(server.adminUrl, (c) => c.query("SELECT 1"))
    ).resolves.toBeDefined()
    await expect(
      connected(
        withUrl(server.adminUrl, (u) => (u.password = "wrong")),
        (c) => c.query("SELECT 1")
      )
    ).rejects.toMatchObject({ code: "28P01" })
    for (const host of ["127.0.0.1", "/var/run/postgresql"]) {
      const inside = await server.exec([
        ...["psql", "-w", "-U", "postgres", "-h", host, "-c", "SELECT 1"],
      ])
      expect(inside.code, host).toBe(2)
      expect(inside.stderr, host).toContain("no password supplied")
    }
  })

  // Змінні цілі в оточенні розробника; кожна сама не пускала б на копію
  it.each([
    ["PGSSLMODE", "require"],
    ["PGSSLNEGOTIATION", "direct"],
    ["PGOPTIONS", "-c role=role_of_the_target"],
    ["PGREPLICATION", "database"],
  ])("lets in with %s=%s in the environment", async (variable, value) => {
    vi.stubEnv(variable, value)
    const { rows } = await connected(server.adminUrl, (c) =>
      c.query("SELECT $1::int AS one", [1])
    )
    expect(rows).toEqual([{ one: 1 }])
  })

  it("shows the password nowhere and keeps no server log", async () => {
    const { id } = await runningCopy(attempt)
    const marker = `row-${randomUUID()}`
    await expect(
      connected(server.adminUrl, (c) => c.query(`SELECT '${marker}'::int`))
    ).rejects.toMatchObject({ code: "22P02" })

    const { password } = new URL(server.adminUrl)
    expect(password.length).toBeGreaterThan(20)
    const inspect = await docker("inspect", id)
    expect(inspect).toContain(id)
    expect(inspect).not.toContain(password)
    const { stdout: ps } = await promisify(execFile)(
      "ps",
      ["axww", "-o", "args"],
      { maxBuffer: 64 * 1024 * 1024 }
    )
    expect(ps).toContain(attempt)
    expect(ps).not.toContain(password)
    const logs = await docker("logs", id).catch((error: unknown) =>
      String((error as { stderr: string }).stderr)
    )
    expect(logs).not.toContain(marker)
  })

  it("passes a command its secret, its exit code and both outputs", async () => {
    expect(
      await server.exec(["bash", "-c", "cat; echo bad >&2; exit 7"], {
        input: "secret",
      })
    ).toEqual({ code: 7, stdout: "secret", stderr: "bad\n" })
  })

  // Ціль — сам сервер копії через його порт: шлях до справжньої цілі той
  // самий, а стенд тест не чіпає
  it("carries a dump of a target outside the container through both passages", async () => {
    await connected(server.adminUrl, async (c) => {
      await c.query("CREATE DATABASE restored")
      await c.query(
        `CREATE TABLE big AS
         SELECT g AS id, repeat(md5(g::text), 8) AS body
         FROM generate_series(1, 80000) g`
      )
    })
    const { password, port } = new URL(server.adminUrl)
    const passage = await server.openPassage({
      host: "127.0.0.1",
      port: Number(port),
    })
    const service = (name: string, at: number, db: string) =>
      `[${name}]\nhost=localhost\nhostaddr=127.0.0.1\nport=${at}\nuser=postgres\npassword=${password}\ndbname=${db}\n`
    const result = await server.exec(
      [
        "bash",
        "-o",
        "pipefail",
        "-c",
        `umask 077; cat >/dev/shm/service; export PGSERVICEFILE=/dev/shm/service
         pg_dump -d service=target -Fc -Z0 | pg_restore -d service=copy --exit-on-error`,
      ],
      {
        input:
          service("target", passage.port, "postgres") +
          service("copy", 5432, "restored"),
      }
    )
    passage.close()
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" })
    const sum = (url: string) =>
      connected(url, async (c) => {
        const { rows } = await c.query(
          "SELECT count(*)::int AS n, md5(string_agg(body, '' ORDER BY id)) AS sum FROM big"
        )
        return rows[0] as { n: number; sum: string }
      })
    const source = await sum(server.adminUrl)
    expect(source.n).toBe(80000)
    expect(
      await sum(withUrl(server.adminUrl, (u) => (u.pathname = "/restored")))
    ).toEqual(source)
  })

  // Ціль закінчує свою половину одразу, а клієнт відповідає після цього:
  // закриття всього з'єднання загубило б відповідь
  it("still carries the answer when the target has ended its half", async () => {
    const body = randomBytes(3 * 1024 * 1024).toString("hex")
    const answers: Buffer[] = []
    const target = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("data", (chunk: Buffer) => answers.push(chunk))
      socket.end(body)
    }).listen(0, "127.0.0.1")
    await once(target, "listening")
    try {
      const { port } = await server.openPassage({
        host: "127.0.0.1",
        port: (target.address() as AddressInfo).port,
      })
      const client = await server.exec([
        "perl",
        "-MIO::Socket::INET",
        "-e",
        `my $s = IO::Socket::INET->new("127.0.0.1:${port}") or exit 1;
         local $/; my $all = <$s>; print $s $all; close $s;`,
      ])
      expect(client).toEqual({ code: 0, stdout: "", stderr: "" })
    } finally {
      // Чекає кінця з'єднання: відповідь могла ще не дійти
      await new Promise((resolve) => target.close(resolve))
    }
    expect(Buffer.concat(answers).toString() === body).toBe(true)
  })

  it("reports an unreachable target before any command runs", async () => {
    const closed = createServer().listen(0, "127.0.0.1")
    await once(closed, "listening")
    const { port } = closed.address() as AddressInfo
    closed.close()
    await once(closed, "close")
    await expect(
      server.openPassage({ host: "127.0.0.1", port })
    ).rejects.toMatchObject({ code: "ECONNREFUSED" })
  })
})

/** Процес зі своєю групою, як у команди термінала. */
function spawnHolder(labels: Record<string, string>, env = process.env) {
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href
  return spawn(
    process.execPath,
    [
      "--import",
      tsx,
      join(import.meta.dirname, "copy-holder.ts"),
      JSON.stringify({ lockLimits: LIMITS, labels }),
    ],
    { stdio: ["ignore", "pipe", "inherit"], detached: true, env }
  )
}

/**
 * Тека з командою `docker`, яка виконує `script`, а решту віддає справжній.
 * Третій аргумент — назва команди: перші два називають кінцеву точку.
 */
async function stubbedPath(script: string) {
  const dir = await mkdtemp(join(tmpdir(), "simetra-copy-docker-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    join(dir, "docker"),
    `#!/bin/sh\nPATH='${process.env.PATH}'\n${script}\nexec docker "$@"\n`,
    { mode: 0o755 }
  )
  return `${dir}:${process.env.PATH}`
}

describe("the life of a copy server", () => {
  afterEach(() => vi.unstubAllEnvs())

  // `docker run` — це створення й пуск; підміна розтягує проміжок між ними
  it("ends when a signal hits the whole process group before the container starts", async () => {
    const { attempt, labels } = labelled()
    const PATH = await stubbedPath(`if [ "$3" = run ]; then
  endpoint=$2; shift 3
  id=$(docker --host "$endpoint" create "$@") || exit 1
  sleep 3
  exec docker --host "$endpoint" start --attach --interactive "$id"
fi`)
    const holder = spawnHolder(labels, { ...process.env, PATH })
    const exited = once(holder, "exit")
    try {
      while ((await containersOf(attempt)).length === 0) await delay(50)
      const { id, volume } = await runningCopy(attempt)
      process.kill(-holder.pid!, "SIGKILL")
      await exited
      expect(
        (await docker("inspect", "--format", "{{.State.Status}}", id)).trim()
      ).toBe("created")
      await expectGone(attempt, volume)
    } finally {
      holder.kill("SIGKILL")
    }
  })

  it("does not wait for a docker that hangs", async () => {
    vi.stubEnv(
      "PATH",
      await stubbedPath('if [ "$3" = run ]; then exec sleep 40; fi')
    )
    const { labels } = labelled()
    const signal = AbortSignal.timeout(1_000)
    const since = performance.now()
    const error = await startCopyServer({
      lockLimits: LIMITS,
      labels,
      signal,
    }).catch((thrown: unknown) => thrown)
    expect(signal.aborted).toBe(true)
    expect(error).toBe(signal.reason)
    expect(performance.now() - since).toBeLessThan(25_000)
  })

  it("stops the pull of the image with an aborted start", async () => {
    vi.stubEnv(
      "PATH",
      await stubbedPath(`case "$3" in
  image) exit 1 ;;
  pull) exec sleep 40 ;;
esac`)
    )
    const { labels } = labelled()
    const signal = AbortSignal.timeout(1_500)
    const since = performance.now()
    const error = await startCopyServer({
      lockLimits: LIMITS,
      labels,
      signal,
    }).catch((thrown: unknown) => thrown)
    expect(signal.aborted).toBe(true)
    expect(error).toBe(signal.reason)
    expect(performance.now() - since).toBeLessThan(15_000)
  })

  it("ends with the run: the container, its data and the open connections", async () => {
    const { attempt, labels } = labelled()
    const server = await startCopyServer({ lockLimits: LIMITS, labels })
    const client = new pg.Client({ connectionString: server.adminUrl })
    const dropped = once(client, "error")
    await client.connect()
    const { volume } = await runningCopy(attempt)
    const closed = server.close()
    await expectGone(attempt, volume)
    await closed
    await dropped
    await server.close()
    const target = createServer().listen(0, "127.0.0.1")
    await once(target, "listening")
    const { port } = target.address() as AddressInfo
    await expect(
      server.openPassage({ host: "127.0.0.1", port })
    ).rejects.toThrow("did not open")
    target.close()
  })

  it("ends with the run while a passage is still connecting", async () => {
    const { labels } = labelled()
    const server = await startCopyServer({ lockLimits: LIMITS, labels })
    // Пошук адреси, що не відповідає: з'єднання саме не скінчиться
    const opening = server
      .openPassage({ host: "target.invalid", port: 5432, lookup: () => {} })
      .then(
        () => "opened",
        (error: Error) => error.message
      )
    await server.close()
    expect(await Promise.race([opening, delay(2_000, "pending")])).toContain(
      "did not open"
    )
  })

  it("ends with an aborted command", async () => {
    const { attempt, labels } = labelled()
    const server = await startCopyServer({ lockLimits: LIMITS, labels })
    const { volume } = await runningCopy(attempt)
    const abort = new AbortController()
    const command = server.exec(["sleep", "30"], { signal: abort.signal })
    const ended = command.then(
      (result) => result,
      (error: unknown) => error
    )
    await delay(500)
    const reason = new Error("the call was cancelled")
    abort.abort(reason)
    // Раніше, ніж команда скінчилася б сама
    expect(await Promise.race([ended, delay(10_000, "running")])).toBe(reason)
    await expectGone(attempt, volume)
  })

  it("ends with an aborted start", async () => {
    const { attempt, labels } = labelled()
    const abort = new AbortController()
    const ended = startCopyServer({
      lockLimits: LIMITS,
      labels,
      signal: abort.signal,
    }).catch((error: unknown) => error)
    while ((await containersOf(attempt)).length === 0) await delay(50)
    const { volume } = await runningCopy(attempt)
    const reason = new Error("the call was cancelled")
    abort.abort(reason)
    expect(await ended).toBe(reason)
    await expectGone(attempt, volume)
  })

  it("ends with a killed process of the tool", async () => {
    const { attempt, labels } = labelled()
    const holder = spawnHolder(labels)
    try {
      const [line] = (await once(holder.stdout, "data")) as [Buffer]
      expect(line.toString()).toBe("ready\n")
      const { volume } = await runningCopy(attempt)
      holder.kill("SIGKILL")
      await once(holder, "exit")
      await expectGone(attempt, volume)
    } finally {
      holder.kill("SIGKILL")
    }
  })
})

describe("a copy server that cannot start", () => {
  afterEach(() => vi.unstubAllEnvs())

  it.each([
    ["DOCKER_HOST", "tcp://127.0.0.1:1", "apply.copy-docker-remote"],
    ["DOCKER_HOST", "ssh://dev@127.0.0.1", "apply.copy-docker-remote"],
    [
      "DOCKER_HOST",
      "unix:///nonexistent/docker.sock",
      "apply.copy-docker-unavailable",
    ],
    ["PATH", "/nonexistent", "apply.copy-docker-unavailable"],
  ])("%s=%s is %s", async (variable, value, code) => {
    vi.stubEnv(variable, value)
    const { labels } = labelled()
    expect(
      await refusalOf(startCopyServer({ lockLimits: LIMITS, labels }))
    ).toMatchObject({ code })
  })

  it("names an image that cannot be pulled", async () => {
    vi.resetModules()
    vi.doMock("../image", () => ({
      COPY_SERVER_IMAGE: `127.0.0.1:1/none:1@sha256:${"0".repeat(64)}`,
    }))
    try {
      const other = await import("../server")
      const { labels } = labelled()
      expect(
        await refusalOf(other.startCopyServer({ lockLimits: LIMITS, labels }))
      ).toMatchObject({ code: "apply.copy-image-unavailable" })
    } finally {
      vi.doUnmock("../image")
      vi.resetModules()
    }
  })

  // Сервер не вміщається в пам'ять — той самий шлях, що брак місця на диску:
  // контейнер закінчується сам, до першого входу
  it("names a server that ended during its start and leaves nothing", async () => {
    const { attempt, labels } = labelled()
    expect(
      await refusalOf(
        startCopyServer({
          lockLimits: { ...LIMITS, max_locks_per_transaction: 2147483647 },
          labels,
        })
      )
    ).toMatchObject({
      code: "apply.copy-server-failed",
      params: { exitCode: 1 },
    })
    expect(await containersOf(attempt)).toEqual([])
  })
})
