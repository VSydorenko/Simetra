import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { coreInternals } from "../core"
import type { RightsLoss } from "../rights-loss"
import { resultViews } from "../subsets"
import { ORG, S, registerReads, settle, watch } from "./core-support"
import {
  STOCK,
  card,
  expectDuty,
  harness,
  hours,
  loseRows,
  movement,
  movements,
  rightsOf,
  stockRow,
  watchResult,
} from "./result-support"
import { T, grant, orgRoot, readRow, snapshotOf } from "./rights-support"

/*
 * Втрата права на регістр (`rights-loss.ts`): прочитане до неї зникає в тому
 * самому сповіщенні, до будь-якого запиту.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

type H = ReturnType<typeof harness>
const reads = (h: H) => registerReads(h.fake, STOCK).length
const views = (h: H) => resultViews(coreInternals(h.core).registry)
const heldRows = (h: H) => views(h).flatMap((s) => s.held?.rows ?? [])

/** Слухач події без вигляду: так її чує звіт. */
function listen(h: H) {
  const losses: RightsLoss[] = []
  h.core.rightsLosses.subscribe((loss) => losses.push(loss))
  return losses
}

async function opened(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options)
  const handle = h.core.result(movements())
  const { seen, unsubscribe } = watchResult(handle)
  await settle()
  expect(hours(handle.getSnapshot())).toEqual(["10"])
  return { h, core: h.core, fake: h.fake, handle, seen, unsubscribe }
}

