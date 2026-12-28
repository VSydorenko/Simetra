import type { FillCause, FillChange, HookContext } from "simetra/model"
import { describe, expect, it } from "vitest"
import type { Line } from "./goods-issue-prices.ts"
import { goodsIssue } from "./GoodsIssue.module.ts"

const PRICES: Record<string, string | null> = {
  p1: "10.00",
  p2: "20.00",
  free: null,
}

/** Контекст хука над товарами `PRICES` і збереженими рядками накладної. */
function context(stored?: readonly Line[]) {
  const batches: number[] = []
  const read = (query: {
    object: { name: string }
    where?: { value: readonly string[] }
  }) => {
    if (query.object.name === "GoodsIssue")
      return Promise.resolve({ rows: [{ tabularSections: { lines: stored } }] })
    const ids = query.where!.value
    batches.push(ids.length)
    return Promise.resolve({
      rows: ids.map((ref) => ({ ref, price: Object.hasOwn(PRICES, ref) ? PRICES[ref] : "1.00" })),
    })
  }
  const ctx = {
    ...{ object: { kind: "Document", name: "GoodsIssue" }, id: "d" },
    ...{ isNew: stored === undefined, read },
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

async function fill(lines: readonly Line[], cause: FillCause) {
  const { ctx } = context()
  const answer = await goodsIssue.filling!({
    ...{ ctx, cause },
    draft: { tabularSections: { lines } },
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
      { ref: "b", price: null, amount: null },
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
  const write = async (lines: readonly Line[], stored?: readonly Line[]) => {
    const { ctx, batches } = context(stored)
    const draft = await goodsIssue.beforeWrite!({
      ...{ ctx, draft: { tabularSections: { lines } } },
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
    ["the same product: the stored price", { product: "P1" }, { amount: "10.00" }],
    ["only the quantity: the stored price", { quantity: "3" }, { amount: "15.00" }],
  ])("an update names %s", async (_case, change, expected) => {
    const { rows } = await write([{ ref: "A", ...change }], stored)
    expect(rows).toEqual([{ ref: "A", ...change, ...expected }])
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
