import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type AddressInfo, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { afterEach, expect, it } from "vitest"
import { createApplyDatabase } from "../../schema-engine"
import { copyTarget, failure, service } from "../snapshot"
import { tlsService } from "../target-address"
import { openTarget } from "../target-session"

const OPEN = { idleMs: 1000, directory: "/files" }
const sockets: Socket[] = []
afterEach(() => sockets.splice(0).forEach((s) => s.destroy()))

const message = (type: string, body: Buffer) => {
  const head = Buffer.alloc(5)
  head.write(type)
  head.writeInt32BE(body.length + 4, 1)
  return Buffer.concat([head, body])
}
const READY = message("Z", Buffer.from("I"))

/** Пулер у режимі транзакцій: кожен оператор — інший процес сервера. */
async function transactionPooler(
  pidOf: (statement: number) => number,
  path?: string
) {
  const seen: string[] = []
  const server = createServer((socket) => {
    sockets.push(socket)
    let started = false
    socket.on("data", (chunk: Buffer) => {
      if (!started) {
        started = true
        socket.write(
          Buffer.concat([message("R", Buffer.from([0, 0, 0, 0])), READY])
        )
        return
      }
      if (chunk.toString("latin1", 0, 1) !== "Q") return
      seen.push(chunk.toString("utf8", 5, chunk.length - 1))
      const pid = Buffer.from(String(pidOf(seen.length)))
      const column = Buffer.alloc(18)
      column.writeInt32BE(23, 6)
      const size = Buffer.alloc(6)
      size.writeInt16BE(1)
      size.writeInt32BE(pid.length, 2)
      socket.write(
        Buffer.concat([
          message(
            "T",
            Buffer.concat([Buffer.from([0, 1]), Buffer.from("pid\0"), column])
          ),
          message("D", Buffer.concat([size, pid])),
          message("C", Buffer.from("SELECT 1\0")),
          READY,
        ])
      )
    })
  })
  if (path === undefined) server.listen(0, "127.0.0.1")
  else server.listen(path)
  await once(server, "listening")
  const { port } = server.address() as AddressInfo
  return { server, seen, url: `postgresql://app:pw@127.0.0.1:${port}/shop` }
}

const refusalOf = (call: Promise<unknown>) =>
  call.then(
    () => undefined,
    (error: unknown) => (error as { diagnostic?: unknown }).diagnostic
  )

it("refuses a pooler that runs statements of one connection in different processes", async () => {
  const pooler = await transactionPooler((n) => 100 + n)
  expect(await refusalOf(openTarget(pooler.url, OPEN))).toMatchObject({
    code: "apply.copy-pooler",
  })
  // Питання йдуть поза транзакцією: у ній пулер відповів би одним процесом
  expect(pooler.seen.some((sql) => /BEGIN/i.test(sql))).toBe(false)
  pooler.server.close()
})

it("accepts one server process and gives libpq what the address says", async () => {
  const direct = await transactionPooler(() => 100)
  const { port } = new URL(direct.url)
  const session = await openTarget(
    `${direct.url}?options=-c%20role%3Downer&application_name=x&channel_binding=prefer`,
    OPEN
  )
  session.destroy()
  expect(session.address).toEqual({
    net: { host: "127.0.0.1", port: Number(port) },
    service: {
      host: "127.0.0.1",
      hostaddr: "127.0.0.1",
      user: "app",
      password: "pw",
      dbname: "shop",
      options: "-c role=owner",
      gssencmode: "disable",
      channel_binding: "prefer",
      sslmode: "disable",
    },
    files: {},
  })
  direct.server.close()
})

it("names a parameter of the address it cannot pass on", async () => {
  expect(
    await refusalOf(
      openTarget("postgresql://app:pw@127.0.0.1:1/shop?sslcrl=/x", OPEN)
    )
  ).toMatchObject({
    code: "apply.copy-address-parameter",
    params: { parameter: "sslcrl" },
  })
})

it.each([
  [{ ca: "CA" }, "verify-full", { sslrootcert: "CA" }],
  [
    { ca: "CA", checkServerIdentity: () => undefined },
    "verify-ca",
    { sslrootcert: "CA" },
  ],
  [
    { rejectUnauthorized: false, cert: "CERT", key: "KEY" },
    "require",
    { sslcert: "CERT", sslkey: "KEY" },
  ],
])(
  "passes the check of %o as %s with the contents of its files",
  (tls, sslmode, files) => {
    const passed = tlsService(tls, "/files")
    expect(passed.files).toEqual(files)
    expect(passed.service).toEqual({
      sslmode,
      ...Object.fromEntries(
        Object.keys(files).map((name) => [name, `/files/${name}`])
      ),
    })
  }
)

it("verifies by the trust of this process when the address names no CA", () => {
  const { service, files } = tlsService(true, "/files")
  expect(service.sslmode).toBe("verify-full")
  expect(files.sslrootcert).toContain("-----BEGIN CERTIFICATE-----")
})