describe("a replaced rights snapshot", () => {
  it("hides the rows of a visible result before the new read answers", async () => {
    const { h, core, fake, handle, seen } = await opened()
    seen.length = 0
    fake.hold = (read) => read.register !== undefined
    await loseRows(core, fake)
    // Перше ж сповіщення — вже без рядків, а читання одне й ще летить.
    expect(seen[0]).toMatchObject({ status: "loading", rows: [] })
    expect(handle.getSnapshot()).toMatchObject({ status: "loading", rows: [] })
    expect(fake.pending).toHaveLength(1)
    expect(reads(h)).toBe(2)
    fake.take().answer()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
    expect(reads(h)).toBe(2)
  })

  it("on a hidden tab hides the rows without a request; the read waits for the tab", async () => {
    const { h, core, fake, handle, seen } = await opened()
    core.suspend()
    seen.length = 0
    await loseRows(core, fake)
    expect(seen.at(-1)?.rows).toEqual([])
    expect(heldRows(h)).toEqual([])
    expect(reads(h)).toBe(1)
    core.resume()
    await settle()
    expect(reads(h)).toBe(2)
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
  })

  it("clears a result nobody watches without a request, and reads it when it is opened", async () => {
    const { h, core, fake, handle, unsubscribe } = await opened()
    unsubscribe()
    const losses = listen(h)
    await loseRows(core, fake)
    expect(losses).toHaveLength(1)
    expect(views(h)).toHaveLength(1)
    expect(heldRows(h)).toEqual([])
    expect(views(h)[0]!.snapshot).toBeUndefined()
    expect(reads(h)).toBe(1)
    watchResult(handle)
    await settle()
    expect(reads(h)).toBe(2)
  })

  it("drops the answer in flight and reads once more", async () => {
    const { h, core, fake, handle, seen } = await opened()
    fake.hold = (read) => read.register !== undefined
    fake.setRegisterRows(STOCK, "movements", [movement(1, "99")])
    handle.refresh()
    await settle()
    const old = fake.take()
    const before = fake.clock
    seen.length = 0
    await loseRows(core, fake)
    expect(fake.pending).toHaveLength(1)
    old.answer(before)
    await settle()
    expect(seen.flatMap(hours)).toEqual([])
    fake.take().answer()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
    expect(reads(h)).toBe(3)
  })

  it("during the first load leaves exactly one new read and no eternal loading", async () => {
    const h = harness()
    await grantFirst(h)
    h.fake.hold = (read) => read.register !== undefined
    const handle = h.core.result(movements())
    watchResult(handle)
    await settle()
    const old = h.fake.take()
    const before = h.fake.clock
    await loseRows(h.core, h.fake)
    expectDuty(h)
    expect(reads(h)).toBe(2)
    old.answer(before)
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "loading", rows: [] })
    h.fake.take().answer()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
  })

  it("a failure of the next read shows an error without rows", async () => {
    const { h, core, fake, handle } = await opened()
    fake.hold = (read) => read.register !== undefined
    await loseRows(core, fake)
    fake.take().fail("command.unavailable")
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "error", rows: [] })
    expectDuty(h)
  })

  it("ends the pause of a failure: the view reads at once", async () => {
    const { h, core, fake, handle } = await opened()
    fake.hold = (read) => read.register !== undefined
    handle.refresh()
    await settle()
    fake.take().fail("command.unavailable")
    await settle()
    fake.hold = undefined
    const before = reads(h)
    await loseRows(core, fake)
    expect(reads(h)).toBe(before + 1)
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
  })

  it("a failure of the read before the loss is no error of the view", async () => {
    const { core, fake, handle } = await opened()
    fake.hold = (read) => read.register !== undefined
    handle.refresh()
    await settle()
    const old = fake.take()
    core.suspend()
    await loseRows(core, fake)
    expect(fake.pending).toHaveLength(0)
    old.fail("command.unavailable")
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "loading", rows: [] })
    expect(handle.getSnapshot().error).toBeUndefined()
  })

  it("the end of a pause before the loss leaves the pause of the new read", async () => {
    const [A, B] = ["a".repeat(64), "b".repeat(64)]
    const { h, core, fake, handle } = await opened({ epoch: A })
    fake.epoch = B
    handle.refresh()
    await settle()
    fake.epoch = A
    handle.refresh()
    await settle()
    const first = views(h)[0]!.targetState.retryAt!
    await loseRows(core, fake)
    // Нове читання теж відкинуто, і його пауза довша.
    const second = views(h)[0]!.targetState.retryAt!
    expect(second).toBeGreaterThan(first)
    await vi.advanceTimersByTimeAsync(first - Date.now() + 1)
    expect(views(h)[0]!.targetState.retryAt).toBe(second)
  })

  it.each([
    ["a visible result", false],
    ["a result opened after the loss", true],
  ])(
    "past the discard limit ends in an error, not in loading: %s",
    async (_name, late) => {
      const [A, B] = ["a".repeat(64), "b".repeat(64)]
      const { h, core, fake, handle, unsubscribe } = await opened({ epoch: A })
      fake.epoch = B
      handle.refresh()
      await settle()
      fake.epoch = A
      handle.refresh()
      await vi.advanceTimersByTimeAsync(30 * 60_000)
      await settle()
      expect(handle.getSnapshot()).toMatchObject({
        status: "error",
        error: { code: "command.unavailable" },
      })
      if (late) unsubscribe()
      await loseRows(core, fake)
      expect(heldRows(h)).toEqual([])
      if (late) {
        expect(views(h)).toHaveLength(1)
        watchResult(handle)
        await settle()
      }
      expect(handle.getSnapshot()).toMatchObject({
        status: "error",
        error: { code: "command.unavailable" },
        rows: [],
      })
    }
  )

  it("lost on a hidden tab, the discard limit after it: the return shows an error", async () => {
    const [A, B] = ["a".repeat(64), "b".repeat(64)]
    const { h, core, fake, handle } = await opened({ epoch: A })
    watch(core.view(card(1)))
    await settle()
    fake.epoch = B
    handle.refresh()
    await settle()
    core.suspend()
    await loseRows(core, fake)
    fake.epoch = A
    core.view(card(1)).refresh()
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(coreInternals(core).source.settledPastBound()).toBe(true)
    expect(handle.getSnapshot().status).toBe("loading")
    const before = reads(h)
    core.resume()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({
      status: "error",
      error: { code: "command.unavailable" },
      rows: [],
    })
    expect(reads(h)).toBe(before)
  })

  it("in the pause of a discarded answer starts one read, and the pause starts none", async () => {
    const [A, B] = ["a".repeat(64), "b".repeat(64)]
    const { h, core, fake, handle } = await opened({ epoch: A })
    fake.epoch = B
    handle.refresh()
    await settle()
    fake.epoch = A
    handle.refresh()
    await settle()
    const before = reads(h)
    fake.epoch = B
    await loseRows(core, fake)
    expect(reads(h)).toBe(before + 1)
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(reads(h)).toBe(before + 1)
  })

  it("is a loss of every register though the change is about no register", async () => {
    const { h, core, fake, handle } = await opened()
    const losses = listen(h)
    // Регістр і об'єкти каталогу ті самі: змінився рядок іншого об'єкта.
    grant(fake, rightsOf(stockRow(), readRow(S, { object: "report" })))
    core.requestRights()
    await settle()
    expect(losses).toEqual([
      { registers: "all", since: expect.any(Number) as number },
    ])
    expect(hours(handle.getSnapshot())).toEqual(["10"])
    expect(reads(h)).toBe(2)
  })

  it("a stale register does not go back to loading", async () => {
    const { h, core, fake, handle } = await opened()
    fake.registerHashes[fake.index.registerByRef.get(STOCK)!.id] = "f".repeat(
      64
    )
    core.requestVersion()
    await settle()
    const stale = { status: "ready", isStale: true, rows: [] }
    expect(handle.getSnapshot()).toMatchObject(stale)
    // Втрата права такий вигляд минає, тож рядків у ньому вже не мусить бути.
    expect(views(h)).toHaveLength(1)
    expect(heldRows(h)).toEqual([])
    const before = reads(h)
    await loseRows(core, fake)
    expect(handle.getSnapshot()).toMatchObject(stale)
    expect(reads(h)).toBe(before)
  })

  it("a confirmed snapshot is no loss", async () => {
    const { h, core } = await opened()
    const losses = listen(h)
    core.requestRights()
    await settle()
    expect(losses).toEqual([])
    expect(reads(h)).toBe(1)
  })
})

