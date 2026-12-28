import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ZERO_UUID, channelTopic, type SignalTransport } from "simetra/model"
import {
  SCOPE_KIND_ID,
  catalogEntryRegister,
} from "../../../model/runtime/__tests__/entries"
import { coreInternals } from "../core"
import type { RightsLoss } from "../rights-loss"
import { resultViews } from "../subsets"
import { createFakeSignalTransport } from "../testing/fake-signal-transport"
import {
  S,
  TASK,
  key,
  keysOf,
  readsOf,
  registerReads,
  seed,
  settle,
} from "./core-support"
import {
  STOCK,
  harness,
  hours,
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
 * Канал регістра (спека пакета команди §5.7): сигнал ставить виглядам вимогу, а
 * відмова каналу, який клієнт тримав, — втрата права.
 */

const HOURS = "AccumulationRegister.Hours"
const spent = catalogEntryRegister({
  id: "00000000-0000-4000-8000-0000000000e9",
  name: "Hours",
  kindLabel: "hours",
})
const changesOf = (object: string, scope = S) =>
  channelTopic({ kind: "changes", scopeKindId: SCOPE_KIND_ID, scope, object })
const CHANNEL = changesOf(stock.id)
const RIGHTS = channelTopic({
  kind: "rights",
  scopeKindId: SCOPE_KIND_ID,
  scope: S,
})
let signals = 0
const invalidate = () => ({
  id: String(++signals),
  object: stock.id,
  op: "invalidate",
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})
const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}

type Options = { rights?: ReturnType<typeof rightsOf> }
async function opened({ rights }: Options = {}) {
  const transport = createFakeSignalTransport()
  // Відмову каналу фейк дає лише його тримачам: цей слухач чує все.
  const errors: Parameters<SignalTransport["subscribe"]>[2][] = []
  const h = harness({
    registers: [named, spent],
    signals: {
      ...transport,
      subscribe: (channels, onSignal, onError) => {
        errors.push(onError)
        return transport.subscribe(channels, onSignal, onError)
      },
    },
  })
  grant(h.fake, rights ?? rightsOf(stockRow(), readRow(S, { object: "hours" })))
  h.fake.setRegisterRows(HOURS, "movements", [movement(1, "3")])
  const one = h.core.result(movements())
  const other = h.core.result(movements({ object: HOURS }))
  const { seen, unsubscribe } = watchResult(one)
  watchResult(other)
  await settle()
  expect(hours(one.getSnapshot())).toEqual(["10"])
  expect(hours(other.getSnapshot())).toEqual(["3"])
  const losses: RightsLoss[] = []
  h.core.rightsLosses.subscribe((loss) => losses.push(loss))
  const reads = () => registerReads(h.fake, STOCK).length
  return {
    ...h,
    transport,
    errors,
    one,
    other,
    seen,
    unsubscribe,
    losses,
    reads,
  }
}

describe("the subscription", () => {
  it("holds the channel of every scope with a read right while a view is held", async () => {
    const h = await opened()
    const held = () => [...h.transport.subscribed().keys()]
    expect(held()).toContain(CHANNEL)
    // Скоуп T людина має, а права читати регістр у ньому — ні.
    expect(held()).not.toContain(changesOf(stock.id, T))
    h.unsubscribe()
    await advance(600_000)
    expect(held()).not.toContain(CHANNEL)
    expect(held()).toContain(changesOf(spent.id))
  })
})

