import { describe, expect, it } from "vitest"
import goodsIssue from "./GoodsIssue.module.ts"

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

/** Контекст хука над цінами `PRICES`; `reads` — скільки товарів у читанні. */
function context() {
  const reads: number[] = []
  const read = (query: {
    source: { at: string }
    where: { value: readonly string[] }
    limit: number
  }) => {
    const ids = query.where.value
    reads.push(ids.length)
    const rows = ids.flatMap((product) => {
      const price = priceOn(product, query.source.at)
      return price === undefined ? [] : [{ product, price }]
    })
    return Promise.resolve({ rows: rows.slice(0, query.limit) })
  }
  const at = (value?: string | null) => value ?? NOW
  return { ctx: { read, at }, reads }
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
  /** Кандидат, як його дає платформа: надіслане поверх збереженого. */
  const write = async (
    lines: readonly Line[],
    stored?: readonly Line[],
    values?: { date?: string | null },
    storedDate?: string
  ) => {
    const { ctx, reads } = context()
    const rowsOf = (rows: readonly Line[]) => () => Promise.resolve(rows)
    const full = lines.map((sent) => ({
      ...stored?.find(({ ref }) => ref === sent.ref),
      ...sent,
    }))
    const draft = await goodsIssue.beforeWrite!({
      ...{ ctx, draft: { values, tabularSections: { lines } } },
      candidate: {
        values: {
          ...(storedDate === undefined ? {} : { date: storedDate }),
          ...values,
        },
        rows: rowsOf(full),
      },
      ...(stored === undefined ? {} : { stored: { rows: rowsOf(stored) } }),
    } as unknown as Parameters<NonNullable<typeof goodsIssue.beforeWrite>>[0])
    return {
      ...{ reads, values: draft.values },
      rows: draft.tabularSections!.lines!,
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
    ["the same product: the stored price", { product: "p1" }, {}],
    [
      "only the quantity: the stored price",
      { quantity: "3" },
      { amount: "15.00" },
    ],
  ])("an update names %s", async (_case, change, expected) => {
    const { rows, values } = await write([{ ref: "a", ...change }], stored)
    expect(rows).toEqual([line("a", "p1", { ...change, ...expected })])
    // Підсумок — і тоді, коли назвали одну клітинку
    expect(values).toEqual({ amount: rows[0]!.amount })
  })

  it.each<[string, { date?: string | null } | undefined, string]>([
    ["no date: on the stored one", undefined, "18.00"],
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
    const { rows, reads } = await write([{ ref: "a" }], stored, {
      date: FEBRUARY,
    })
    expect(rows).toEqual(stored)
    expect(reads).toEqual([])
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

  it("reads the prices of a long document at once", async () => {
    const lines = Array.from({ length: 401 }, (_, i) => ({
      ...{ ref: `r${i}`, product: `q${i}`, quantity: "1" },
    }))
    const { rows, reads } = await write(lines)
    expect(reads).toEqual([401])
    expect(new Set(prices(rows))).toEqual(new Set(["1.00"]))
  })
})

describe("what an issue lacks to be posted", () => {
  const lacks = async (
    values: Record<string, unknown>,
    lines: readonly Line[],
    forPosting = true
  ) =>
    (
      await goodsIssue.fillCheck!({
        candidate: { values, rows: () => Promise.resolve(lines) },
        forPosting,
      } as unknown as Parameters<NonNullable<typeof goodsIssue.fillCheck>>[0])
    ).map(({ code, path }) => `${code} ${path}`)
  const lines = [
    line("a", "p1", { price: "0.00" }),
    line("b", "p1"),
    line("c", "p1", { price: 0 }),
  ]

  it("is named at once: the contract and every line with a zero price", async () => {
    expect(await lacks({ client: "k" }, lines)).toEqual([
      "contract-missing contract",
      "price-missing lines.0.price",
      "price-missing lines.2.price",
    ])
  })

  it.each<[string, Record<string, unknown>, readonly Line[], boolean]>([
    ["a draft", { client: "k" }, lines, false],
    ["an issue without a client", { client: null }, [], true],
    ["an issue with a contract", { client: "k", contract: "d" }, [], true],
    // Порожню ціну називає платформа
    ["an empty price", {}, [line("a", "p1", { price: null })], true],
  ])("%s lacks nothing", async (_case, values, rows, forPosting) => {
    expect(await lacks(values, rows, forPosting)).toEqual([])
  })
})
