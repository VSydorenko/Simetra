import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { coreInternals, createCore } from "../core"
import { createCoreSource, createReadLimiter } from "../source"
import type { FakeSource } from "../testing/fake-source"
import { DEFAULT_CORE_LIMITS, type CoreSnapshot } from "../types"
import {
  S,
  key,
  registerReads,
  seed,
  settle,
  taskValues,
  TASK,
} from "./core-support"
import { collectCore } from "./oracles"
import {
  STOCK,
  harness,
  hours,
  loseRows,
  movement,
  movements,
  named,
  rightsOf,
  stock,
  stockRow,
  watchResult,
} from "./result-support"
import { T, grant, readRow } from "./rights-support"

/*
 * Рядки результату разом зі сторінкою: `preload` завантажувача й SSR-знімок
 * (`docs/architecture/client-data.md` «Вигляд результату», «SSR-гідратація»).
 */

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

type Harness = ReturnType<typeof harness>
const reads = ({ fake }: Pick<Harness, "fake">) =>
  registerReads(fake, STOCK).length
const update = (fake: FakeSource, value: string) =>
  fake.setRegisterRows(STOCK, "movements", [movement(1, value)])

describe("the first show of a result", () => {
  it("takes the rows a preload has read, without a read of its own", async () => {
    const h = harness()
    const { status, rows } = await h.core.preload(movements())
    expect(status).toBe("ready")
    expect(hours({ rows })).toEqual(["10"])
    const handle = h.core.result(movements())
    expect(handle.getSnapshot()).toMatchObject({
      ...{ status: "ready", isUnconfirmed: false },
    })
    watchResult(handle)
    await settle()
    expect(reads(h)).toBe(1)
  })

  it("under StrictMode is one show: with a preload and without it", async () => {
    const h = harness()
    await h.core.preload(movements())
    const strict = async (handle: ReturnType<typeof h.core.result>) => {
      handle.subscribe(() => {})()
      handle.subscribe(() => {})
      await settle()
    }
    await strict(h.core.result(movements()))
    expect(reads(h)).toBe(1)
    const other = movements({
      orderBy: [{ attribute: "hours", direction: "asc" }],
    })
    await strict(h.core.result(other))
    expect(reads(h)).toBe(2)
  })

  it("joins the read of the preload that is still in flight", async () => {
    const h = harness()
    void h.core.preload(movements())
    watchResult(h.core.result(movements()))
    await settle()
    expect(reads(h)).toBe(1)
  })

  it("joins the read a left view still has in flight", async () => {
    const h = harness()
    h.fake.hold = (read) => read.register !== undefined
    const handle = h.core.result(movements())
    const { unsubscribe } = watchResult(handle)
    await settle()
    unsubscribe()
    await settle()
    watchResult(handle)
    h.fake.hold = undefined
    h.fake.take().answer()
    await settle()
    expect(hours(handle.getSnapshot())).toEqual(["10"])
    expect(reads(h)).toBe(1)
  })

  it("after the view was left reads again; the held rows stay, unconfirmed, until the answer", async () => {
    const h = harness()
    await h.core.preload(movements())
    const handle = h.core.result(movements())
    const { unsubscribe } = watchResult(handle)
    await settle()
    unsubscribe()
    await settle()
    update(h.fake, "11")
    watchResult(handle)
    expect(handle.getSnapshot()).toMatchObject({
      ...{ status: "refreshing", isUnconfirmed: true },
    })
    expect(hours(handle.getSnapshot())).toEqual(["10"])
    await settle()
    expect(handle.getSnapshot()).toMatchObject({
      ...{ status: "ready", isUnconfirmed: false },
    })
    expect(hours(handle.getSnapshot())).toEqual(["11"])
    expect(reads(h)).toBe(2)
  })

  it("a second subscriber of a shown view reads nothing", async () => {
    const h = harness()
    watchResult(h.core.result(movements()))
    await settle()
    watchResult(h.core.result(movements()))
    await settle()
    expect(reads(h)).toBe(1)
  })

  it("after a failed preload reads itself", async () => {
    const h = harness()
    h.fake.hold = (read) => read.register !== undefined
    const preloaded = h.core.preload(movements())
    await settle()
    h.fake.take().fail("command.unavailable")
    h.fake.hold = undefined
    expect(await preloaded).toMatchObject({ status: "error", rows: [] })
    const handle = h.core.result(movements())
    watchResult(handle)
    await settle()
    expect(hours(handle.getSnapshot())).toEqual(["10"])
  })
})