/** Перший знімок окремим запитом, до будь-якого вигляду. */
async function grantFirst(h: H) {
  h.core.requestRights()
  await settle()
  expect(h.core.rights()).toBeDefined()
}

describe("the first rights snapshot", () => {
  /** Знімок утримано: читання йде без нього. */
  async function before(options: { answered: boolean }) {
    const h = harness()
    h.fake.rightsError = { code: "command.unavailable" }
    // Перша частина `rights` збійнула своїм запитом: далі читання йде без неї.
    h.core.requestRights()
    await settle()
    h.fake.hold = (read) => read.register !== undefined
    const handle = h.core.result(movements())
    const { seen } = watchResult(handle)
    await settle()
    const read = h.fake.take()
    if (options.answered) {
      read.answer()
      await settle()
      expect(hours(handle.getSnapshot())).toEqual(["10"])
    }
    h.fake.rightsError = undefined
    expect(h.core.rights()).toBeUndefined()
    return { h, handle, read, seen }
  }

  it("keeps the answer of its own request: one read opens the view", async () => {
    const { h } = await opened()
    expect(h.core.rights()).toBeDefined()
    expect(reads(h)).toBe(1)
  })

  it("clears a result another request read before it", async () => {
    const { h, handle, seen } = await before({ answered: true })
    seen.length = 0
    await loseRows(h.core, h.fake)
    expect(seen[0]?.rows).toEqual([])
    expect(heldRows(h)).toEqual([])
    h.fake.take().answer()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
  })

  it("clears the shown rows while their refresh is still in flight", async () => {
    const { h, handle, seen } = await before({ answered: true })
    handle.refresh()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    seen.length = 0
    await loseRows(h.core, h.fake)
    expect(h.fake.pending).toHaveLength(1)
    expect(seen[0]?.rows).toEqual([])
    expect(heldRows(h)).toEqual([])
    h.fake.hold = undefined
    h.fake.take().answer()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
  })

  it("that comes with a hydrated page is a loss for a consumer that listened before", async () => {
    const server = harness()
    await grantFirst(server)
    const h = harness()
    const losses = listen(h)
    const { lost } = h.core.rightsLosses
    const start = coreInternals(h.core).epochs.now()
    h.core.hydrate(server.core.dehydrate())
    expect(h.core.rights()).toBeDefined()
    expect(losses.map((x) => x.registers)).toEqual(["all"])
    expect(lost(STOCK, start, 1)).toBe(true)
    expect(lost(STOCK, losses[0]!.since, 1)).toBe(false)
  })

  it("ends the pause of a read that failed before it", async () => {
    const { h, handle, read } = await before({ answered: false })
    read.fail("command.unavailable")
    await settle()
    expect(handle.getSnapshot().status).toBe("error")
    h.fake.hold = undefined
    await grantFirst(h)
    expect(hours(handle.getSnapshot())).toEqual(["10"])
    expect(reads(h)).toBe(2)
  })

  it("drops an answer of another request that comes after it, only in its own view", async () => {
    const { h, handle, read, seen } = await before({ answered: false })
    const clock = h.fake.clock
    await loseRows(h.core, h.fake)
    // Інший вигляд того самого регістра прочитано вже після знімка.
    h.fake.setRegisterRows(STOCK, "movements", [movement(2, "5")])
    h.fake.hold = undefined
    const other = h.core.result(
      movements({ orderBy: [{ attribute: "hours", direction: "asc" }] })
    )
    watchResult(other)
    await settle()
    expect(hours(other.getSnapshot())).toEqual(["5"])
    const already = reads(h)
    seen.length = 0
    read.answer(clock)
    await settle()
    expect(seen.flatMap(hours)).not.toContain("10")
    expect(hours(handle.getSnapshot())).toEqual(["5"])
    expect(hours(other.getSnapshot())).toEqual(["5"])
    expect(reads(h)).toBe(already + 1)
  })

  it("a consumer without a view judges its own answers", async () => {
    const h = harness()
    const losses = listen(h)
    const requests: number[] = []
    h.inspect.watchReads(({ request }) => requests.push(request))
    const { lost } = h.core.rightsLosses
    const start = coreInternals(h.core).epochs.now()
    // До знімка втрати ще немає: показане прибере подія.
    expect(lost(STOCK, start, 7)).toBe(false)
    await grantFirst(h)
    expect(losses).toEqual([
      { registers: "all", since: expect.any(Number) as number },
    ])
    expect(requests).toHaveLength(1)
    const own = requests[0]!
    // Відповідь, що летіла до знімка іншим запитом, — і без номера запиту.
    expect(lost(STOCK, start, own + 1)).toBe(true)
    expect(lost(STOCK, start, own)).toBe(false)
    expect(lost(STOCK, start)).toBe(true)
    expect(lost(STOCK, losses[0]!.since, own + 1)).toBe(false)
    expect(reads(h)).toBe(0)
  })
})

