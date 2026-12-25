import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { READ_OFFSET_MAX } from "simetra/model"
import { coreInternals } from "../core"
import { resultSnapshot, type ResultSpec } from "../result-view"
import { resultViews } from "../subsets"
import type { FakeRead } from "../testing/fake-source"
import { isPage } from "./core-support"
import {
  S,
  TASK,
  key,
  readsOf,
  registerReads,
  seed,
  settle,
  watch,
} from "./core-support"
import {
  STOCK,
  card,
  harness,
  hours,
  loseRows,
  movement,
  movements,
  named,
  rightsOf,
  stockRow,
  watchResult,
} from "./result-support"
import { grant } from "./rights-support"

/*
 * Сторінка й назви цілей вигляду результату (спека пакета команди §5.6).
 */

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

const rowsOf = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    ...movement(i + 1, String(i + 1)),
    task: key(i + 1),
  }))

async function opened(
  over: Partial<ResultSpec> = {},
  count = 5,
  options: Parameters<typeof harness>[0] = {}
) {
  const h = harness({ registers: [named], ...options })
  h.fake.setRegisterRows(STOCK, "movements", rowsOf(count))
  seed(h.fake, 1, 3)
  const handle = h.core.result(movements({ limit: 2, ...over }))
  const { seen, unsubscribe } = watchResult(handle)
  await settle()
  const reads = () => registerReads(h.fake, STOCK).length
  return { ...h, h, handle, seen, unsubscribe, reads }
}
const turn = async (step: () => void) => {
  step()
  await settle()
}
const ofRegister = (read: FakeRead) => read.register !== undefined