describe("a preload of a held result", () => {
  it("reads again a view nobody watches, and gives the held rows at once", async () => {
    const h = harness()
    const { unsubscribe } = watchResult(h.core.result(movements()))
    await settle()
    unsubscribe()
    await settle()
    update(h.fake, "11")
    const { rows } = await h.core.preload(movements())
    expect(hours({ rows })).toEqual(["10"])
    const handle = h.core.result(movements())
    watchResult(handle)
    expect(handle.getSnapshot().isUnconfirmed).toBe(true)
    await settle()
    expect(hours(handle.getSnapshot())).toEqual(["11"])
    expect(reads(h)).toBe(2)
  })

  it("a view on the screen is left alone", async () => {
    const h = harness()
    watchResult(h.core.result(movements()))
    await settle()
    await h.core.preload(movements())
    await settle()
    expect(reads(h)).toBe(1)
  })

  it("is let go after its term, and a closed core reads nothing", async () => {
    const h = harness()
    await h.core.preload(movements())
    await vi.advanceTimersByTimeAsync(DEFAULT_CORE_LIMITS.preloadTtlMs)
    expect([...coreInternals(h.core).registry.held()]).toEqual([])
    h.core.close("disposed")
    expect(await h.core.preload(movements())).toEqual({
      ...{ status: "purged", rows: [] },
    })
    expect(reads(h)).toBe(1)
  })
})

/** Знімок, яким його бачить клієнт: пройшов через JSON, як через HTML. */
const through = (snapshot: CoreSnapshot): CoreSnapshot =>
  JSON.parse(JSON.stringify(snapshot)) as CoreSnapshot

const withTask = movements({ include: ["task"] })

async function rendered(options: Parameters<typeof harness>[0] = {}) {
  const h = harness({ registers: [named], ...options })
  seed(h.fake, 1, 2)
  h.fake.setRegisterRows(STOCK, "movements", [
    { ...movement(1, "10"), task: key(1) },
    { ...movement(2, "20"), task: key(9) },
  ])
  void h.core.preloadRights()
  void h.core.preload(withTask)
  await settle()
  return { ...h, snapshot: through(h.core.dehydrate()) }
}

/** Ядро браузера над тим самим сервером. */
function browserOver({ fake }: Pick<Harness, "fake">) {
  const core = createCore({
    ...{ subject: "u1", sortLanguage: "en-US", timezone: "UTC" },
    source: createCoreSource(
      () => fake.adapter,
      fake.index,
      createReadLimiter(DEFAULT_CORE_LIMITS.readParallel),
      fake.server
    ),
    ...{ index: fake.index, rightsSnapshot: true, now: () => Date.now() },
  })
  collectCore(core, fake)
  return core
}