describe("the exception of a created root", () => {
  it("its lift by a confirmed snapshot is a loss too", async () => {
    const h = harness({ objects: [orgRoot], epoch: "e".repeat(64) })
    grant(
      h.fake,
      snapshotOf([readRow(S), readRow(S, { object: "organization" })], [S, T])
    )
    await grantFirst(h)
    const handle = h.core.result(movements())
    watchResult(handle)
    await settle()
    const losses = listen(h)
    h.fake.holdRights = true
    const created = await h.core.create(ORG, {}).settled
    expect(created.ok).toBe(true)
    await settle()
    expect(losses).toEqual([])
    const before = reads(h)
    const version = h.core.rights()?.rightsVersion
    h.fake.releaseRights()
    await settle()
    expect(h.core.rights()?.rightsVersion).toBe(version)
    expect(losses.map((x) => x.registers)).toEqual(["all"])
    expect(reads(h)).toBe(before + 1)
  })
})

it("a listener without a view keeps the snapshot fresh until it leaves", async () => {
  const h = harness()
  await grantFirst(h)
  const before = h.fake.rightsReads.length
  const leave = h.core.rightsLosses.subscribe(() => {})
  await vi.advanceTimersByTimeAsync(61_000)
  expect(h.fake.rightsReads.length).toBe(before + 1)
  leave()
  await vi.advanceTimersByTimeAsync(300_000)
  expect(h.fake.rightsReads.length).toBe(before + 1)
})

it("a consumer without a view asks for the first snapshot itself", async () => {
  const h = harness()
  const losses = listen(h)
  await vi.advanceTimersByTimeAsync(1)
  await settle()
  expect(h.core.rights()).toBeDefined()
  expect(losses).toHaveLength(1)
})

it("a closed core is a loss: nothing of its session may be shown", async () => {
  const h = harness()
  await grantFirst(h)
  const losses = listen(h)
  const { lost } = h.core.rightsLosses
  const now = coreInternals(h.core).epochs.now()
  expect(lost(STOCK, now, 1)).toBe(false)
  h.core.close("session-changed")
  expect(losses).toEqual([{ registers: "all", since: Infinity }])
  expect(lost(STOCK, now, 1)).toBe(true)
})

it("two subscriptions of one listener are two consumers", async () => {
  const h = harness()
  await grantFirst(h)
  const heard = vi.fn()
  const leave = h.core.rightsLosses.subscribe(heard)
  h.core.rightsLosses.subscribe(heard)
  leave()
  await loseRows(h.core, h.fake)
  expect(heard).toHaveBeenCalledTimes(1)
})

it("a listener that fails does not stop the others", async () => {
  const { h, core, fake } = await opened()
  h.core.rightsLosses.subscribe(() => {
    throw new Error("listener")
  })
  const losses = listen(h)
  await loseRows(core, fake)
  expect(losses).toHaveLength(1)
  expect(h.log.map((x) => x.kind)).toContain("listener-failed")
})

it("a view of an object with the same rights is not read again", async () => {
  const { h, core, fake } = await opened()
  watch(core.view(card(1)))
  await settle()
  const parts = fake.log.length
  await loseRows(core, fake)
  expect(fake.log.length - parts).toBe(1)
  expect(reads(h)).toBe(2)
})
