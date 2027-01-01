import { once } from "node:events"
import { createServer, type AddressInfo, type Socket } from "node:net"
import { afterEach, expect, it } from "vitest"
import { failure } from "../snapshot"
import { targetAddress, tlsService } from "../target-address"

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
async function transactionPooler(pidOf: (statement: number) => number) {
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
  }).listen(0, "127.0.0.1")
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
  expect(await refusalOf(targetAddress(pooler.url, "/files"))).toMatchObject({
    code: "apply.copy-pooler",
  })
  // Питання йдуть поза транзакцією: у ній пулер відповів би одним процесом
  expect(pooler.seen.some((sql) => /BEGIN/i.test(sql))).toBe(false)
  pooler.server.close()
})

it("accepts one server process and gives libpq what the address says", async () => {
  const direct = await transactionPooler(() => 100)
  const { port } = new URL(direct.url)
  expect(
    await targetAddress(
      `${direct.url}?options=-c%20role%3Downer&application_name=x&channel_binding=prefer`,
      "/files"
    )
  ).toEqual({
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
      targetAddress("postgresql://app:pw@127.0.0.1:1/shop?sslcrl=/x", "/files")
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