describe("a result in the snapshot of the server", () => {
  it("gives the first frame the rows of the server; then one request and silence", async () => {
    const h = await rendered()
    const core = browserOver(h)
    core.hydrate(h.snapshot)
    const handle = core.result(withTask)
    const server = h.core.result(withTask).getSnapshot()
    expect(server.rows).toHaveLength(2)
    expect(server.rows[0]!.refs.task).toMatchObject({ key: key(1) })
    expect(server.rows[1]!.refs.task).toBeNull()
    expect(handle.getSnapshot()).toEqual(server)

    const from = h.fake.requests.length
    handle.subscribe(() => {})()
    watchResult(handle)
    await settle()
    expect(h.fake.requests).toHaveLength(from)
    const { rows } = handle.getSnapshot()
    core.endHydration()
    // Стан лишається: екран, що ще не ожив, звіряє його з розміткою сервера.
    expect(handle.getSnapshot()).toMatchObject({
      ...{ status: "ready", isUnconfirmed: true, rows },
    })
    await settle()
    // Звірка й рядки — одним пакетом; другий читає лише назви цілей.
    expect(reads(h)).toBe(2)
    expect(h.fake.requests[from], "version, rights, rows").toBe(3)
    expect(h.fake.requests.length - from).toBeLessThanOrEqual(2)
    expect(handle.getSnapshot()).toMatchObject({
      ...{ status: "ready", isUnconfirmed: false },
    })
    // Свіжі рядки — ті самі об'єкти: таблиця їх не перемальовує.
    expect(handle.getSnapshot().rows).toHaveLength(2)
    handle.getSnapshot().rows.forEach((row, at) => {
      expect(row.values).toBe(rows[at]!.values)
    })
    await settle()
    expect(reads(h)).toBe(2)
  })

  // Межу Suspense React гідратує пізніше за корінь, що кличе `endHydration`.
  it.each([
    ["while its read is in flight", 0],
    ["after its answer", 1],
  ])("a screen subscribed %s adds no read", async (_, answered) => {
    const h = await rendered()
    const core = browserOver(h)
    core.hydrate(h.snapshot)
    const from = h.fake.requests.length
    core.endHydration()
    if (answered) await settle()
    const handle = core.result(withTask)
    expect(handle.getSnapshot().rows).toHaveLength(2)
    watchResult(handle)
    await settle()
    expect(handle.getSnapshot()).toMatchObject({
      ...{ status: "ready", isUnconfirmed: false },
    })
    expect(h.fake.requests[from], "version, rights, rows").toBe(3)
    expect(reads(h)).toBe(2)
  })

  it("nobody subscribes: the rows go after the release delay", async () => {
    const h = await rendered()
    const core = browserOver(h)
    core.hydrate(h.snapshot)
    core.endHydration()
    await vi.advanceTimersByTimeAsync(DEFAULT_CORE_LIMITS.releaseDelayMs)
    await settle()
    expect([...coreInternals(core).registry.held()]).toEqual([])
  })

  it("rows read by other rights than the core already has are not taken", async () => {
    const h = await rendered()
    grant(h.fake, rightsOf())
    h.fake.setRegisterRows(STOCK, "movements", [])
    const core = browserOver(h)
    await core.preloadRights()
    core.hydrate(h.snapshot)
    const handle = core.result(withTask)
    expect(handle.getSnapshot()).toMatchObject({ status: "loading", rows: [] })
    watchResult(handle)
    core.endHydration()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
  })

  it("a right lost since the render takes the rows away", async () => {
    const h = await rendered()
    const core = browserOver(h)
    core.hydrate(h.snapshot)
    const handle = core.result(withTask)
    const { seen } = watchResult(handle)
    h.fake.setRegisterRows(STOCK, "movements", [])
    grant(h.fake, rightsOf())
    core.endHydration()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
    // Рядки, прочитані до втрати, не вертаються.
    const gone = seen.findIndex(({ rows }) => rows.length === 0)
    expect(seen.slice(gone).every(({ rows }) => rows.length === 0)).toBe(true)
  })

  it("carries nothing of a view that lost its right, went stale or failed", async () => {
    const lost = await rendered()
    await loseRows(lost.core, lost.fake)
    expect(lost.core.dehydrate().results).toEqual([])

    const stale = await rendered()
    stale.core.staleClient(STOCK)
    expect(stale.core.dehydrate().results).toEqual([])

    const old = await rendered()
    old.fake.hold = (read) => read.register !== undefined
    const { unsubscribe } = watchResult(old.core.result(withTask))
    old.core.result(withTask).refresh()
    await settle()
    old.fake.take().fail("command.unavailable")
    await settle()
    expect(old.core.result(withTask).getSnapshot().rows).toHaveLength(2)
    expect(old.core.dehydrate().results).toEqual([])
    unsubscribe()

    const failed = harness()
    failed.fake.hold = (read) => read.register !== undefined
    void failed.core.preload(movements())
    await settle()
    expect(failed.core.dehydrate().results).toEqual([])
    failed.fake.take().fail("command.unavailable")
    await settle()
    expect(failed.core.dehydrate().results).toEqual([])
  })

  it("a hidden target goes without its values", async () => {
    const h = harness({ registers: [named] })
    h.fake.insert(TASK, taskValues(1, { org: T, title: "SENTINEL" }))
    h.fake.setRegisterRows(STOCK, "movements", [
      { ...movement(1, "10"), task: key(1) },
    ])
    await h.core.preloadRights()
    await h.core.preload(withTask)
    expect(JSON.stringify(h.core.dehydrate())).toContain("SENTINEL")
    grant(h.fake, { ...rightsOf(stockRow()), rights: [readRow(S)] })
    h.core.requestRights()
    await settle()
    expect(JSON.stringify(h.core.dehydrate())).not.toContain("SENTINEL")
  })

  it("keeps a bigint, a pair, an unknown value and the edge of the answer", async () => {
    const [org, sum] = stock.virtualTables[0]!.columns
    const pieces: typeof sum = {
      ...sum!,
      ...{ name: "pieces", column: "pieces", type: "BigInt" },
    }
    const table = { ...stock.virtualTables[0]!, columns: [org!, sum!, pieces] }
    const h = harness({ registers: [{ ...stock, virtualTables: [table] }] })
    h.fake.setRegisterRows(STOCK, "balance", [
      { org: S, hours: "1.50", pieces: 9_007_199_254_740_993n },
    ])
    h.fake.setRegisterRows(
      STOCK,
      "movements",
      Array.from({ length: 300 }, (_, n) => movement(n + 1, "1"))
    )
    const balance = movements({ source: { virtualTable: "balance" } })
    void h.core.preload(balance)
    void h.core.preload(movements())
    await settle()
    const snapshot = structuredClone(h.core.dehydrate())
    // Невідоме значення: JSON губить власний `undefined`.
    const [row] = snapshot.results[0]!.rows as Record<string, unknown>[]
    delete row!.org
    Object.assign(snapshot.results[0]!, { unknown: { 0: ["org"] } })
    const core = browserOver(h)
    core.hydrate(snapshot)
    const shown = core.result(balance).getSnapshot().rows[0]!
    expect(shown.values.pieces).toBe(9_007_199_254_740_993n)
    expect(Object.hasOwn(shown.values, "org")).toBe(true)
    // Ключ із невідомим значенням — за місцем рядка.
    expect(shown.key).toContain('"at":0')
    const long = core.result(movements()).getSnapshot()
    expect(long).toEqual(h.core.result(movements()).getSnapshot())
    expect(long).toMatchObject({ hasMore: true, atLimit: false })
    expect(long.rows).toHaveLength(200)
  })

  it.each([
    ["no section", (s: CoreSnapshot) => ({ ...s, results: undefined })],
    ["not a result", with_({ spec: null })],
    ["another register", with_({ spec: { ...withTask, object: "Catalog.X" } })],
    ["a step of its own", with_({ step: 7 })],
    ["rows that are no rows", with_({ rows: [1] })],
    ["an unknown name", with_({ unknown: { 0: ["nope"] } })],
    ["more rows than the step", with_({ rows: Array(201).fill({}) })],
    ["both edges", with_({ hasMore: true, atLimit: true })],
    [
      "a form twice",
      (s: CoreSnapshot) => ({ ...s, results: [...s.results, ...s.results] }),
    ],
  ])("is refused before any write: %s", async (_, spoil) => {
    const h = await rendered()
    const core = browserOver(h)
    expect(() => core.hydrate(spoil(h.snapshot) as CoreSnapshot)).toThrow(
      expect.objectContaining({ code: "data.snapshot-invalid" })
    )
    expect([...coreInternals(core).registry.held()]).toEqual([])
    expect(core.rights()).toBeUndefined()
  })
})

function with_(over: object) {
  return (s: CoreSnapshot) => ({
    ...s,
    results: s.results.map((one) => ({ ...one, ...over })),
  })
}
