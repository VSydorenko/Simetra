import type { HookContext } from "simetra/model"
import { describe, expect, it } from "vitest"
import { goodsIssue } from "./GoodsIssue.module.ts"

type Line = Record<string, unknown>

/** Ціна товару в регістрі: день, з якого діє, і значення. */
const PRICES: Record<string, readonly (readonly [string, string])[]> = {
  p1: [["2026-01-01", "10.00"]],
  p2: [
    ["2026-01-01", "18.00"],
    ["2026-03-01", "20.00"],
  ],
  free: [],
}
const NOW = "2026-12-28"
const FEBRUARY = "2026-02-15"
const priceOn = (product: string, at: string) =>
  (PRICES[product] ?? [["2026-01-01", "1.00"]]).findLast(
    ([from]) => from <= at
  )?.[1]

/** Контекст хука над цінами `PRICES` і збереженою накладною. */
function context(stored?: readonly Line[], date = NOW) {
  const batches: number[] = []
  const read = (query: {
    object?: { name: string }
    source?: { at: string }
    where?: { value: readonly string[] }
    limit?: number
  }) => {
    if (query.object !== undefined)
      return Promise.resolve({
        rows: [{ date, tabularSections: { lines: stored } }],
      })
    const ids = query.where!.value
    batches.push(ids.length)
    const rows = ids.flatMap((product) => {
      const price = priceOn(product, query.source!.at)
      return price === undefined ? [] : [{ product, price }]
    })
    return Promise.resolve({ rows: rows.slice(0, query.limit) })
  }
  const at = (value?: string | null) => value ?? NOW
  const ctx = {
    ...{ object: { kind: "Document", name: "GoodsIssue" }, id: "d" },
    ...{ isNew: stored === undefined, read, at },
  } as unknown as HookContext
  return { ctx, batches }
}

const line = (ref: string, product: string | null, more: Line = {}): Line => ({
  ...{ ref, product, quantity: "2", price: "5.00", amount: "10.00" },
  ...more,
})
const prices = (rows: readonly Line[]) => rows.map(({ price }) => price)

/** Товар вибрано в рядку `a`. */
async function choose(lines: readonly Line[], date: string | null = NOW) {
  const { ctx } = context()
  const answer = await goodsIssue.filling!({
    ctx,
    cause: {
      type: "change",
      changed: [{ section: "lines", rowId: "a", attribute: "product" }],
    },
    draft: { values: { date }, tabularSections: { lines } },
  } as unknown as Parameters<NonNullable<typeof goodsIssue.filling>>[0])
  return {
    rows: answer.tabularSections!.lines as unknown as Line[],
    total: answer.values!.amount,
  }
}

describe("the price of a chosen product in the form", () => {
  it("comes with both amounts; the other lines stay, also an empty one", async () => {
    const others = [line("b", "p2"), { ref: "c" }]
    const { rows, total } = await choose([line("a", "p2"), ...others])
    // Строго: ключ зі значенням `undefined` сервер відхилив би
    expect(rows).toStrictEqual([
      line("a", "p2", { price: "20.00", amount: "40.00" }),
      ...others,
    ])
    expect(total).toBe("50.00")
  })

  it("is the one in force on the date of the document", async () => {
    const on = async (date: string | null) =>
      prices((await choose([line("a", "p2")], date)).rows)
    expect(await on(FEBRUARY)).toEqual(["18.00"])
    expect(await on("2026-03-01")).toEqual(["20.00"])
    // Нового документа без дати ціна — на зараз
    expect(await on(null)).toEqual(["20.00"])
  })

  it.each([["free"], [null]])(
    "product %s has none: the price of the previous one goes away",
    async (product) => {
      const { rows, total } = await choose([line("a", product)])
      expect(rows).toEqual([line("a", product, { price: null, amount: null })])
      expect(total).toBe("0.00")
    }
  )
})

describe("the price of a line written without the form", () => {
  const write = async (
    lines: readonly Line[],
    stored?: readonly Line[],
    values?: { date?: string | null },
    storedDate?: string
  ) => {
    const { ctx, batches } = context(stored, storedDate)
    const draft = await goodsIssue.beforeWrite!({
      ...{ ctx, draft: { values, tabularSections: { lines } } },
    } as unknown as Parameters<NonNullable<typeof goodsIssue.beforeWrite>>[0])
    return {
      batches,
      rows: (draft as { tabularSections: { lines: Line[] } }).tabularSections
        .lines,
    }
  }
  const stored = [line("a", "p1")]

  it("a new line without a price takes that of its product, an erased one stays empty", async () => {
    const { rows } = await write([
      { ref: "a", product: "p2", quantity: "1" },
      { ref: "b", product: "p2", quantity: "1", price: null },
      { ref: "c", product: "free", quantity: "1" },
    ])
    expect(prices(rows)).toEqual(["20.00", null, null])
    expect(rows.map(({ amount }) => amount)).toEqual(["20.00", null, null])
  })

  it.each<[string, Line, Line]>([
    [
      "another product: its price",
      { product: "p2" },
      { price: "20.00", amount: "40.00" },
    ],
    [
      "the same product: the stored price",
      { product: "P1" },
      { amount: "10.00" },
    ],
    [
      "only the quantity: the stored price",
      { quantity: "3" },
      { amount: "15.00" },
    ],
  ])("an update names %s", async (_case, change, expected) => {
    const { rows } = await write([{ ref: "A", ...change }], stored)
    expect(rows).toEqual([{ ref: "A", ...change, ...expected }])
  })

  it.each<[string, { date?: string | null } | undefined, string]>([
    ["no date: on the stored one", undefined, "18.00"],
    ["the date taken out: on the stored one", { date: null }, "18.00"],
    ["another date: on it", { date: NOW }, "20.00"],
  ])("an update with another product and %s", async (_case, values, price) => {
    const { rows } = await write(
      [{ ref: "a", product: "p2" }],
      stored,
      values,
      FEBRUARY
    )
    expect(prices(rows)).toEqual([price])
  })

  it("a new document without a date takes the prices of now", async () => {
    const added = [{ ref: "a", product: "p2", quantity: "1" }]
    expect(prices((await write(added)).rows)).toEqual(["20.00"])
    expect(
      prices((await write(added, undefined, { date: FEBRUARY })).rows)
    ).toEqual(["18.00"])
  })

  it("another date alone keeps the stored prices", async () => {
    const { rows, batches } = await write([{ ref: "a" }], stored, {
      date: FEBRUARY,
    })
    expect(rows[0]).not.toHaveProperty("price")
    expect(batches).toEqual([])
  })

  it("an erased product leaves no price behind", async () => {
    const { rows } = await write([{ ref: "a", product: null }], stored)
    expect(rows[0]).toMatchObject({ price: null, amount: null })
  })

  it("a line added by an update is new", async () => {
    const added = { ref: "b", product: "p2", quantity: "1" }
    const { rows } = await write([{ ref: "a" }, added], stored)
    expect(rows[1]).toMatchObject({ price: "20.00", amount: "20.00" })
  })

  it("reads the prices of many products in batches", async () => {
    const lines = Array.from({ length: 401 }, (_, i) => ({
      ...{ ref: `r${i}`, product: `q${i}`, quantity: "1" },
    }))
    const { rows, batches } = await write(lines)
    expect(batches).toEqual([200, 200, 1])
    expect(new Set(prices(rows))).toEqual(new Set(["1.00"]))
  })
})
