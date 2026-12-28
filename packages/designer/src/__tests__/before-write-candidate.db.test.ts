import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  PLATFORM_ROLES,
  type ObjectModule,
  type Operation,
} from "simetra/model"
import { fromPgPool } from "simetra/server"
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
  ENTRY,
  REGION_READER_ID,
  postingRuntimeFiles,
} from "./posting-runtime.support"
import { commandRefusal, seedRuntimeActor, sessionOf } from "./support/db"
import {
  heldLogin,
  heldTarget,
  runtime,
  type Env,
} from "./tenant-creation.support"

/**
 * Збережене й кандидат у `beforeWrite` проти того, що записало ядро. Рівень DB:
 * типові значення, замок, повторне відкриття й права на рядки ТЧ дає база.
 */

const KEEPER_ID = uuid(99301)
const REGION = { kind: "Catalog", name: "Region" } as const
const REGIONS = 5_000

const numeric = (n: number, name: string, extra: object = {}) => ({
  ...{ id: uuid(n), name, physicalName: name, type: "Numeric" },
  ...{ precision: 10, scale: 2, ...extra },
})
const layer = (): Layer => ({
  "documents/Entry/Entry.meta.json": {
    numbering: { autonumber: true },
    attributes: [
      refAttribute(9961, "place", "place_id", REGION),
      numeric(99302, "rate", { defaultValue: 3 }),
      numeric(99303, "total"),
    ],
    tabularSections: [
      {
        ...{ id: uuid(99304), name: "lines", physicalName: "entry_lines" },
        attributes: [
          refAttribute(99305, "place", "place_id", REGION),
          numeric(99306, "quantity", { defaultValue: 1 }),
          numeric(99307, "price"),
        ],
      },
    ],
  },
  [ROLE_FILE("EntryKeeper")]: role(
    KEEPER_ID,
    "EntryKeeper",
    { scopeKind: "org" },
    {
      grants: [
        grant(
          objects(["Document", "Entry"]),
          ["read", "create", "update", "post", "unpost", "markDeletion"],
          "any"
        ),
      ],
    }
  ),
})

const target = heldTarget(
  () => postingRuntimeFiles(layer()),
  async (owner) => {
    const w = await seedRuntimeActor(owner, [KEEPER_ID, REGION_READER_ID])
    await owner.query(
      "INSERT INTO public.region (id, org_id) SELECT gen_random_uuid(), $1 FROM generate_series(1, $2)",
      [w.org, REGIONS]
    )
    return { w: w.user, org: w.org }
  },
  ["rights.scope-kind-unread"]
)
let url = ""
const login = heldLogin(() => url, "candidate")
let env: Env
let places: string[] = []

type Values = Record<string, unknown>
type Hook = NonNullable<ObjectModule<object>["beforeWrite"]>
type Args = Parameters<Hook>[0]
const plain: Hook = ({ draft }) => draft

const start = (beforeWrite: Hook = plain, rest: ObjectModule<object> = {}) =>
  runtime(env, fromPgPool(env.direct), {
    objectModules: { "Document.Entry": { beforeWrite, ...rest } },
  })
const session = () => sessionOf(env.users.w!)
const run = async (op: Operation | Operation[], hook?: Hook) =>
  (await start(hook)).run(session(), op)

const versionOf = async (id: string) => {
  const { rows } = await env.owner.query<{ version: string }>(
    "SELECT version::text FROM public.entry WHERE id = $1",
    [id]
  )
  return Number(rows[0]!.version)
}
const linesOf = async (id: string) => {
  const { rows } = await env.owner.query<Values>(
    `SELECT id AS ref, place_id AS place, quantity::text, price::text
       FROM public.entry_lines WHERE parent_id = $1 ORDER BY line_number`,
    [id]
  )
  return rows
}
const line = (place: string, over: Values = {}) => ({
  ...{ ref: randomUUID(), place, quantity: "2", price: "10", ...over },
})
async function created(lines: Values[], values: Values = {}, hook?: Hook) {
  const id = randomUUID()
  await run(
    {
      ...{ action: "create", object: ENTRY, id },
      values: { org: env.users.org, place: places[0], ...values },
      tabularSections: { lines },
    },
    hook
  )
  return id
}
const update = async (id: string, over: object) =>
  ({
    ...{ action: "update", object: ENTRY, id },
    expectedVersion: await versionOf(id),
    ...over,
  }) as Operation

