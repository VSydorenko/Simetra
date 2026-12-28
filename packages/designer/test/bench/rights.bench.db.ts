import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { MARK_TARGETS_MAX, type Operation } from "simetra/model"
import type { CommandDatabase } from "simetra/server"
import {
  catalog,
  grant,
  objects,
  role,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  ROLE_FILE,
  asStackSuperuser,
  claimsFor,
  queryAs,
  uuid,
  type Layer,
} from "../../../simetra/test/support"
import { sessionOf } from "../../src/__tests__/support/db"
import {
  PARTY,
  heldMarkEnv,
  markOp,
  withRuntime,
  type MarkEnv,
} from "../../src/__tests__/mark-propagation.support"

/**
 * Ціна прав у командах і читанні (`docs/architecture/rights.md` «Функції
 * прав»): таблиці прав ростуть з об'єктами, ролями й діями, тож той самий
 * замір іде на малій моделі й на моделі з 40 довідниками та 10 ролями понад
 * неї. Поза `test:db` і CI: порівнюють лише числа запусків поспіль на одній
 * машині.
 */

const WARMUP = 15
const RUNS = 60
const BATCH = 50
const CATALOGS = 40
const ROLES = 10

const quantile = (values: readonly number[], q: number) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length * q)]!
const shown = (name: string, times: readonly number[]) =>
  `  ${name.padEnd(34)} median ${quantile(times, 0.5).toFixed(1)} ms, p25 ${quantile(times, 0.25).toFixed(1)}, p75 ${quantile(times, 0.75).toFixed(1)}\n`

async function timed(work: () => Promise<unknown>): Promise<number> {
  const started = performance.now()
  await work()
  return performance.now() - started
}

async function series(
  work: () => Promise<unknown>,
  runs = RUNS,
  warmup = WARMUP
): Promise<number[]> {
  for (let n = 0; n < warmup; n++) await work()
  const times: number[] = []
  for (let n = 0; n < runs; n++) times.push(await timed(work))
  return times
}

/** Новий рядок `party` організації актора: ключ і версія. */
async function party(env: MarkEnv): Promise<{ id: string; version: number }> {
  const id = randomUUID()
  const { rows } = await env.owner.query<{ version: number }>(
    "INSERT INTO public.party (id, org_id, is_folder) VALUES ($1, $2, false) RETURNING version::int AS version",
    [id, env.all.org]
  )
  return { id, version: rows[0]!.version }
}

/** Довідники й ролі скоупу понад модель; кожна роль — на всі ці довідники. */
function bulk(): Layer {
  const names = Array.from({ length: CATALOGS }, (_, i) => `Extra${i + 10}`)
  const layer: Layer = {}
  names.forEach((name, i) => {
    layer[`catalogs/${name}/${name}.meta.json`] = catalog(
      uuid(20_000 + i),
      name,
      name.toLowerCase(),
      { numbering: { autonumber: false } }
    )
  })
  const all = objects(...names.map((n): [string, string] => ["Catalog", n]))
  for (let r = 0; r < ROLES; r++) {
    const name = `Bulk${r}`
    layer[ROLE_FILE(name)] = role(
      uuid(30_000 + r),
      name,
      { scopeKind: "org" },
      {
        grants: [
          grant(all, ["read", "create", "update", "markDeletion"], "any"),
        ],
      }
    )
  }
  return layer
}

/** Час від першого оператора над `party` до кінця `COMMIT`: замок ієрархії. */
function lockTimer(inner: CommandDatabase) {
  const held: number[] = []
  const database: CommandDatabase = {
    async connect() {
      const client = await inner.connect()
      let since: number | undefined
      return {
        async query(text, params) {
          if (since === undefined && text.includes("party_"))
            since = performance.now()
          const result = await client.query(text, params)
          if (since !== undefined && /^\s*COMMIT/i.test(text)) {
            held.push(performance.now() - since)
            since = undefined
          }
          return result
        },
        release: (destroy) => client.release(destroy),
      }
    },
  }
  return { held, database }
}

