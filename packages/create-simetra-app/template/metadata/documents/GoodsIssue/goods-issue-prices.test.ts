import type { FillCause, FillChange, HookContext } from "simetra/model"
import { describe, expect, it } from "vitest"
import type { Line } from "./goods-issue-prices.ts"
import { goodsIssue } from "./GoodsIssue.module.ts"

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
const at = (attribute: string, rowId = "a"): FillChange => ({
  ...{ section: "lines", rowId, attribute },
})

async function fill(
  lines: readonly Line[],
  cause: FillCause,
  date: string | null = NOW
) {
  const { ctx } = context()
  const answer = await goodsIssue.filling!({
    ...{ ctx, cause },
    draft: { values: { date }, tabularSections: { lines } },
  } as unknown as Parameters<NonNullable<typeof goodsIssue.filling>>[0])
  return {
    rows: (answer.tabularSections?.lines ?? []) as unknown as Line[],
    total: answer.values?.amount,
  }
}
const prices = (rows: readonly Line[]) => rows.map(({ price }) => price)

describe("the price of a line in the form", () => {
  it("comes with the product, together with both amounts; the other lines stay", async () => {
    const { rows, total } = await fill([line("a", "p2"), line("b", "p2")], {
      type: "change",
      changed: [at("product")],
    })
    expect(rows).toEqual([
      { ref: "a", price: "20.00", amount: "40.00" },
      { ref: "b", price: "5.00", amount: "10.00" },
    ])
    expect(total).toBe("50.00")
  })

  it("an empty line just added stays empty and does not spoil the answer", async () => {
    const { rows, total } = await fill([line("a", "p2"), { ref: "b" }], {
      type: "change",
      changed: [at("product")],
    })
    // Строго: ключ зі значенням `undefined` сервер відхилив би
    expect(rows).toStrictEqual([
      { ref: "a", price: "20.00", amount: "40.00" },
      { ref: "b", amount: null },
    ])
    expect(total).toBe("40.00")
  })

  it.each([
    ["typed", "7.00"],
    ["erased", null],
  ])("%s after the product stays", async (_case, price) => {
    const { rows } = await fill([line("a", "p2", { price })], {
      type: "change",
      changed: [at("product"), at("price")],
    })
    expect(prices(rows)).toEqual([price])
  })

  it("typed before the product gives way to it", async () => {
    const { rows } = await fill([line("a", "p2", { price: "7.00" })], {
      type: "change",
      changed: [at("price"), at("product")],
    })
    expect(prices(rows)).toEqual(["20.00"])
  })

  it("the same product chosen again keeps the price", async () => {
    const { rows } = await fill([line("a", "p2", { price: "7.00" })], {
      type: "change",
      changed: [{ ...at("product"), previous: "P2" }],
    })
    expect(prices(rows)).toEqual(["7.00"])
  })

  it.each([["free"], [null]])(
    "product %s has none: the price of the previous one goes away",
    async (product) => {
      const { rows, total } = await fill([line("a", product)], {
        type: "change",
        changed: [at("product")],
      })
      expect(rows).toEqual([{ ref: "a", price: null, amount: null }])
      expect(total).toBe("0.00")
    }
  )

  it("is the one in force on the date of the document", async () => {
    const chosen: FillCause = { type: "change", changed: [at("product")] }
    const priceAt = async (date: string | null) =>
      prices((await fill([line("a", "p2")], chosen, date)).rows)
    expect(await priceAt(FEBRUARY)).toEqual(["18.00"])
    expect(await priceAt("2026-03-01")).toEqual(["20.00"])
    expect(await priceAt("2025-12-31")).toEqual([null])
    // Нового документа без дати ціна — на зараз
    expect(await priceAt(null)).toEqual(["20.00"])
  })

  describe("after another date", () => {
    const moved = (previous?: unknown): FillChange => ({
      attribute: "date",
      ...(previous === undefined ? {} : { previous }),
    })
    const move = (lines: readonly Line[], ...changed: FillChange[]) =>
      fill(lines, { type: "change", changed }, FEBRUARY)

    it("replaces the price of the previous date, keeps a typed one, and gives both amounts", async () => {
      const { rows, total } = await move(
        [
          line("a", "p2", { price: "20.0" }),
          line("b", "p2", { price: "7.00" }),
          line("c", "p1", { price: null }),
        ],
        moved(NOW)
      )
      expect(rows).toEqual([
        { ref: "a", price: "18.00", amount: "36.00" },
        { ref: "b", price: "7.00", amount: "14.00" },
        // Ціна в регістрі була, а в рядку порожньо: її стерто
        { ref: "c", price: null, amount: null },
      ])
      expect(total).toBe("50.00")
    })

    it("fills an empty price that the previous date did not have", async () => {
      const lines = [
        line("a", "p2", { price: null }),
        line("b", "free", { price: null }),
      ]
      const { rows } = await move(lines, moved("2025-12-31"))
      expect(prices(rows)).toEqual(["18.00", null])
    })

    it("leaves the line empty when the new date has no price", async () => {
      const { rows } = await fill(
        [line("a", "p2", { price: "20.00" })],
        { type: "change", changed: [moved(NOW)] },
        "2025-12-31"
      )
      expect(rows).toEqual([{ ref: "a", price: null, amount: null }])
    })

    it("without the previous date touches no price", async () => {
      const { rows } = await move(
        [line("a", "p2", { price: "20.00" })],
        moved()
      )
      expect(prices(rows)).toEqual(["20.00"])
    })

    it("a product chosen with it takes its price on the new date; typed after it stays", async () => {
      const lines = [
        line("a", "p2", { price: "20.00" }),
        line("b", "p2", { price: "20.00" }),
      ]
      const { rows } = await move(
        lines,
        at("product"),
        at("product", "b"),
        at("price", "b"),
        moved(NOW)
      )
      expect(prices(rows)).toEqual(["18.00", "20.00"])
    })

    // Форма не шле клітинки, яку ще набирають
    it("does not answer for a price that is being typed", async () => {
      const { price: _typed, ...typing } = line("a", "p2")
      const { rows } = await move([typing], moved("2025-12-31"))
      expect(rows[0]!.price).toBeUndefined()
    })
  })

  it("a new document gets only the missing prices; without lines nothing", async () => {
    const lines = [line("a", "p1", { price: null }), line("b", "p2")]
    const { rows } = await fill(lines, { type: "new" })
    expect(prices(rows)).toEqual(["10.00", "5.00"])
    expect(await fill([], { type: "new" })).toEqual({
      rows: [],
      total: undefined,
    })
  })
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