beforeAll(async () => {
  const held = await target.open()
  url = held.url
  env = { ...held, ...(await login.open()) }
  const { rows } = await env.owner.query<{ id: string }>(
    "SELECT id FROM public.region ORDER BY id"
  )
  places = rows.map(({ id }) => id)
}, 300_000)

afterAll(async () => {
  await login.close()
  await target.close()
}, 60_000)

/** Підсумок документа за кандидатом: власного читання хук не має. */
const totalling: Hook = async ({ draft, candidate }) => {
  const rows = (await (
    candidate as Args["candidate"] & {
      rows(name: string): Promise<Values[]>
    }
  ).rows("lines")) as Values[]
  const total = rows.reduce(
    (sum, { quantity, price }) => sum + Number(quantity) * Number(price ?? 0),
    0
  )
  return { ...draft, values: { ...draft.values, total: total.toFixed(2) } }
}
const totalOf = async (id: string) =>
  (
    await env.owner.query<{ total: string }>(
      "SELECT total::text FROM public.entry WHERE id = $1",
      [id]
    )
  ).rows[0]!.total

describe("підсумок із кандидата дорівнює записаному", () => {
  it("назвали одну клітинку, новий рядок без кількості, лише шапку", async () => {
    const [a, b] = [line(places[0]!), line(places[1]!)]
    const id = await created([a, b], {}, totalling)
    expect(await totalOf(id)).toBe("40.00")
    // Другий рядок названо лише ключем, у третього — типова кількість бази
    const third = { ref: randomUUID(), place: places[2], price: "5" }
    await run(
      await update(id, {
        tabularSections: {
          lines: [{ ref: a.ref, quantity: "3" }, { ref: b.ref }, third],
        },
      }),
      totalling
    )
    expect(await totalOf(id)).toBe("55.00")
    expect(await linesOf(id)).toMatchObject([
      { quantity: "3.00", price: "10.00" },
      { quantity: "2.00", price: "10.00" },
      { ref: third.ref, quantity: "1.00", price: "5.00" },
    ])
    await run(await update(id, { values: { place: places[3] } }), totalling)
    expect(await totalOf(id)).toBe("55.00")
  })

  it("інше місце без ціни видно лише зі збереженого", async () => {
    const one = line(places[0]!)
    const id = await created([one])
    const moved: Hook = async ({ draft, candidate, stored }) => {
      const rowsOf = (state: unknown) =>
        (state as { rows(name: string): Promise<Values[]> }).rows("lines")
      const before = await rowsOf(stored)
      const lines = (await rowsOf(candidate)).map((row, i) =>
        row.place === before[i]!.place ? row : { ...row, price: null }
      )
      return { ...draft, tabularSections: { lines } }
    }
    const change = (place: string) =>
      update(id, { tabularSections: { lines: [{ ref: one.ref, place }] } })
    // Рядки кандидата йдуть назад цілком: ні власника, ні номера в них немає
    await run(await change(places[0]!), moved)
    expect(await linesOf(id)).toMatchObject([{ price: "10.00" }])
    await run(await change(places[1]!), moved)
    expect(await linesOf(id)).toMatchObject([
      { place: places[1], price: null, quantity: "2.00" },
    ])
  })
})

