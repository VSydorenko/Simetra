import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import {
  quoteIdent,
  type FillingContext,
  type ObjectModule,
  type ReadRows,
} from "simetra/model"
import {
  fromPgPool,
  type CommandRuntime,
  type CommandRuntimeOptions,
  type FillInput,
} from "simetra/server"
import {
  ROLE_FILE,
  grant,
  objects,
  refAttribute,
  role,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import {
  commandRefusal,
  seedMember,
  seedRuntimeActor,
  sessionOf,
} from "./support/db"
import {
  heldLogin,
  heldTarget,
  runtime,
  type Env,
} from "./tenant-creation.support"
import {
  ENTRY,
  ENTRY_WRITER_ID,
  REGION_READER_ID,
  postingRuntimeFiles,
} from "./posting-runtime.support"
import { withObjectModule } from "./helpers/object-module"

/**
 * `fill` справжнього рантайму над документом із ціною з періодичного регістра.
 * Рівень DB, бо право рядка, скоупу й джерела судить функція бази, читання хука
 * — політики таблиць, а те, що виклик нічого не лишив, видно лише в самій базі.
 */

const PRICES = { kind: "InformationRegister", name: "EntryPrices" } as const
const PRICE_READER_ID = uuid(99201)
const ENTRY_READER_ID = uuid(99202)

const fillLayer = (): Layer => ({
  "documents/Entry/Entry.meta.json": {
    // Лічильник номерів мусить лишитися на місці, тож номер — від бази.
    numbering: { autonumber: true },
    events: [{ event: "filling", whenChanged: ["date", "place"] }],
    basedOn: [ENTRY],
    attributes: [
      refAttribute(9961, "place", "place_id", {
        kind: "Catalog",
        name: "Region",
      }),
      {
        id: uuid(99203),
        name: "price",
        physicalName: "price",
        type: "Numeric",
        precision: 10,
        scale: 2,
      },
    ],
  },
  "information-registers/EntryPrices/EntryPrices.meta.json": {
    id: uuid(99204),
    kind: "InformationRegister",
    name: "EntryPrices",
    physicalName: "entry_prices",
    kindLabel: "entry_prices",
    scope: "org",
    periodicity: "Second",
    dimensions: [
      refAttribute(99205, "place", "place_id", {
        kind: "Catalog",
        name: "Region",
      }),
    ],
    resources: [
      {
        id: uuid(99206),
        name: "price",
        physicalName: "price",
        type: "Numeric",
        precision: 10,
        scale: 2,
      },
    ],
  },
  [ROLE_FILE("PriceReader")]: role(
    PRICE_READER_ID,
    "PriceReader",
    { scopeKind: "org" },
    { grants: [grant([PRICES], ["read"], "any")] }
  ),
  [ROLE_FILE("EntryReader")]: role(
    ENTRY_READER_ID,
    "EntryReader",
    { scopeKind: "org" },
    { grants: [grant(objects(["Document", "Entry"]), ["read"], "any")] }
  ),
})

const PLACE = uuid(99210)
const FOREIGN_PLACE = uuid(99211)
/** Збережений документ минулого місяця й такий самий чужого тенанта. */
const STORED = uuid(99212)
const FOREIGN = uuid(99213)

const target = heldTarget(
  async () =>
    withObjectModule(
      await postingRuntimeFiles(fillLayer()),
      "documents/Entry/Entry.meta.json"
    ),
  async (owner) => {
    const writer = [ENTRY_WRITER_ID, REGION_READER_ID]
    const w = await seedRuntimeActor(owner, [...writer, PRICE_READER_ID])
    const other = await seedRuntimeActor(owner, [...writer, PRICE_READER_ID])
    const only = async (...roles: string[]) =>
      (await seedMember(owner, [w.org], roles)).user
    for (const [id, org] of [
      [PLACE, w.org],
      [FOREIGN_PLACE, other.org],
    ])
      await owner.query(
        "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
        [id, org]
      )
    // Ціна чужого тенанта новіша: зріз повз права віддав би її.
    for (const [org, place, period, price] of [
      [w.org, PLACE, "2026-03-01T00:00:00Z", 10],
      // Ціна серед дня: день документа бере її, ранковий момент — ще ні.
      [w.org, PLACE, "2026-03-05T15:00:00Z", 20],
      [w.org, PLACE, "2026-03-10T00:00:00Z", 30],
      [other.org, FOREIGN_PLACE, "2026-03-06T00:00:00Z", 1000],
    ])
      await owner.query(
        "INSERT INTO public.entry_prices (org_id, place_id, period, price) VALUES ($1, $2, $3, $4)",
        [org, place, period, price]
      )
    return {
      w: w.user,
      org: w.org,
      foreign: other.user,
      foreignOrg: other.org,
      blind: await only(...writer),
      reader: await only(ENTRY_READER_ID, REGION_READER_ID),
    }
  },
  ["rights.scope-kind-unread"]
)
let url = ""
const login = heldLogin(() => url, "fill")
let env: Env
let calls = 0

type Values = Record<string, unknown>
type Reading = Pick<FillingContext, "read" | "at">

/** Ціна місця на дату документа — одна формула для форми й запису. */
async function priceAt(ctx: Reading, { place, date }: Values) {
  const { rows } = (await ctx.read({
    register: PRICES,
    source: {
      virtualTable: "sliceLast",
      at: ctx.at(date as string | undefined),
    },
    where: { attribute: "place", op: "eq", value: place },
    limit: 1,
  })) as ReadRows
  return (rows[0] as Values | undefined)?.price ?? null
}

const pricing: ObjectModule<object> = {
  async filling({ ctx, draft }) {
    calls++
    return {
      values: { price: await priceAt(ctx, draft.values as Values) },
    } as never
  },
}

const start = (
  module: ObjectModule<object> = pricing,
  options: Partial<CommandRuntimeOptions> = {}
): Promise<CommandRuntime> =>
  runtime(env, fromPgPool(env.direct), {
    objectModules: { "Document.Entry": module },
    ...options,
  })

const as = (user: string) => sessionOf(env.users[user]!)

const change = (values: Values, id = STORED): FillInput => ({
  object: ENTRY,
  target: { id },
  cause: { type: "change", changed: [{ attribute: "date" }] },
  values,
})
const created = (values: Values, scope = env.users.org!): FillInput => ({
  object: ENTRY,
  target: { new: true, scope },
  cause: { type: "new" },
  values,
})

/** Вміст кожної таблиці застосунку й платформи: рядки, лічильники, сигнали. */
async function contents(owner: pg.Client): Promise<Record<string, string>> {
  const { rows } = await owner.query<{
    schema: string
    name: string
    sequence: boolean
  }>(
    `SELECT n.nspname AS schema, c.relname AS name, c.relkind = 'S' AS sequence
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'simetra') AND c.relkind IN ('r', 'S')
      ORDER BY 1, 2`
  )
  const out: Record<string, string> = {}
  for (const { schema, name, sequence } of rows) {
    const row = sequence ? "(t.last_value, t.is_called)" : "t"
    const { rows: found } = await owner.query<{ digest: string }>(
      `SELECT count(*) || ':' || COALESCE(md5(string_agg(${row}::text, ',' ORDER BY ${row}::text)), '') AS digest
         FROM ${quoteIdent(schema)}.${quoteIdent(name)} t`
    )
    out[`${schema}.${name}`] = found[0]!.digest
  }
  return out
}

beforeAll(async () => {
  const held = await target.open()
  url = held.url
  env = { ...held, ...(await login.open()) }
  const plain = await start({ filling: () => ({}) })
  for (const [id, user, org, place] of [
    [STORED, "w", "org", PLACE],
    [FOREIGN, "foreign", "foreignOrg", FOREIGN_PLACE],
  ] as const)
    await plain.run(as(user), {
      action: "create",
      object: ENTRY,
      id,
      values: {
        org: env.users[org],
        place,
        date: "2026-03-07T12:00:00Z",
        price: "1.00",
      },
    })
}, 300_000)

afterAll(async () => {
  await login.close()
  await target.close()
}, 60_000)

beforeEach(() => {
  calls = 0
})

describe("fill on Postgres", () => {
  it("leaves the database as it was: rows, counters, signals; a real command does not", async () => {
    const rt = await start()
    const before = await contents(env.owner)
    expect(Object.keys(before).length).toBeGreaterThan(20)
    expect(
      await rt.fill(as("w"), created({ place: PLACE, date: "2026-03-06" }))
    ).toMatchObject({ values: { price: "20.00" } })
    await rt.fill(as("w"), change({ date: "2026-03-02" }))
    expect(calls).toBe(2)
    expect(await contents(env.owner)).toEqual(before)
    // Опора: той самий вміст справжньою командою видно в тих самих таблицях.
    await rt.run(as("w"), {
      action: "create",
      object: ENTRY,
      id: randomUUID(),
      values: { org: env.users.org, place: PLACE, date: "2026-03-06" },
    })
    const after = await contents(env.owner)
    const moved = Object.keys(after).filter(
      (name) => after[name] !== before[name]
    )
    expect(moved).toContain("public.entry")
    expect(moved).toContain("simetra.signal_outbox")
    expect(moved.some((name) => /number|counter/.test(name))).toBe(true)
  })

  it("reads the price at the date of the draft: a day to its last instant, a moment as it is", async () => {
    const rt = await start()
    const at = async (date: string) =>
      (await rt.fill(as("w"), change({ date }))).values
    expect(await at("2026-03-04")).toEqual({ price: "10.00" })
    expect(await at("2026-03-05")).toEqual({ price: "20.00" })
    expect(await at("2026-03-05T14:59:59Z")).toEqual({ price: "10.00" })
    expect(await at("2026-02-01")).toEqual({ price: null })
    // Без дати в запиті її дає рядок бази.
    expect((await rt.fill(as("w"), change({}))).values).toEqual({
      price: "20.00",
    })
  })

  it("the hook reads under the rights of the person", async () => {
    const rt = await start()
    // Без права на ціни той самий хук за тією самою датою не бачить жодної.
    expect(
      (await rt.fill(as("blind"), change({ date: "2026-03-06" }))).values
    ).toEqual({ price: null })
    expect(
      (await rt.fill(as("w"), change({ date: "2026-03-06" }))).values
    ).toEqual({ price: "20.00" })
    expect(calls).toBe(2)
    expect(
      (
        await rt.fill(
          as("w"),
          change({ place: FOREIGN_PLACE, date: "2026-03-31" })
        )
      ).values
    ).toEqual({ price: null })
  })

  it("an update without the date of an old document gives beforeWrite the price of filling", async () => {
    let written: unknown
    const rt = await start({
      ...pricing,
      async beforeWrite({ ctx, draft }) {
        const { rows } = (await ctx.read({
          object: ENTRY,
          id: ctx.id,
        })) as ReadRows
        written = await priceAt(ctx, {
          ...(rows[0] as Values),
          ...(draft.values as Values),
        })
        return draft
      },
    })
    const { values } = await rt.fill(as("w"), change({}))
    const { rows } = await env.owner.query<{ version: string }>(
      "SELECT version::text FROM public.entry WHERE id = $1",
      [STORED]
    )
    await rt.run(as("w"), {
      action: "update",
      object: ENTRY,
      id: STORED,
      expectedVersion: Number(rows[0]!.version),
      values: { place: PLACE },
    })
    expect(values).toEqual({ price: "20.00" })
    expect(written).toBe("20.00")
  })

  describe("without the right the hook never runs, and the refusal tells nothing", () => {
    const missing = randomUUID()
    const source = (id: string): FillInput => ({
      ...created({ place: PLACE }),
      source: { object: ENTRY, id },
    })
    it.each<[string, string, () => FillInput, () => FillInput, object]>([
      [
        "row",
        "w",
        () => change({}, FOREIGN),
        () => change({}, missing),
        { operation: "update" },
      ],
      [
        "scope",
        "w",
        () => created({}, env.users.foreignOrg),
        () => created({}, missing),
        { operation: "create" },
      ],
      ["source", "w", () => source(FOREIGN), () => source(missing), {}],
    ])(
      "a foreign and a missing %s are one refusal",
      async (_, user, foreign, absent, place) => {
        const rt = await start()
        const refusals = [
          await commandRefusal(rt.fill(as(user), foreign())),
          await commandRefusal(rt.fill(as(user), absent())),
        ]
        const refusal = {
          code: "command.forbidden",
          reason: "no-right",
          ...place,
        }
        expect(refusals).toStrictEqual([refusal, refusal])
        expect(calls).toBe(0)
        // Опора: те саме про свій рядок доходить до хука.
        await rt.fill(as(user), source(STORED))
        expect(calls).toBe(1)
      }
    )

    it("a visible row without the right to change it, and a create of a reader", async () => {
      const rt = await start()
      expect(
        (
          (await rt.read(as("reader"), {
            object: ENTRY,
            id: STORED,
          })) as ReadRows
        ).rows
      ).toHaveLength(1)
      for (const [input, operation] of [
        [change({}), "update"],
        [created({}), "create"],
      ] as const)
        expect(await commandRefusal(rt.fill(as("reader"), input))).toEqual({
          code: "command.forbidden",
          reason: "no-right",
          operation,
        })
      expect(calls).toBe(0)
    })
  })

  describe("a runtime call from the hook writes nothing", () => {
    const entries = async () =>
      (
        await env.owner.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.entry"
        )
      ).rows[0]!.n
    /** Хук, що після `ms` кличе сам рантайм справжньою командою. */
    async function calling(ms: number, trialBudgetMs: number) {
      let answer: Promise<unknown> = Promise.resolve()
      let settle: () => void = () => {}
      const reached = new Promise<void>((resolve) => (settle = resolve))
      const rt: CommandRuntime = await start(
        {
          async filling() {
            await new Promise((resolve) => setTimeout(resolve, ms))
            answer = commandRefusal(
              rt.run(as("w"), {
                action: "create",
                object: ENTRY,
                id: randomUUID(),
                values: { org: env.users.org, place: PLACE },
              })
            )
            settle()
            await answer
            return {}
          },
        },
        { trialBudgetMs }
      )
      const before = await entries()
      const outer = await commandRefusal(rt.fill(as("w"), change({})))
      await reached
      return { outer, inner: await answer, left: (await entries()) - before }
    }

    it("while the call runs", async () => {
      expect(await calling(0, 5_000)).toMatchObject({
        outer: { code: "command.nested" },
        inner: { code: "command.nested" },
        left: 0,
      })
    })

    it("after the deadline cut the hook", async () => {
      expect(await calling(1_500, 1_000)).toMatchObject({
        outer: { code: "command.timeout" },
        inner: { code: "command.nested" },
        left: 0,
      })
    })
  })
})
