import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DataError } from "../../errors"
import { coreInternals } from "../core"
import { resultViews } from "../subsets"
import type { ResultSpec } from "../result-view"
import { DEFAULT_CORE_LIMITS } from "../types"
import { S, registerReads, settle } from "./core-support"
import {
  STOCK,
  expectDuty,
  harness,
  hours,
  movement,
  movements,
  recorder,
  stock,
  watchResult,
} from "./result-support"

/*
 * Вигляд результату (`docs/adr/0185-result-view-replaced-whole.md`): відповідь
 * замінює його цілком, а читає його лише завантаження.
 */

const INTERVAL_MS = 60_000

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}
const reads = (h: ReturnType<typeof harness>) =>
  registerReads(h.fake, STOCK).length

async function opened(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options)
  const handle = h.core.result(movements())
  const { seen, unsubscribe } = watchResult(handle)
  await settle()
  expect(hours(handle.getSnapshot())).toEqual(["10"])
  expect(reads(h)).toBe(1)
  return { ...h, h, handle, seen, unsubscribe }
}

describe("an answer replaces the result whole", () => {
  it("shows the rows by the key columns of the source and nothing of the old answer", async () => {
    const { h, fake, handle, seen } = await opened()
    const [row] = handle.getSnapshot().rows
    fake.setRegisterRows(STOCK, "movements", [
      movement(2, "7"),
      movement(1, "11"),
    ])
    seen.length = 0
    handle.refresh()
    expect(handle.getSnapshot()).toMatchObject({ status: "refreshing" })
    expect(hours(handle.getSnapshot())).toEqual(["10"])
    await settle()
    const { rows, status } = handle.getSnapshot()
    expect(status).toBe("ready")
    expect(hours(handle.getSnapshot()).sort()).toEqual(["11", "7"])
    // Рядок того самого ключа — той самий ключ, хоч значення інше.
    expect(rows.filter(({ key }) => key === row!.key)).toHaveLength(1)
    expect(rows.find(({ key }) => key === row!.key)?.values).toMatchObject({
      recorder: recorder(1),
      hours: "11",
    })
    expect(reads(h)).toBe(2)
  })

  it("a virtual table: a wide measure is a bigint, a Numeric one a string, the key is the grouping", async () => {
    const [org, sum] = stock.virtualTables[0]!.columns
    const pieces: typeof sum = {
      ...sum!,
      ...{ name: "pieces", column: "pieces", type: "BigInt" },
    }
    const h = harness({
      registers: [
        {
          ...stock,
          virtualTables: [
            { ...stock.virtualTables[0]!, columns: [org!, sum!, pieces] },
          ],
        },
      ],
    })
    const big = 9_007_199_254_740_993n
    const write = (pieces: bigint) =>
      h.fake.setRegisterRows(STOCK, "balance", [
        { org: S, hours: "1.50", pieces },
      ])
    write(big)
    const handle = h.core.result(
      movements({ source: { virtualTable: "balance" } })
    )
    watchResult(handle)
    await settle()
    expect(handle.getSnapshot().error).toBeUndefined()
    const [row] = handle.getSnapshot().rows
    expect(row!.values).toEqual({ org: S, hours: "1.50", pieces: big })
    write(big + 1n)
    handle.refresh()
    await settle()
    const [again] = handle.getSnapshot().rows
    expect(again!.values.pieces).toBe(big + 1n)
    expect(again!.key).toBe(row!.key)
  })

  it("rows whose key holds a value the catalog does not know keep different keys", async () => {
    // Документи нового виду провели рухи: каталог клієнта виду ще не має.
    const later = (raw: unknown) => ({
      ...(raw as Record<string, unknown>),
      recorder_type: "later",
    })
    const h = harness({
      server: ({ server }) => ({
        run: server.run,
        read: async (items, options) => {
          const answer = await server.read(items, options)
          return {
            ...answer,
            items: answer.items.map((item) =>
              item.ok && "rows" in item.value
                ? {
                    ...item,
                    value: { ...item.value, rows: item.value.rows.map(later) },
                  }
                : item
            ),
          }
        },
      }),
    })
    h.fake.setRegisterRows(STOCK, "movements", [
      movement(1, "10"),
      movement(2, "7"),
    ])
    const handle = h.core.result(movements())
    watchResult(handle)
    await settle()
    const { rows } = handle.getSnapshot()
    expect(rows).toHaveLength(2)
    for (const { values } of rows)
      expect(values).toHaveProperty("recorder", undefined)
    expect(new Set(rows.map(({ key }) => key)).size).toBe(2)
  })

  it("keeps the rows after a failure and reads again after the pause", async () => {
    const { h, fake, handle } = await opened()
    fake.hold = (read) => read.register !== undefined
    handle.refresh()
    await settle()
    fake.take().fail("command.unavailable")
    await settle()
    expect(handle.getSnapshot()).toMatchObject({
      status: "error",
      error: { code: "command.unavailable" },
    })
    expect(hours(handle.getSnapshot())).toEqual(["10"])
    expectDuty(h)
    fake.hold = undefined
    fake.setRegisterRows(STOCK, "movements", [movement(1, "12")])
    await advance(INTERVAL_MS)
    expect(handle.getSnapshot().status).toBe("ready")
    expect(hours(handle.getSnapshot())).toEqual(["12"])
  })

  it("a first read that failed is read again without a user", async () => {
    const h = harness()
    h.fake.hold = (read) => read.register !== undefined
    const handle = h.core.result(movements())
    watchResult(handle)
    await settle()
    h.fake.take().fail("command.unavailable")
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "error", rows: [] })
    expectDuty(h)
    h.fake.hold = undefined
    await advance(INTERVAL_MS)
    expect(hours(handle.getSnapshot())).toEqual(["10"])
  })

  it("an answer of a discarded version epoch is not shown and is read again", async () => {
    const [A, B] = ["a".repeat(64), "b".repeat(64)]
    const { h, fake, handle } = await opened({ epoch: A })
    fake.epoch = B
    fake.setRegisterRows(STOCK, "movements", [movement(1, "20")])
    handle.refresh()
    await settle()
    expect(hours(handle.getSnapshot())).toEqual(["20"])
    fake.epoch = A
    fake.setRegisterRows(STOCK, "movements", [movement(1, "30")])
    handle.refresh()
    await settle()
    expect(hours(handle.getSnapshot())).toEqual(["20"])
    expectDuty(h)
    fake.epoch = B
    await advance(5_000)
    expect(hours(handle.getSnapshot())).toEqual(["30"])
  })
})