it("lets only the SQLSTATE and a name of the catalog out of the text of a tool", () => {
  const { diagnostic } = failure(
    "copy the rows",
    [
      'psql:<stdin>:12: ERROR:  23505: duplicate key value violates unique constraint "items_title_key"',
      "DETAIL:  Key (title)=(Hidden Person) already exists.",
      'CONTEXT:  COPY items, line 3: "7\tHidden Person"',
    ].join("\n"),
    new Set(["items", "items_title_key"])
  )
  expect(diagnostic.params).toEqual({
    step: "copy the rows",
    sqlstate: "23505",
    object: "items_title_key",
  })
  expect(JSON.stringify(diagnostic)).not.toContain("Hidden")
})

/** Усе, що видно в помилці: власні поля, зокрема приховані, і ланцюг `cause`. */
function texts(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === "string") return [value]
  if (typeof value !== "object" || value === null || seen.has(value)) return []
  seen.add(value)
  return Reflect.ownKeys(value).flatMap((key) => [
    String(key),
    ...texts((value as Record<PropertyKey, unknown>)[key], seen),
  ])
}

/** `ErrorResponse`, у якому сервер повторює роль і підказує адресу. */
const LOGIN_REFUSED = message(
  "E",
  Buffer.from(
    'SFATAL\0C28P01\0Mpassword authentication failed for user "secret_user"\0\0'
  )
)

async function answering(answer: (socket: Socket) => void) {
  const server = createServer((socket) => {
    sockets.push(socket)
    socket.on("error", () => undefined)
    socket.once("data", () => answer(socket))
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  const { port } = server.address() as AddressInfo
  return `postgresql://secret_user:SECRET-PW@127.0.0.1:${port}/secret_db`
}

it.each([
  [
    "a socket address with nobody behind it",
    () =>
      Promise.resolve(
        "postgresql://secret_user:SECRET-PW@/secret_db?host=/secret/path"
      ),
    "apply.copy-target-unreachable",
    { reason: "ENOENT" },
  ],
  [
    "a password with an unescaped slash",
    () =>
      Promise.resolve(
        "postgresql://secret_user:SECRET/PW@secret.example.test/secret_db"
      ),
    "apply.copy-address-invalid",
    undefined,
  ],
  [
    "a refused login",
    () => answering((socket) => socket.end(LOGIN_REFUSED)),
    "apply.copy-target-unreachable",
    { reason: "28P01" },
  ],
  [
    "a broken connection",
    () => answering((socket) => socket.destroy()),
    "apply.copy-target-unreachable",
    undefined,
  ],
  [
    "a target that never answers",
    () => answering(() => undefined),
    "apply.copy-target-unreachable",
    { seconds: 0.3 },
  ],
])(
  "refuses %s and shows nothing of the address",
  async (_, url, code, params) => {
    const error: unknown = await Promise.race([
      copyTarget({
        target: await url(),
        scope: { schemas: [] },
        idleMs: 300,
        ...{
          reader: createApplyDatabase({ readOnly: true }),
          writer: createApplyDatabase({ readOnly: false }),
        },
      }).catch((e: unknown) => e),
      delay(3_000, "still waiting"),
    ])
    expect(texts(error).filter((t) => /secret/i.test(t))).toEqual([])
    expect(error).toMatchObject({
      diagnostic: { code, ...(params === undefined ? {} : { params }) },
    })
  }
)

it("accepts an address of a socket", async () => {
  const directory = await mkdtemp(join(tmpdir(), "simetra-socket-"))
  const direct = await transactionPooler(
    () => 100,
    `${directory}/.s.PGSQL.5432`
  )
  const session = await openTarget(
    `postgresql://app:pw@/shop?host=${directory}`,
    OPEN
  )
  expect(session.address.net).toEqual({ path: `${directory}/.s.PGSQL.5432` })
  expect(session.address.service).toMatchObject({
    host: "localhost",
    password: "pw",
  })
  session.destroy()
  direct.server.close()
  await rm(directory, { recursive: true })
})

it("withholds the name of a parameter that does not look like one", async () => {
  expect(
    await refusalOf(
      openTarget("postgresql://app:pw@127.0.0.1:1/shop?SECRET%20PW=x", OPEN)
    )
  ).toSatisfy(
    (refusal: object) =>
      "code" in refusal &&
      refusal.code === "apply.copy-address-parameter" &&
      !JSON.stringify(refusal).includes("SECRET")
  )
})

it.each(["a\nhost=other", "a\rb", "a\0b"])(
  "writes no service file with the value %j",
  (dbname) => {
    expect(() => service("copy", { dbname })).toThrow(
      expect.objectContaining({
        diagnostic: expect.objectContaining({
          code: "apply.copy-address-invalid",
        }) as unknown,
      })
    )
  }
)