describe("a signal of the register", () => {
  it("is one read for a batch, with the old rows on the screen", async () => {
    const h = await opened()
    const before = h.reads()
    h.fake.setRegisterRows(STOCK, "movements", [movement(1, "11")])
    h.fake.hold = (read) => read.register !== undefined
    for (let i = 0; i < 3; i++) h.transport.emit(CHANNEL, invalidate())
    await advance(3_000)
    expect(h.reads()).toBe(before + 1)
    expect(h.one.getSnapshot()).toMatchObject({ status: "refreshing" })
    expect(hours(h.one.getSnapshot())).toEqual(["10"])
    expect(hours(h.other.getSnapshot())).toEqual(["3"])
    // Сигнал під час читання — один хвіст.
    h.transport.emit(CHANNEL, invalidate())
    h.transport.emit(CHANNEL, { what: "is this" })
    await advance(3_000)
    expect(h.reads()).toBe(before + 1)
    h.fake.hold = undefined
    h.fake.take().answer()
    await settle()
    await advance(1)
    expect(h.reads()).toBe(before + 2)
    expect(hours(h.one.getSnapshot())).toEqual(["11"])
  })

  it("the same message twice is one signal", async () => {
    const h = await opened()
    const before = h.reads()
    const message = invalidate()
    h.transport.emit(CHANNEL, message)
    await advance(3_000)
    h.transport.emit(CHANNEL, message)
    await advance(3_000)
    expect(h.reads()).toBe(before + 1)
  })

  it.each([
    ["a result nobody watches", "view"],
    ["a hidden tab", "tab"],
  ])("%s reads when it is seen again", async (_name, what) => {
    const h = await opened()
    const before = h.reads()
    if (what === "view") h.unsubscribe()
    else h.core.suspend()
    h.transport.emit(CHANNEL, invalidate())
    await advance(3_000)
    expect(h.reads()).toBe(before)
    if (what === "view") watchResult(h.one)
    else h.core.resume()
    await settle()
    expect(h.reads()).toBe(before + 1)
  })

  it("a joined channel is one read", async () => {
    const h = await opened()
    const before = h.reads()
    h.transport.join(CHANNEL, false)
    await advance(10_000)
    expect(h.reads()).toBe(before + 1)
    h.transport.join(CHANNEL, true)
    await advance(10_000)
    expect(h.reads()).toBe(before + 2)
  })

  it("during a growth is one more read of the asked step, with every target", async () => {
    const h = await opened()
    const rowsOf = (hours: string) =>
      Array.from({ length: 300 }, (_, i) => ({
        ...movement(i + 1, hours),
        task: key(i + 1),
      }))
    h.fake.setRegisterRows(STOCK, "movements", rowsOf("1"))
    const handle = h.core.result(movements({ include: ["task"] }))
    const { seen } = watchResult(handle)
    await settle()
    // Другий вигляд того самого регістра лише додав би читань.
    h.unsubscribe()
    const targets = () => readsOf(h.fake, TASK).length
    const limits = () =>
      registerReads(h.fake, STOCK).map(({ register }) => register!.limit)
    const before = limits().length
    h.fake.hold = (read) => read.register !== undefined
    handle.grow()
    await settle()
    const growth = h.fake.take()
    const clock = h.fake.clock
    h.fake.setRegisterRows(STOCK, "movements", rowsOf("2"))
    h.transport.emit(CHANNEL, invalidate())
    seen.length = 0
    growth.answer(clock)
    await settle()
    expect(handle.getSnapshot().rows).toHaveLength(300)
    expect(new Set(hours(handle.getSnapshot()))).toEqual(new Set(["1"]))
    const from = targets()
    h.fake.hold = undefined
    await advance(3_000)
    h.fake.deliverAll()
    await settle()
    expect(limits().slice(before)).toEqual([401, 401])
    expect(new Set(hours(handle.getSnapshot()))).toEqual(new Set(["2"]))
    // Показане не меншає, хоч сигнал прийшов посеред росту.
    expect(seen.every(({ rows }) => rows.length >= 200)).toBe(true)
    expect(handle.getSnapshot().rows).toHaveLength(300)
    const asked = readsOf(h.fake, TASK)
      .slice(from)
      .flatMap(({ query }) => keysOf(query))
    expect(asked).toHaveLength(300)
  })

  it("a stale register is not read", async () => {
    const h = await opened()
    h.fake.registerHashes[stock.id] = "f".repeat(64)
    h.core.requestVersion()
    await settle()
    const before = h.reads()
    h.transport.emit(CHANNEL, invalidate())
    h.transport.join(CHANNEL, false)
    await advance(10_000)
    expect(h.reads()).toBe(before)
    // Вимоги, якої вже ніхто не прочитає, вигляд не має.
    const state = h.inspect
      .sync()
      .find(({ target }) => target.kind === "result" && target.object === STOCK)
    expect(state?.requirements).toEqual([])
  })
})