describe("a page of a result", () => {
  it("leaves the shown page until the next one comes", async () => {
    const { fake, handle, reads } = await opened()
    expect(handle.getSnapshot()).toMatchObject({
      ...{ offset: 0, hasNext: true, hasPrevious: false },
      atOffsetLimit: false,
    })
    expect(hours(handle.getSnapshot())).toEqual(["1", "2"])
    fake.hold = ofRegister
    await turn(() => handle.nextPage())
    expect(handle.getSnapshot()).toMatchObject({
      ...{ status: "refreshing", offset: 0 },
    })
    expect(hours(handle.getSnapshot())).toEqual(["1", "2"])
    fake.hold = undefined
    fake.take().answer()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({
      ...{ status: "ready", offset: 2, hasNext: true, hasPrevious: true },
    })
    expect(hours(handle.getSnapshot())).toEqual(["3", "4"])
    await turn(() => handle.nextPage())
    expect(handle.getSnapshot()).toMatchObject({ offset: 4, hasNext: false })
    const before = reads()
    await turn(() => handle.nextPage())
    expect(reads()).toBe(before)
    await turn(() => handle.previousPage())
    await turn(() => handle.previousPage())
    expect(hours(handle.getSnapshot())).toEqual(["1", "2"])
    await turn(() => handle.previousPage())
    expect(reads()).toBe(before + 2)
  })

  it("a full last page has no next one", async () => {
    const { handle } = await opened({}, 4)
    await turn(() => handle.nextPage())
    expect(hours(handle.getSnapshot())).toEqual(["3", "4"])
    expect(handle.getSnapshot().hasNext).toBe(false)
  })

  it("an answer the budget cut goes on from its last row", async () => {
    const { fake, handle } = await opened({ limit: 4 }, 5)
    fake.responseRows = 2
    await turn(() => handle.refresh())
    expect(hours(handle.getSnapshot())).toEqual(["1", "2"])
    expect(handle.getSnapshot().hasNext).toBe(true)
    await turn(() => handle.nextPage())
    expect(hours(handle.getSnapshot())).toEqual(["3", "4"])
    await turn(() => handle.nextPage())
    expect(hours(handle.getSnapshot())).toEqual(["5"])
    await turn(() => handle.previousPage())
    expect(hours(handle.getSnapshot())).toEqual(["3", "4"])
  })

  it("the interval reads the shown page", async () => {
    const { fake, handle } = await opened()
    await turn(() => handle.nextPage())
    fake.setRegisterRows(STOCK, "movements", [
      ...rowsOf(3),
      { ...movement(4, "40"), task: null },
    ])
    await advance(61_000)
    expect(hours(handle.getSnapshot())).toEqual(["3", "40"])
  })

  it("a refresh in flight does not come back over the page the user turned to", async () => {
    const { fake, handle, seen } = await opened()
    fake.hold = ofRegister
    await turn(() => handle.refresh())
    await turn(() => handle.nextPage())
    seen.length = 0
    fake.setRegisterRows(STOCK, "movements", rowsOf(5).reverse())
    fake.take().answer()
    await settle()
    expect(
      seen.flatMap(hours).every((x) => ["1", "2"].includes(String(x)))
    ).toBe(true)
    expect(fake.pending).toHaveLength(1)
    fake.take().answer()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", offset: 2 })
    expect(fake.pending).toHaveLength(0)
  })

  it("a page the user left before it came is never shown", async () => {
    const { fake, handle, seen } = await opened()
    const { rows } = handle.getSnapshot()
    fake.hold = ofRegister
    await turn(() => handle.nextPage())
    await turn(() => handle.previousPage())
    seen.length = 0
    fake.take().answer()
    await settle()
    expect(seen.every((x) => x.offset === 0 && x.rows === rows)).toBe(true)
    fake.take().answer()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", offset: 0 })
    expect(fake.pending).toHaveLength(0)
  })

  it("the rows stay the same objects while a read is in flight", async () => {
    const { fake, handle } = await opened()
    const { rows } = handle.getSnapshot()
    fake.hold = ofRegister
    await turn(() => handle.refresh())
    expect(handle.getSnapshot().status).toBe("refreshing")
    expect(handle.getSnapshot().rows).toBe(rows)
  })

  it("after a failed turn back the same step repeats it and the other one cancels it", async () => {
    const { fake, handle } = await opened({}, 7)
    await turn(() => handle.nextPage())
    await turn(() => handle.nextPage())
    expect(handle.getSnapshot().offset).toBe(4)
    const fail = async () => {
      fake.hold = ofRegister
      await turn(() => handle.previousPage())
      fake.take().fail("command.unavailable")
      await settle()
      fake.hold = undefined
      expect(handle.getSnapshot()).toMatchObject({ status: "error", offset: 4 })
    }
    await fail()
    await turn(() => handle.nextPage())
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", offset: 4 })
    await fail()
    await turn(() => handle.previousPage())
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", offset: 2 })
    await turn(() => handle.previousPage())
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", offset: 0 })
  })

  it("a refresh after a failed turn reads the page on the screen", async () => {
    const { fake, handle } = await opened()
    fake.hold = ofRegister
    await turn(() => handle.nextPage())
    fake.take().fail("command.unavailable")
    await settle()
    fake.hold = undefined
    await turn(() => handle.refresh())
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", offset: 0 })
    await turn(() => handle.nextPage())
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", offset: 2 })
    await turn(() => handle.previousPage())
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", offset: 0 })
  })

  it("a page that failed leaves the shown one, and the next try reads it", async () => {
    const { fake, handle } = await opened()
    fake.hold = ofRegister
    await turn(() => handle.nextPage())
    fake.take().fail("command.unavailable")
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "error", offset: 0 })
    expect(hours(handle.getSnapshot())).toEqual(["1", "2"])
    fake.hold = undefined
    await turn(() => handle.nextPage())
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", offset: 2 })
    await turn(() => handle.previousPage())
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", offset: 0 })
  })

  it.each([
    [0, { hasNext: true, atOffsetLimit: false }],
    [1, { hasNext: false, atOffsetLimit: true }],
  ])("the next offset %i past the limit", async (past, place) => {
    const { core } = await opened()
    const [view] = resultViews(coreInternals(core).registry)
    const held = {
      ...view!.held!,
      ...{ offset: READ_OFFSET_MAX - 2 + past, more: true },
    }
    expect(
      resultSnapshot({ ...view!, held }, false, () => undefined, undefined)
    ).toMatchObject(place)
  })

  it("a lost right goes back to the first page", async () => {
    const { h, core, fake, handle, seen } = await opened()
    await turn(() => handle.nextPage())
    fake.hold = ofRegister
    await turn(() => handle.nextPage())
    const old = fake.take()
    const clock = fake.clock
    seen.length = 0
    await loseRows(core, fake)
    expect(seen[0]).toMatchObject({ status: "loading", rows: [], offset: 0 })
    fake.setRegisterRows(STOCK, "movements", rowsOf(1))
    old.answer(clock)
    await settle()
    expect(seen.flatMap(hours)).toEqual([])
    fake.deliverAll()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({
      ...{ status: "ready", offset: 0, hasPrevious: false },
    })
    expect(hours(handle.getSnapshot())).toEqual(["1"])
    expect(h.inspect.violations()).toEqual([])
  })
})