describe("when a result is read", () => {
  it("a visible one by the interval, once; a hidden one not at all", async () => {
    const { h, unsubscribe } = await opened()
    await advance(INTERVAL_MS + 1)
    expect(reads(h)).toBe(2)
    unsubscribe()
    await advance(INTERVAL_MS * 0.5)
    expect(reads(h)).toBe(2)
  })

  it("by the interval in an application without a rights snapshot too", async () => {
    const { h } = await opened({ rightsSnapshot: false })
    await advance(INTERVAL_MS + 1)
    expect(reads(h)).toBe(2)
  })

  it("on the return of the tab before the interval, as a view of an object", async () => {
    const { h, core } = await opened()
    core.suspend()
    await advance(DEFAULT_CORE_LIMITS.resumeMinIntervalMs + 1)
    core.resume()
    await settle()
    expect(reads(h)).toBe(2)
  })

  it("nothing on a hidden tab, and at once when it returns", async () => {
    const { h, core } = await opened()
    core.suspend()
    await advance(INTERVAL_MS * 3)
    expect(reads(h)).toBe(1)
    core.resume()
    await settle()
    expect(reads(h)).toBe(2)
  })

  it("one read for all subscribers of a form; another form reads its own", async () => {
    const { h, core } = await opened()
    watchResult(core.result(movements()))
    await settle()
    expect(reads(h)).toBe(1)
    watchResult(core.result(movements({ limit: 5 })))
    await settle()
    expect(reads(h)).toBe(2)
  })

  it("keeps the rights snapshot fresh without a row in the store or a listener of rights", async () => {
    const { core, fake, unsubscribe } = await opened()
    const rows = [...coreInternals(core).objects.values()]
    expect(rows.every((o) => o.rows.size === 0)).toBe(true)
    const before = fake.rightsReads.length
    await advance(INTERVAL_MS + 1)
    expect(fake.rightsReads.length).toBe(before + 1)
    // Без вигляду інтересу немає.
    unsubscribe()
    await advance(INTERVAL_MS * 10)
    const idle = fake.rightsReads.length
    await advance(INTERVAL_MS * 3)
    expect(fake.rightsReads.length).toBe(idle)
  })
})