describe("a refused channel", () => {
  it.each([
    ["of the register takes only its rows", CHANNEL, [STOCK]],
    [
      "of the rights of a scope takes the rows of its kind",
      RIGHTS,
      [STOCK, HOURS],
    ],
  ])("%s, before any answer", async (_name, channel, lost) => {
    const h = await opened()
    h.fake.setRegisterRows(STOCK, "movements", [])
    h.fake.hold = (read) => read.register !== undefined
    h.seen.length = 0
    h.transport.fail({ kind: "auth", channel })
    expect(h.seen[0]).toMatchObject({ status: "loading", rows: [] })
    expect(hours(h.other.getSnapshot())).toEqual(
      lost.includes(HOURS) ? [] : ["3"]
    )
    expect(h.losses.map((x) => x.registers)).toEqual([new Set(lost)])
    await settle()
    expect(h.fake.pending).toHaveLength(lost.length)
    h.fake.deliverAll()
    await settle()
    expect(h.one.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
  })

  it("of the rights of a scope is one notification for a result that names a row of the scope", async () => {
    const h = await opened()
    seed(h.fake, 1, 1)
    h.fake.setRegisterRows(STOCK, "movements", [
      { ...movement(1, "10"), task: key(1) },
    ])
    const handle = h.core.result(movements({ include: ["task"] }))
    const { seen } = watchResult(handle)
    await settle()
    expect(handle.getSnapshot().rows[0]!.refs.task).toMatchObject({
      values: { title: "t1" },
    })
    seen.length = 0
    h.transport.fail({ kind: "auth", channel: RIGHTS })
    expect(seen).toMatchObject([{ status: "loading", rows: [] }])
  })

  it("drops the answer that was in flight over the refusal", async () => {
    const h = await opened()
    h.fake.hold = (read) => read.register !== undefined
    h.one.refresh()
    await settle()
    const old = h.fake.take()
    const clock = h.fake.clock
    h.fake.setRegisterRows(STOCK, "movements", [])
    h.transport.fail({ kind: "auth", channel: CHANNEL })
    h.seen.length = 0
    old.answer(clock)
    await settle()
    expect(h.seen.flatMap(hours)).toEqual([])
    expect(h.one.getSnapshot()).toMatchObject({ status: "loading", rows: [] })
  })

  it("of a result nobody watches takes its rows without a request", async () => {
    const h = await opened()
    h.unsubscribe()
    const before = h.reads()
    h.transport.fail({ kind: "auth", channel: CHANNEL })
    await settle()
    const [view] = resultViews(coreInternals(h.core).registry)
    expect(view!.result.register).toBe(STOCK)
    expect(view!.held).toBeUndefined()
    expect(h.reads()).toBe(before)
  })

  it.each([
    ["never held: no read right in the snapshot", CHANNEL],
    [
      "global: the rows wait for the snapshot",
      channelTopic({
        kind: "rights",
        scopeKindId: ZERO_UUID,
        scope: ZERO_UUID,
      }),
    ],
  ])("%s, takes no rows", async (_name, channel) => {
    const h = await opened({
      rights: rightsOf(readRow(S, { object: "hours" })),
    })
    expect(h.transport.subscribed().has(CHANNEL)).toBe(false)
    h.errors[0]!({ kind: "auth", channel })
    await settle()
    expect(h.losses).toEqual([])
    expect(hours(h.one.getSnapshot())).toEqual(["10"])
    expect(hours(h.other.getSnapshot())).toEqual(["3"])
  })
})