describe("the names of the targets", () => {
  const titles = (h: {
    handle: Awaited<ReturnType<typeof opened>>["handle"]
  }) =>
    h.handle.getSnapshot().rows.map(({ refs }) => {
      const { task } = refs
      return task === null || task === undefined || !("values" in task)
        ? null
        : task.values.title
    })
  const withNames = (over: Partial<ResultSpec> = {}) =>
    opened({ include: ["task"], limit: 4, ...over })

  it("come with the rows; a target the user does not see is null", async () => {
    const h = await withNames()
    expect(titles(h)).toEqual(["t1", "t2", "t3", null])
    expect(h.inspect.violations()).toEqual([])
    const rows = h.handle.getSnapshot().rows
    // Чужий рядок того самого об'єкта вигляду не змінює.
    h.fake.insert(TASK, { ref: key(9), title: "t9", org: null })
    watch(h.core.view(card(9)))
    await settle()
    expect(h.handle.getSnapshot().rows).toBe(rows)
  })

  it("a value the catalog does not know names no target and asks for none", async () => {
    const h = harness({
      registers: [named],
      server: ({ server }) => ({
        run: server.run,
        read: async (items, options) => {
          const answer = await server.read(items, options)
          return {
            ...answer,
            items: answer.items.map((item) => {
              if (!item.ok || !("rows" in item.value)) return item
              // Колонки `task_id` у відповіді немає: клієнт значення не знає.
              const rows = item.value.rows.map((raw) => {
                const row = { ...(raw as Record<string, unknown>) }
                if ("recorder_type" in row) delete row.task_id
                return row
              })
              return { ...item, value: { ...item.value, rows } }
            }),
          }
        },
      }),
    })
    h.fake.setRegisterRows(STOCK, "movements", rowsOf(2))
    seed(h.fake, 1, 2)
    const handle = h.core.result(movements({ include: ["task"], limit: 2 }))
    watchResult(handle)
    await settle()
    const { rows, status } = handle.getSnapshot()
    expect(status).toBe("ready")
    expect(rows.map(({ values }) => values.task)).toEqual([
      undefined,
      undefined,
    ])
    expect(rows.map(({ refs }) => refs)).toEqual([
      { task: null },
      { task: null },
    ])
    expect(h.fake.requests).toHaveLength(1)
  })

  it("follow the row in the store without a read of the register", async () => {
    const h = await withNames()
    const before = h.reads()
    h.fake.edit(TASK, key(1), { title: "renamed" })
    watch(h.core.view(card(1)))
    await settle()
    await turn(() => h.core.view(card(1)).refresh())
    expect(titles(h)[0]).toBe("renamed")
    expect(h.reads()).toBe(before)
  })

  it("a hidden target is read again with one read of the register", async () => {
    const h = await withNames()
    const before = h.reads()
    h.core.commit((w) => {
      w.hide(TASK, [key(1)])
    }, h.core.token())
    expect(titles(h)[0]).toBeNull()
    await advance(1)
    expect(h.reads()).toBe(before + 1)
    expect(titles(h)[0]).toBe("t1")
  })

  it("a hidden target of a result nobody watches is read when it is opened", async () => {
    const h = await withNames()
    h.unsubscribe()
    const before = h.reads()
    h.core.commit((w) => {
      w.hide(TASK, [key(1)])
    }, h.core.token())
    await advance(1)
    expect(h.reads()).toBe(before)
    watchResult(h.handle)
    await settle()
    expect(h.reads()).toBe(before + 1)
  })

  describe.each([
    ["the page", ofRegister],
    ["the targets", (read: FakeRead) => read.object === TASK],
  ])("a target purged while %s still fly", (_name, inFlight) => {
    /** Рядок прибрано, його вже тримає інший вигляд, а людина його не бачить. */
    async function purged(watched: boolean) {
      const h = harness({ registers: [named] })
      h.fake.setRegisterRows(STOCK, "movements", rowsOf(1))
      seed(h.fake, 1, 1)
      h.core.requestRights()
      await settle()
      const handle = h.core.result(movements({ include: ["task"] }))
      const { seen, unsubscribe } = watchResult(handle)
      await settle()
      expect(titles({ handle })).toEqual(["t1"])
      h.fake.hold = inFlight
      await turn(() => handle.refresh())
      expect(h.fake.pending).toHaveLength(1)
      if (!watched) unsubscribe()
      // Нове читання сторінки чекає, доки рядок зникне для людини.
      h.fake.hold = ofRegister
      seen.length = 0
      h.core.commit((w) => {
        w.purge(TASK, { scope: S })
      }, h.core.token())
      const atOnce = [...seen]
      // Читання картки нижче мусить піти своїм запитом.
      await settle()
      return { ...h, h, handle, atOnce }
    }
    const heldElsewhere = async ({
      core,
      fake,
    }: ReturnType<typeof harness>) => {
      const card1 = core.view(card(1))
      watch(card1)
      await settle()
      expect(card1.getSnapshot().rows[0]?.state).toBe("synced")
      fake.remove(TASK, key(1))
      fake.hold = undefined
    }

    it("takes its name at once, leaves the rows and does not bring it back", async () => {
      const { h, core, fake, handle, atOnce } = await purged(true)
      expect(atOnce).toHaveLength(1)
      expect(hours(atOnce[0]!)).toEqual(["1"])
      expect(atOnce[0]!.rows[0]!.refs.task).toBeNull()
      // Читання після прибирання вже пішло, і другого не буде.
      const reads = registerReads(fake, STOCK).length
      expect(reads).toBe(3)
      await heldElsewhere(h)
      fake.deliverAll()
      await advance(1)
      expect(registerReads(fake, STOCK)).toHaveLength(reads)
      expect(handle.getSnapshot().status).toBe("ready")
      expect(hours(handle.getSnapshot())).toEqual(["1"])
      expect(titles({ handle })).toEqual([null])
      expect(coreInternals(core).registry.find(card(1))).toBeDefined()
      expect(h.inspect.violations()).toEqual([])
    })

    it("of a result nobody watches waits for it to be opened", async () => {
      const { h, fake, handle } = await purged(false)
      const before = registerReads(fake, STOCK).length
      await heldElsewhere(h)
      fake.deliverAll()
      await advance(1)
      expect(registerReads(fake, STOCK)).toHaveLength(before)
      watchResult(handle)
      await settle()
      expect(registerReads(fake, STOCK)).toHaveLength(before + 1)
      expect(titles({ handle })).toEqual([null])
    })
  })

  it("leave the store with the page, a lost right and the view", async () => {
    const h = await withNames({ limit: 2 })
    const held = () => [...coreInternals(h.core).objects.get(TASK)!.rows.keys()]
    expect(held().sort()).toEqual([key(1), key(2)])
    await turn(() => h.handle.nextPage())
    expect(held()).toEqual([key(3)])
    h.fake.hold = ofRegister
    grant(h.fake, rightsOf())
    h.core.requestRights()
    await settle()
    expect(held()).toEqual([])
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(held()).toHaveLength(2)
    h.unsubscribe()
    await advance(600_000)
    expect(held()).toEqual([])
    expect(h.inspect.violations()).toEqual([])
  })

  it.each([
    ["a replaced snapshot", false],
    ["the first snapshot", true],
  ])("%s while the targets still fly drops the page", async (_name, first) => {
    const h = harness({ registers: [named] })
    h.fake.setRegisterRows(STOCK, "movements", rowsOf(2))
    seed(h.fake, 1, 2)
    if (first) h.fake.rightsError = { code: "command.unavailable" }
    h.core.requestRights()
    await settle()
    expect(h.core.rights() === undefined).toBe(first)
    h.fake.hold = (read) => read.object === TASK
    const handle = h.core.result(movements({ include: ["task"], limit: 2 }))
    const { seen } = watchResult(handle)
    await settle()
    // Сторінка відповіла, летять лише цілі.
    expect(registerReads(h.fake, STOCK)).toHaveLength(1)
    expect(h.fake.pending).toHaveLength(1)
    const targets = h.fake.take()
    h.fake.rightsError = undefined
    await loseRows(h.core, h.fake)
    // Втрату свого права політ не чекає: нове читання вже пішло.
    expect(registerReads(h.fake, STOCK)).toHaveLength(first ? 1 : 2)
    seen.length = 0
    targets.answer()
    await settle()
    expect(seen.flatMap(hours)).toEqual([])
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
    expect(registerReads(h.fake, STOCK)).toHaveLength(2)
    expect(h.inspect.violations()).toEqual([])
  })

  it("a register marked stale while the targets still fly shows no page", async () => {
    const h = harness({ registers: [named] })
    h.fake.setRegisterRows(STOCK, "movements", rowsOf(2))
    seed(h.fake, 1, 2)
    h.fake.hold = (read) => read.object === TASK
    const handle = h.core.result(movements({ include: ["task"], limit: 2 }))
    const { seen } = watchResult(handle)
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    h.fake.registerHashes[named.id] = "f".repeat(64)
    h.core.requestVersion()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ isStale: true, rows: [] })
    seen.length = 0
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    const [view] = resultViews(coreInternals(h.core).registry)
    expect(view!.held).toBeUndefined()
    expect(seen.flatMap(hours)).toEqual([])
    expect(handle.getSnapshot()).toMatchObject({ isStale: true, rows: [] })
    expect(h.inspect.violations()).toEqual([])
  })

  it("a listener that opens the form while room is made for it gets the same view", async () => {
    const h = harness({ registers: [named], limits: { viewsMax: 2 } })
    h.fake.setRegisterRows(STOCK, "movements", rowsOf(2))
    const form = movements({ include: ["task"], limit: 2 })
    const first = h.core.result(movements({ include: ["task"], limit: 1 }))
    let opens = false
    first.subscribe(() => {
      if (opens) h.core.result(form).subscribe(() => {})
      opens = false
    })
    await settle()
    // Рядок цілі тримає лише картка, а вигляд його показує.
    seed(h.fake, 1, 1)
    const { unsubscribe } = watch(h.core.view(card(1)))
    await settle()
    expect(titles({ handle: first })).toEqual(["t1"])
    unsubscribe()
    const before = registerReads(h.fake, STOCK).length
    opens = true
    watchResult(h.core.result(form))
    expect(opens).toBe(false)
    await settle()
    expect(registerReads(h.fake, STOCK)).toHaveLength(before + 1)
    expect(h.inspect.violations()).toEqual([])
  })

  it("of the request that brought the first snapshot stay with their page", async () => {
    const h = harness({ registers: [named] })
    h.fake.setRegisterRows(STOCK, "movements", rowsOf(2))
    seed(h.fake, 1, 2)
    const handle = h.core.result(movements({ include: ["task"], limit: 2 }))
    watchResult(handle)
    await settle()
    expect(titles({ handle })).toEqual(["t1", "t2"])
    expect(registerReads(h.fake, STOCK)).toHaveLength(1)
    expect(readsOf(h.fake, TASK).filter(isPage)).toHaveLength(0)
  })

  it.each([
    ["a pair", "recorder"],
    ["no reference", "hours"],
    ["an unknown field", "nothing"],
  ])("include of %s is refused before a read", async (_name, attribute) => {
    const h = harness({ registers: [named] })
    grant(h.fake, rightsOf(stockRow()))
    expect(() =>
      h.core.result(movements({ include: [attribute] }))
    ).toThrowError(expect.objectContaining({ code: "data.include-not-ref" }))
    await settle()
    expect(registerReads(h.fake, STOCK)).toHaveLength(0)
  })
})
