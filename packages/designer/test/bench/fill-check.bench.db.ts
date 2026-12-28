import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  TABULAR_LINES_MAX,
  type ObjectModule,
  type Operation,
} from "simetra/model"
import {
  fromPgPool,
  type CommandDatabase,
  type CommandRuntime,
} from "simetra/server"
import { attribute } from "../../../simetra/src/compiler/__tests__/helpers"
import {
  ENTRY,
  heldPostingTarget,
} from "../../src/__tests__/posting-runtime.support"
import { sessionOf } from "../../src/__tests__/support/db"
import {
  heldLogin,
  runtime,
  type Env,
} from "../../src/__tests__/tenant-creation.support"

/**
 * Ціна кроку перевірки (#1256) на найбільшій ТЧ: запис чернетки з усіма рядками
 * й окреме проведення, без `fillCheck` і з таким, що обходить кожен рядок.
 * Порожніх немає: міряється вдалий запис. Поза `test:db` і CI: це замір однієї
 * машини, порівнюють лише числа одного запуску або запусків поспіль на двох
 * версіях коду.
 */

const RUNS = 5

const CHECK: ObjectModule = {
  async fillCheck({ candidate }) {
    const rows = (await candidate.rows("lines")) as { price: unknown }[]
    return rows.flatMap(({ price }, i) =>
      Number(price) > 0
        ? []
        : [{ code: "price-missing", path: `lines.${i}.price` }]
    )
  },
}
const MODULES = { "no fillCheck": {}, fillCheck: { "Document.Entry": CHECK } }
type Name = keyof typeof MODULES

const median = (values: readonly number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!

/** База, що лічить звернення: ціна кроку — ще й зайві походи. */
function counted(inner: CommandDatabase) {
  const seen = { queries: 0 }
  const database: CommandDatabase = {
    async connect() {
      const client = await inner.connect()
      return {
        query(text, params) {
          seen.queries++
          return client.query(text, params)
        },
        release: (destroy) => client.release(destroy),
      }
    },
  }
  return { database, seen }
}

describe("fill check", () => {
  const required = true
  const target = heldPostingTarget({
    "documents/Entry/Entry.meta.json": {
      tabularSections: [
        {
          id: randomUUID(),
          name: "lines",
          physicalName: "entry_lines",
          attributes: [
            attribute("goods", { type: "String", length: 20, required }),
            attribute("price", {
              ...{ type: "Numeric", precision: 10, scale: 2, required },
            }),
            attribute("remark", { type: "Text" }),
          ],
        },
      ],
    },
  })
  let url = ""
  const login = heldLogin(() => url, "fill_bench")
  let env: Env

  beforeAll(async () => {
    const held = await target.open()
    url = held.url
    env = { ...held, ...(await login.open()) }
  }, 300_000)
  afterAll(async () => {
    await login.close()
    await target.close()
  }, 60_000)

  it(
    `measures ${TABULAR_LINES_MAX} rows`,
    async () => {
      const session = sessionOf(env.users.w!)
      const { rows: regions } = await env.owner.query<{ id: string }>(
        "INSERT INTO public.region (id, org_id) VALUES (gen_random_uuid(), $1) RETURNING id",
        [env.users.org]
      )
      const { database, seen } = counted(fromPgPool(env.direct))
      const lines = Array.from({ length: TABULAR_LINES_MAX }, (_, i) => ({
        ref: randomUUID(),
        goods: `goods ${i}`,
        price: "10.00",
        remark: null,
      }))
      const times: Record<string, { ms: number[]; queries: number }> = {}
      const measured = async (
        name: string,
        commands: CommandRuntime,
        op: Operation
      ) => {
        seen.queries = 0
        const started = performance.now()
        const { operations } = await commands.run(session, op)
        const entry = (times[name] ??= { ms: [], queries: seen.queries })
        entry.ms.push(performance.now() - started)
        return operations[0]!.writtenVersion!
      }
      const commands = {} as Record<Name, CommandRuntime>
      for (const name of Object.keys(MODULES) as Name[])
        commands[name] = await runtime(env, database, {
          objectModules: MODULES[name],
        })
      // Серії почергово: дрейф машини ділиться між ними порівну.
      for (let n = 0; n < RUNS; n++)
        for (const name of Object.keys(MODULES) as Name[]) {
          const id = randomUUID()
          const on = commands[name]
          const of = { object: ENTRY, id }
          const fresh = lines.map((line) => ({ ...line, ref: randomUUID() }))
          let expectedVersion = await measured(`create, ${name}`, on, {
            ...{ action: "create", ...of, tabularSections: { lines: fresh } },
            values: {
              org: env.users.org,
              place: regions[0]!.id,
              date: new Date().toISOString(),
            },
          } as Operation)
          expectedVersion = await measured(`update, ${name}`, on, {
            ...{ action: "update", ...of, expectedVersion },
            tabularSections: { lines: fresh },
          } as Operation)
          await measured(`post, ${name}`, on, {
            ...{ action: "post", ...of, expectedVersion },
          } as Operation)
        }
      expect(Object.keys(times)).toHaveLength(6)
      process.stderr.write(
        `\nfill check bench (${TABULAR_LINES_MAX} rows, ${RUNS} runs)\n` +
          Object.entries(times)
            .map(
              ([name, { ms, queries }]) =>
                `${name.padEnd(22)} median ${median(ms).toFixed(0)} ms, min ${Math.min(...ms).toFixed(0)}, queries ${queries}\n`
            )
            .join("")
      )
    },
    10 * 60_000
  )
})