describe("шапка", () => {
  it("створення: сталі типові є, а того, що дасть база, немає", async () => {
    let seen: Args | undefined
    const id = await created([], {}, (args) => {
      seen = args
      return args.draft
    })
    expect(seen!.stored).toBeUndefined()
    const { values } = seen!.candidate as unknown as { values: Values }
    expect(values).toMatchObject({ rate: "3", place: places[0] })
    for (const name of ["number", "date", "total"])
      expect(values).not.toHaveProperty(name)
    const { rows } = await env.owner.query<Values>(
      "SELECT rate::text, number IS NOT NULL AS numbered FROM public.entry WHERE id = $1",
      [id]
    )
    expect(rows).toEqual([{ rate: "3.00", numbered: true }])
  })

  it("проведений документ хук бачить проведеним, хоч його вже відкрито", async () => {
    const id = await created([line(places[0]!)])
    await run({
      ...{ action: "post", object: ENTRY, id },
      expectedVersion: await versionOf(id),
    })
    const seen: unknown[] = []
    await run(await update(id, { values: { place: places[1] } }), (args) => {
      const { stored, candidate } = args as unknown as Record<
        "stored" | "candidate",
        { values: Values }
      >
      seen.push(stored.values.posted, stored.values.place)
      seen.push(candidate.values.posted, candidate.values.place)
      return args.draft
    })
    expect(seen).toEqual([true, places[0], true, places[1]])
  })

  it("`undoPosting` сам змінив документ — конфлікт, а не хук над старим рядком", async () => {
    const id = await created([line(places[0]!)])
    await run({
      ...{ action: "post", object: ENTRY, id },
      expectedVersion: await versionOf(id),
    })
    const rt = await start(plain, {
      async undoPosting({ ctx, row }) {
        await ctx.run({
          ...{ action: "update", object: ENTRY, id },
          expectedVersion: (row as { version: number }).version,
          values: { place: places[2]! },
        })
      },
    })
    const before = await versionOf(id)
    expect(
      await commandRefusal(
        rt.run(session(), {
          ...{ action: "markDeletion", object: ENTRY, id, mark: true },
          expectedVersion: before,
        })
      )
    ).toMatchObject({ code: "command.conflict" })
    expect(await versionOf(id)).toBe(before)
  })
})

it("рядки збереженого й кандидата читає роль людини: схованого від неї хук не дістає", async () => {
  const [shown, hidden] = [line(places[0]!), line(places[1]!)]
  const id = await created([shown, hidden])
  // Політика лише для ролі команд: власник схеми бачить обидва рядки
  await env.owner.query(
    `CREATE POLICY zz_hidden ON public.entry_lines AS RESTRICTIVE FOR SELECT
       TO ${PLATFORM_ROLES.command} USING (place_id <> '${hidden.place}')`
  )
  const seen: unknown[][] = []
  try {
    expect(await linesOf(id)).toHaveLength(2)
    await run(
      await update(id, { values: { place: places[2] } }),
      async (args) => {
        const { stored, candidate } = args as unknown as Record<
          "stored" | "candidate",
          { rows(name: string): Promise<Values[]> }
        >
        for (const state of [stored, candidate])
          seen.push((await state.rows("lines")).map(({ ref }) => ref))
        return args.draft
      }
    )
  } finally {
    await env.owner.query("DROP POLICY zz_hidden ON public.entry_lines")
  }
  expect(seen).toEqual([[shown.ref], [shown.ref]])
})

it("документ на 5 000 рядків: рядки, товари й відповідь — усі", async () => {
  const id = await created(places.map((place) => line(place)))
  const found: number[] = []
  await run(
    await update(id, { values: { place: places[1] } }),
    async (args) => {
      const { candidate } = args as unknown as {
        candidate: { rows(name: string): Promise<Values[]> }
      }
      const rows = await candidate.rows("lines")
      const read = await args.ctx.read({
        object: REGION,
        where: {
          ...{ attribute: "ref", op: "in" },
          value: rows.map(({ place }) => place),
        },
        limit: REGIONS,
      })
      found.push(rows.length, read.rows.length)
      return args.draft
    }
  )
  expect(found).toEqual([REGIONS, REGIONS])
}, 60_000)