const MODELS: [string, Layer[]][] = [
  ["small", []],
  [`+${CATALOGS} catalogs x ${ROLES} roles`, [bulk()]],
]

describe.each(MODELS)("rights: %s", (label, layers) => {
  const target = heldMarkEnv(...layers)
  let env: MarkEnv
  beforeAll(async () => {
    env = await target.open()
  }, 30 * 60_000)
  afterAll(() => target.close(), 30 * 60_000)

  it(
    "measures a command, a batch, a list, a connection and a mark",
    async () => {
      const lines: string[] = []
      const session = sessionOf(env.all.user)
      const claims = claimsFor("user", env.all.user)
      const {
        rows: [size],
      } = await env.owner.query<{ n: string }>(
        "SELECT count(*) AS n FROM simetra.rights_projection()"
      )
      lines.push(`  projection rows ${size!.n}\n`)

      const parties: { id: string; version: number }[] = []
      while (parties.length < BATCH) parties.push(await party(env))

      let n = 0
      await withRuntime(env, async (runtime) => {
        /** Одна команда: нова назва кожного з рядків. */
        const rename = async (rows: typeof parties) => {
          const done = await runtime.run(
            session,
            rows.map(({ id, version }): Operation => ({
              action: "update",
              object: PARTY,
              id,
              expectedVersion: version,
              values: { description: `n${++n}` },
            }))
          )
          rows.forEach((row, i) => {
            row.version = done.operations[i]!.writtenVersion!
          })
        }
        lines.push(
          shown("one update", await series(() => rename(parties.slice(0, 1)))),
          shown(
            `batch of ${BATCH} updates`,
            await series(() => rename(parties), 15, 3)
          )
        )
      })

      const list = "SELECT id FROM public.party"
      const read = async (client: pg.Client) => {
        const result = await queryAs(client, "user", claims, list)
        if (!("rows" in result) || result.rows.length !== BATCH)
          throw new Error(`the list: ${JSON.stringify(result)}`)
      }
      const reader = async <T>(fn: (client: pg.Client) => Promise<T>) => {
        const client = new pg.Client({ connectionString: env.url })
        await client.connect()
        try {
          await client.query("BEGIN")
          return await fn(client)
        } finally {
          await client.end()
        }
      }
      const first: number[] = []
      for (let i = 0; i < 15; i++)
        first.push(await reader((client) => timed(() => read(client))))
      lines.push(shown("list, first on a connection", first))
      await reader(async (client) => {
        // Подання контекстів пам'яті читає лише суперкористувач стека.
        const memory = () =>
          asStackSuperuser(client, async () => {
            const { rows } = await client.query<{ b: string }>(
              "SELECT sum(total_bytes) AS b FROM pg_backend_memory_contexts"
            )
            return Number(rows[0]!.b)
          })
        const before = await memory()
        lines.push(shown("list", await series(() => read(client))))
        lines.push(
          `  connection memory                  +${(((await memory()) - before) / 2 ** 20).toFixed(1)} MB\n`
        )
      })

      for (const count of [50, 100, 500].filter((c) => c <= MARK_TARGETS_MAX)) {
        const root = await party(env)
        await env.owner.query(
          "INSERT INTO public.deal (id, org_id, owner_type, owner_id) SELECT gen_random_uuid(), $1, 'party', $2 FROM generate_series(1, $3)",
          [env.all.org, root.id, count]
        )
        let timer: ReturnType<typeof lockTimer> | undefined
        await withRuntime(
          env,
          async (runtime) => {
            for (let i = 0; i < 6; i++) {
              const done = await runtime.run(
                session,
                markOp(PARTY, root.id, root.version, i % 2 === 0)
              )
              root.version = done.operations[0]!.writtenVersion!
            }
          },
          { wrap: (inner) => (timer = lockTimer(inner)).database }
        )
        expect(timer!.held.length).toBeGreaterThanOrEqual(6)
        lines.push(
          shown(`mark of ${count} rows, lock held`, timer!.held.slice(-5))
        )
      }
      process.stderr.write(`\nrights bench, ${label}\n${lines.join("")}`)
    },
    30 * 60_000
  )
})