describe("a stale register", () => {
  it("hides the rows in the same notification and stops the reads", async () => {
    const { h, core, fake, handle, seen } = await opened()
    fake.registerHashes[h.fake.index.registerByRef.get(STOCK)!.id] = "f".repeat(
      64
    )
    seen.length = 0
    core.requestVersion()
    await settle()
    expect(seen).not.toHaveLength(0)
    expect(seen.every((x) => x.isStale === true && x.rows.length === 0)).toBe(
      true
    )
    const before = reads(h)
    handle.refresh()
    await advance(INTERVAL_MS * 3)
    expect(reads(h)).toBe(before)
    expect(handle.getSnapshot()).toMatchObject({ isStale: true, rows: [] })
  })
})

describe("a closed core", () => {
  it("tells the subscriber that the rows are gone", async () => {
    const { core, seen } = await opened()
    seen.length = 0
    core.close("connection-refused")
    expect(seen).toMatchObject([
      { status: "purged", reason: "connection-refused", rows: [] },
    ])
  })

  it("writes no answer into the view", async () => {
    const { core, fake, handle } = await opened()
    const [view] = resultViews(coreInternals(core).registry)
    fake.hold = (read) => read.register !== undefined
    handle.refresh()
    await settle()
    const read = fake.take()
    core.close("signed-out")
    read.answer()
    await settle()
    expect(view!.held).toBeUndefined()
    expect(handle.getSnapshot()).toBe(handle.getSnapshot())
    expect(handle.getSnapshot()).toEqual({
      status: "purged",
      reason: "signed-out",
      rows: [],
      ...{ offset: 0, hasNext: false, hasPrevious: false },
      atOffsetLimit: false,
    })
  })
})

describe("a wrong request is refused before a read", () => {
  it.each<[string, Partial<ResultSpec>, object]>([
    [
      "an unknown register",
      { object: "AccumulationRegister.Nothing" },
      { code: "data.unknown-object" },
    ],
    [
      "a source the register has not",
      { source: "records" },
      { error: { code: "command.invalid", path: "source" } },
    ],
    [
      "a virtual table the register has not",
      { source: { virtualTable: "sliceLast" } },
      { error: { code: "command.invalid", path: "source.virtualTable" } },
    ],
    [
      "an unknown field of where",
      { where: { attribute: "nothing", op: "eq", value: 1 } },
      { error: { code: "command.invalid", path: "where.attribute" } },
    ],
    [
      "an unknown field of orderBy",
      { orderBy: [{ attribute: "nothing", direction: "asc" }] },
      { error: { code: "command.invalid", path: "orderBy.0.attribute" } },
    ],
    [
      "a limit without room for the row of the next page",
      { limit: 1_000_000 },
      { error: { code: "command.invalid", path: "limit" } },
    ],
  ])("%s", async (_name, over, refusal) => {
    const h = harness()
    let thrown: unknown
    try {
      h.core.result(movements(over))
    } catch (error) {
      thrown = error as DataError
    }
    expect(thrown).toMatchObject(refusal)
    await settle()
    expect(reads(h)).toBe(0)
  })

  it("a filter of the register narrows the result", async () => {
    const { core, fake } = await opened()
    fake.setRegisterRows(STOCK, "movements", [
      movement(1, "10"),
      movement(2, "7"),
    ])
    const handle = core.result(
      movements({
        where: {
          and: [
            { attribute: "org", op: "eq", value: S },
            { attribute: "hours", op: "gt", value: "8" },
          ],
        },
      })
    )
    watchResult(handle)
    await settle()
    expect(hours(handle.getSnapshot())).toEqual(["10"])
  })
})
