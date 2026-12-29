import { randomUUID } from "node:crypto"
import { connect, createServer, type AddressInfo, type Socket } from "node:net"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { ObjectModule, Operation } from "simetra/model"
import {
  createCommandRuntime,
  fromPgPool,
  type CommandDatabase,
  type CommandRuntime,
} from "simetra/server"
import {
  GAUGE,
  MODULE_KEY,
  heldEnv,
  type Env,
} from "../../src/__tests__/command-runtime.support"

/**
 * Ціна фази запису (спека серверного життєвого циклу §5.2 «Вимір»): медіана
 * `run` з одним `update` довідника, за версією й за полями, без хука й з
 * порожнім `beforeWrite`. Різниця цих двох рядів — ціна окремого кроку замка
 * (ADR-0204): хук нічого не робить. Крок додає похід до бази, а на локальному
 * стеку похід майже безкоштовний, тож той самий замір іде ще й через проксі, що
 * затримує кожну посилку до бази. Поза `test:db` і CI: це замір однієї машини,
 * порівнюють лише числа одного запуску або запусків поспіль на двох версіях коду.
 */

const WARMUP = 60
const RUNS = 400
/** Найменша затримка, яку таймер Node тримає рівно. */
const DELAY_MS = 1

/** Хук без роботи: фаза лише бере замок наперед. */
const EMPTY_HOOK: ObjectModule = { beforeWrite: ({ draft }) => draft }
const HOOKS = {
  "no hook": {},
  "empty hook": { [MODULE_KEY]: EMPTY_HOOK },
}
type Hook = keyof typeof HOOKS

const quantile = (values: readonly number[], q: number) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length * q)]!

/** База, що міряє кожен запит: видно, скільки коштує похід, а скільки ядро. */
function timedDatabase(inner: CommandDatabase) {
  const times = new Map<string, number[]>()
  const database: CommandDatabase = {
    async connect() {
      const client = await inner.connect()
      return {
        async query(text, params) {
          const started = performance.now()
          const result = await client.query(text, params)
          const spent = performance.now() - started
          times.set(text, [...(times.get(text) ?? []), spent])
          return result
        },
        release: (destroy) => client.release(destroy),
      }
    },
  }
  return { database, times }
}

/** Проксі до бази: кожна посилка від клієнта чекає `DELAY_MS`, порядок той самий. */
async function delayedProxy(host: string, port: number) {
  const sockets = new Set<Socket>()
  const server = createServer((client) => {
    const base = connect(port, host)
    for (const socket of [client, base]) {
      socket.setNoDelay(true)
      sockets.add(socket)
      socket.on("error", () => socket.destroy())
      socket.on("close", () => {
        sockets.delete(socket)
        client.destroy()
        base.destroy()
      })
    }
    client.on("data", (chunk) => {
      setTimeout(() => base.write(chunk), DELAY_MS)
    })
    base.on("data", (chunk) => client.write(chunk))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

describe("write phase", () => {
  const target = heldEnv()
  let env: Env

  beforeAll(async () => {
    env = await target.open()
  }, 30 * 60_000)
  afterAll(() => target.close(), 30 * 60_000)

  it(
    "measures an update of a catalog without a hook and with an empty one",
    async () => {
      const url = new URL(env.direct.options.connectionString!)
      const proxy = await delayedProxy(url.hostname, Number(url.port || 5432))
      const near = new pg.Pool({ connectionString: url.toString(), max: 1 })
      url.hostname = "127.0.0.1"
      url.port = String(proxy.port)
      const far = new pg.Pool({ connectionString: url.toString(), max: 1 })
      try {
        const open = (database: CommandDatabase, hook: Hook) =>
          createCommandRuntime({
            database,
            catalog: env.catalog,
            objectModules: HOOKS[hook],
          })
        const pair = async (hook: Hook) => ({
          near: await open(fromPgPool(near), hook),
          far: await open(fromPgPool(far), hook),
        })
        const runtimes = {
          "no hook": await pair("no hook"),
          "empty hook": await pair("empty hook"),
        }
        const rows = new Map<
          string,
          { id: string; version: number; n: number }
        >()
        const update = async (
          name: string,
          runtime: CommandRuntime,
          form: "version" | "fields"
        ) => {
          let row = rows.get(name)
          if (row === undefined) {
            const id = randomUUID()
            const made = await runtime.run(env.me.session, {
              action: "create",
              object: GAUGE,
              id,
              values: { description: "Gauge", org: env.me.org, reading: 0 },
            } as Operation)
            row = { id, version: made.operations[0]!.writtenVersion!, n: 0 }
            rows.set(name, row)
          }
          const operation = {
            action: "update",
            object: GAUGE,
            id: row.id,
            expectedVersion: row.version,
            values: { reading: row.n + 1 },
            ...(form === "fields"
              ? { expectedValues: { reading: row.n } }
              : {}),
          } as Operation
          const started = performance.now()
          const done = await runtime.run(env.me.session, operation)
          const elapsed = performance.now() - started
          row.version = done.operations[0]!.writtenVersion!
          row.n++
          return elapsed
        }
        const hooks = ["no hook", "empty hook"] as const
        const series = (["near", "far"] as const).flatMap((where) =>
          (["version", "fields"] as const).flatMap((form) =>
            hooks.map((hook) => ({
              name: `${where} ${form}, ${hook}`,
              where,
              form,
              hook,
              times: [] as number[],
            }))
          )
        )
        // Серії почергово: дрейф машини ділиться між ними порівну.
        for (let n = 0; n < WARMUP + RUNS; n++)
          for (const s of series) {
            const elapsed = await update(
              s.name,
              runtimes[s.hook][s.where],
              s.form
            )
            if (n >= WARMUP) s.times.push(elapsed)
          }
        // Оператори поіменно — на тому самому рядку, що й серія поруч за версією.
        const breakdown: string[] = []
        for (const hook of hooks) {
          const { database, times } = timedDatabase(fromPgPool(near))
          const timed = await open(database, hook)
          const row = `near version, ${hook}`
          for (let n = 0; n < WARMUP; n++) await update(row, timed, "version")
          times.clear()
          for (let n = 0; n < RUNS / 4; n++) await update(row, timed, "version")
          expect(times.size).toBeGreaterThan(0)
          breakdown.push(
            `${hook}: statements ${times.size}, median of each\n` +
              [...times]
                .map(
                  ([text, spent]) =>
                    `  ${quantile(spent, 0.5).toFixed(2)} ms  ${text.slice(0, 80)}\n`
                )
                .join("")
          )
        }
        process.stderr.write(
          `\nwrite phase bench (update, ${RUNS} runs after ${WARMUP})\n` +
            series
              .map(
                ({ name, times }) =>
                  `${name.padEnd(24)} median ${quantile(times, 0.5).toFixed(2)} ms, p25 ${quantile(times, 0.25).toFixed(2)}, p75 ${quantile(times, 0.75).toFixed(2)}\n`
              )
              .join("") +
            breakdown.join("")
        )
      } finally {
        await Promise.all([near.end(), far.end()])
        await proxy.close()
      }
    },
    10 * 60_000
  )
})
