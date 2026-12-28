import {
  runtimeCatalogSchema,
  type MetadataRef,
  type Operation,
  type RuntimeCatalog,
  type RuntimeRegister,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { createAgentCore } from "../agent"
import { failureOf } from "./fake-database"
import { ID, commandObject } from "./fixtures"
import { session, setup, type Override } from "./harness"
import {
  PRICES,
  RATES,
  STOCK,
  TAGS,
  notice,
  prices,
  rates,
  stock,
  tags,
  writeCatalog,
} from "./register-fixtures"

/**
 * Запис регістра очима агента (спека запису регістра §5.3): `describe` каже,
 * у що писати й чого вимагає ключ. Те, що опис обіцяє, судить сам рантайм, а не
 * другий читач каталогу.
 */

const NOTICE = { kind: "InformationRegister" as const, name: "Notice" }
const ORG_KIND = prices.scopeKind!
const COMPANY = { kind: "Catalog" as const, name: "Company" }
const rootOf = (name: string, scopeKindId: string) => ({
  ...commandObject({ name, table: name.toLowerCase(), scopeKindId }),
  rights: {
    actions: [],
    ownership: [],
    access: [],
    readBoundary: [],
    root: {},
  },
})
const title = { en: "Prices", uk: "Ціни" }
const stockTitle = { en: "Stock" }

const catalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...writeCatalog,
  timezone: "Europe/Kyiv",
  objects: [
    ...writeCatalog.objects,
    // Чужий корінь і скоуплений довідник того ж виду стоять раніше: ціль —
    // лише корінь власного виду.
    rootOf("Region", "00000000-0000-4000-8000-0000000000bb"),
    commandObject({ name: "Shop", table: "shop", scopeKindId: ORG_KIND }),
    rootOf(COMPANY.name, ORG_KIND),
  ],
  registers: [
    { ...stock, title: stockTitle },
    rates,
    { ...prices, title },
    notice,
    tags,
  ],
})

const kernel: Override = (text) =>
  text.includes('_write"(') ? { rows: [{ r: "" }] } : undefined
async function agent() {
  const env = await setup(kernel, { catalog })
  return { ...env, core: createAgentCore({ runtime: env.runtime }) }
}

const MOMENT = "2026-03-05T10:00:00Z"
/** Значення кожного реквізиту ключа й запис, з якими операція проходить. */
const VALUES: Record<string, unknown> = {
  org: ID,
  subject: { type: "Catalog.Region", id: ID },
  channel: "web",
  period: MOMENT,
}
const merge = (
  object: MetadataRef,
  filter: Record<string, unknown>
): Operation => ({
  action: "write",
  object,
  mode: "merge",
  filter,
  records: [object.name === "Prices" ? { price: "1.50" } : {}],
  expected: [],
})

describe("agent core describe: writing a register (#1127)", () => {
  it("the list names every title, and the tools only where records can be written", async () => {
    const { core } = await agent()
    const writable = { verbs: ["write", "remove"], operations: ["write"] }
    expect(core.describe().registers).toEqual([
      { register: STOCK, title: stockTitle },
      { register: RATES },
      { register: PRICES, title, ...writable },
      { register: NOTICE, ...writable },
      { register: TAGS, ...writable },
    ])
  })

  it("a register names its periodicity, the limits of its fields and what a write needs", async () => {
    const { core } = await agent()
    const d = core.describe({ register: PRICES })
    expect(d).toMatchObject({ title, periodicity: "Day" })
    const field = (name: string) => d.fields.find((f) => f.name === name)
    expect(field("channel")).toEqual({
      name: "channel",
      type: "String",
      role: "dimension",
      required: true,
      maxLength: 5,
      insert: true,
      update: false,
    })
    expect(field("price")).toMatchObject({
      required: true,
      precision: 18,
      scale: 2,
      update: true,
    })
    expect(field("body")).toMatchObject({ required: false, maxBytes: 60 })
    expect(d.write).toEqual({
      scope: { name: "org", type: "UUID", ref: COMPANY },
      key: ["org", "subject", "channel", "period"],
      required: ["org", "channel", "period"],
      period: expect.stringMatching(/Day .*time zone Europe\/Kyiv/),
    })
  })

  it("a register without a scope or a period does not name them", async () => {
    const { core } = await agent()
    expect(core.describe({ register: NOTICE }).write).toEqual({
      key: [],
      required: [],
    })
    expect(core.describe({ register: TAGS }).write).toEqual({
      scope: { name: "org", type: "UUID", ref: COMPANY },
      key: ["org", "channel"],
      required: ["org", "channel"],
    })
  })

  it.each<[string, RuntimeRegister, MetadataRef]>([
    ["the posting writes", stock, STOCK],
    ["has no operation", rates, RATES],
  ])("a register that %s has no write", async (_, __, register) => {
    const { core } = await agent()
    expect(core.describe({ register })).not.toHaveProperty("write")
  })

  // Порожнє значення надсилає сам кейс: перелік, ширший за відмови, водив би
  // агента по колу, а вужчий — не попередив би.
  it.each([PRICES, TAGS])(
    "$name: a write refuses an empty value of exactly the attributes in required",
    async (register) => {
      const { core, runtime, db } = await agent()
      const { key, required } = core.describe({ register }).write!
      expect(required.length).toBeGreaterThan(0)
      const full = Object.fromEntries(key.map((name) => [name, VALUES[name]]))
      for (const name of key) {
        const before = db.calls.length
        const run = runtime.run(
          session,
          merge(register, { ...full, [name]: null })
        )
        if (required.includes(name)) {
          expect(await failureOf(run), name).toMatchObject({
            code: "command.invalid",
            path: `filter.${name}`,
          })
          expect(db.calls, name).toHaveLength(before)
        } else await run
      }
      await runtime.run(session, merge(register, full))
    }
  )

  it("the form of period is the one a write takes", async () => {
    const { core, runtime } = await agent()
    const { period } = core.describe({ register: PRICES }).write!
    const example = /such as (\S+);/.exec(period!)![1]!
    await runtime.run(session, merge(PRICES, { ...VALUES, period: example }))
    for (const refused of [example.slice(0, 10), example.slice(0, -1)])
      expect(
        await failureOf(
          runtime.run(session, merge(PRICES, { ...VALUES, period: refused }))
        ),
        refused
      ).toMatchObject({ code: "command.invalid", path: "filter.period" })
  })
})
