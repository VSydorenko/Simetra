import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { coreInternals } from "../core"
import type { ResultSpec } from "../result-view"
import { resultViews } from "../subsets"
import type { FakeRead, FakeSource } from "../testing/fake-source"
import type { Values } from "../types"
import {
  S,
  TASK,
  isPage,
  key,
  keysOf,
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
 * Ріст і назви цілей вигляду результату
 * (`docs/adr/0185-result-view-replaced-whole.md`). Числа кроків тут —
 * літерали: це контракт із людиною, а не константа коду.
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
  count = 3,
  options: Parameters<typeof harness>[0] = {},
  tasks = 3
) {
  const h = harness({ registers: [named], ...options })
  h.fake.setRegisterRows(STOCK, "movements", rowsOf(count))
  seed(h.fake, 1, tasks)
  const handle = h.core.result(movements(over))
  const { seen, unsubscribe } = watchResult(handle)
  await settle()
  const reads = () => registerReads(h.fake, STOCK).length
  return { ...h, h, handle, seen, unsubscribe, reads }
}
type Opened = Awaited<ReturnType<typeof opened>>

const act = async (step: () => void) => {
  step()
  await settle()
}
const ofRegister = (read: FakeRead) => read.register !== undefined
const limitsOf = (fake: FakeSource) =>
  registerReads(fake, STOCK).map(({ register }) => register!.limit)
const shownOf = ({ handle }: Pick<Opened, "handle">) => {
  const { status, rows, hasMore, atLimit } = handle.getSnapshot()
  return { status, count: rows.length, hasMore, atLimit }
}
/** Ті самі рядки з іншим значенням: видно, чия відповідь на екрані. */
const revalued = (count: number, value: string): Values[] =>
  rowsOf(count).map((row) => ({ ...row, hours: value }))

describe("a result grows", () => {
  it.each<[number, number, boolean, boolean, number[]]>([
    [199, 199, false, false, [201]],
    [200, 200, false, false, [201]],
    [201, 201, false, false, [201, 401]],
    [400, 400, false, false, [201, 401]],
    [401, 401, false, false, [201, 401, 801]],
    [1_600, 1_600, false, false, [201, 401, 801, 1_601]],
    [1_999, 1_999, false, false, [201, 401, 801, 1_601, 2_000]],
    [2_000, 2_000, false, true, [201, 401, 801, 1_601, 2_000]],
    [2_001, 2_000, false, true, [201, 401, 801, 1_601, 2_000]],
  ])(
    "a register of %i rows shows %i at the end",
    async (count, shown, hasMore, atLimit, limits) => {
      const h = await opened({}, count)
      for (let i = 1; i < limits.length; i++) {
        // До останнього кроку показано повний крок, і далі щось є.
        expect(shownOf(h)).toEqual({
          status: "ready",
          count: limits[i - 1]! - 1,
          hasMore: true,
          atLimit: false,
        })
        await act(() => h.handle.grow())
      }
      const end = { status: "ready", count: shown, hasMore, atLimit }
      expect(shownOf(h)).toEqual(end)
      await act(() => h.handle.grow())
      expect(shownOf(h)).toEqual(end)
      expect(limitsOf(h.fake)).toEqual(limits)
    }
  )

  it.each([
    ["in the middle of a step", 405, [201, 401, 801]],
    ["exactly at a step", 400, [201, 401]],
  ])(
    "an answer the budget cut %s is the limit: a larger one brings the same rows",
    async (_name, budget, limits) => {
      const h = await opened({}, 1_000)
      h.fake.responseRows = budget
      for (let i = 1; i < limits.length; i++) await act(() => h.handle.grow())
      const end = {
        ...{ status: "ready", count: budget },
        ...{ hasMore: false, atLimit: true },
      }
      expect(shownOf(h)).toEqual(end)
      await act(() => h.handle.grow())
      expect(shownOf(h)).toEqual(end)
      expect(limitsOf(h.fake)).toEqual(limits)
    }
  )

  it("a larger read of the user leaves the rows confirmed", async () => {
    const h = await opened({}, 300)
    h.seen.length = 0
    await act(() => h.handle.grow())
    expect(h.seen.map((x) => [x.status, x.isUnconfirmed])).toEqual([
      ["refreshing", false],
      ["ready", false],
    ])
    expect(h.handle.getSnapshot().rows).toHaveLength(300)
  })

  it("an answer the budget did not cut the next time lifts the limit", async () => {
    const h = await opened({}, 1_000)
    h.fake.responseRows = 150
    await act(() => h.handle.refresh())
    expect(shownOf(h)).toMatchObject({
      ...{ count: 150, hasMore: false, atLimit: true },
    })
    h.fake.responseRows = Infinity
    await act(() => h.handle.refresh())
    expect(shownOf(h)).toEqual({
      ...{ status: "ready", count: 200, hasMore: true, atLimit: false },
    })
    expect(limitsOf(h.fake)).toEqual([201, 201, 201])
  })

  it("leaves the shown rows until the answer comes, and asks once", async () => {
    const h = await opened({}, 1_000)
    const { fake, handle } = h
    const { rows } = handle.getSnapshot()
    fake.hold = ofRegister
    await act(() => handle.grow())
    await act(() => handle.grow())
    expect(shownOf(h)).toMatchObject({ status: "refreshing", hasMore: true })
    expect(handle.getSnapshot().rows).toBe(rows)
    fake.hold = undefined
    fake.take().answer()
    await settle()
    expect(shownOf(h)).toMatchObject({ status: "ready", count: 400 })
    expect(limitsOf(fake)).toEqual([201, 401])
  })

  it("rows that did not change stay the same objects", async () => {
    const { fake, handle } = await opened({ include: ["task"] }, 300)
    const { rows } = handle.getSnapshot()
    await act(() => handle.grow())
    const grown = handle.getSnapshot().rows
    expect(grown).toHaveLength(300)
    expect(rows.every((row, i) => row === grown[i])).toBe(true)
    const next = rowsOf(300)
    next[1] = { ...next[1]!, hours: "70" }
    fake.setRegisterRows(STOCK, "movements", next)
    await act(() => handle.refresh())
    const again = handle.getSnapshot().rows
    expect(again.flatMap((row, i) => (row === grown[i] ? [] : [i]))).toEqual([
      1,
    ])
    expect(again[1]!.values.hours).toBe("70")
  })

  it.each([
    ["a refresh", (h: Opened) => act(() => h.handle.refresh())],
    ["the interval", () => advance(61_000)],
  ])("%s reads as many rows as are shown", async (_name, again) => {
    const h = await opened({}, 1_000)
    await act(() => h.handle.grow())
    h.fake.setRegisterRows(STOCK, "movements", revalued(1_000, "5000"))
    h.seen.length = 0
    await again(h)
    expect(limitsOf(h.fake)).toEqual([201, 401, 401])
    expect(shownOf(h)).toMatchObject({ count: 400, hasMore: true })
    expect(new Set(hours(h.handle.getSnapshot()))).toEqual(new Set(["5000"]))
    expect(h.seen.every(({ rows }) => rows.length === 400)).toBe(true)
  })

  it("fewer rows on the server leave the step as it was", async () => {
    const h = await opened({}, 1_000)
    await act(() => h.handle.grow())
    h.fake.setRegisterRows(STOCK, "movements", rowsOf(150))
    await act(() => h.handle.refresh())
    expect(shownOf(h)).toMatchObject({ count: 150, hasMore: false })
    h.fake.setRegisterRows(STOCK, "movements", rowsOf(1_000))
    await act(() => h.handle.refresh())
    expect(shownOf(h)).toMatchObject({ count: 400, hasMore: true })
  })

  it("a read of the old step in flight does not come back over the asked one", async () => {
    const h = await opened({}, 1_000)
    const { fake, handle, seen } = h
    fake.hold = ofRegister
    await act(() => handle.refresh())
    await act(() => handle.grow())
    seen.length = 0
    fake.setRegisterRows(STOCK, "movements", revalued(1_000, "5000"))
    fake.take().answer()
    await settle()
    expect(seen.flatMap(hours)).not.toContain("5000")
    expect(fake.pending).toHaveLength(1)
    fake.take().answer()
    await settle()
    expect(shownOf(h)).toMatchObject({ status: "ready", count: 400 })
    expect(fake.pending).toHaveLength(0)
    expect(limitsOf(fake)).toEqual([201, 201, 401])
  })

  describe("that failed", () => {
    async function failed() {
      const h = await opened({}, 1_000)
      h.fake.hold = ofRegister
      await act(() => h.handle.grow())
      h.fake.take().fail("command.unavailable")
      await settle()
      h.fake.hold = undefined
      expect(h.handle.getSnapshot()).toMatchObject({
        ...{ status: "error", hasMore: true, atLimit: false },
        error: { code: "command.unavailable" },
      })
      expect(h.handle.getSnapshot().rows).toHaveLength(200)
      return h
    }

    it.each([
      ["the next try", (h: Opened) => act(() => h.handle.grow())],
      ["a refresh", (h: Opened) => act(() => h.handle.refresh())],
      ["the end of the pause", () => advance(61_000)],
    ])("%s reads the same step", async (_name, again) => {
      const h = await failed()
      await again(h)
      const limits = limitsOf(h.fake)
      expect(limits.slice(0, 3)).toEqual([201, 401, 401])
      // Далі інтервал читає той самий крок.
      expect(new Set(limits.slice(3))).not.toContain(201)
      expect(shownOf(h)).toEqual({
        ...{ status: "ready", count: 400, hasMore: true, atLimit: false },
      })
      expect(h.handle.getSnapshot().error).toBeUndefined()
    })
  })

  describe("and the rows go away", () => {
    it("a lost right: back to the first step, the growth in flight writes nothing", async () => {
      const h = await opened({}, 1_000)
      const { core, fake, handle, seen } = h
      await act(() => handle.grow())
      fake.hold = ofRegister
      await act(() => handle.grow())
      const old = fake.take()
      const clock = fake.clock
      seen.length = 0
      await loseRows(core, fake)
      expect(seen[0]).toMatchObject({
        ...{ status: "loading", rows: [], hasMore: false, atLimit: false },
      })
      old.answer(clock)
      await settle()
      expect(seen.flatMap(hours)).toEqual([])
      fake.setRegisterRows(STOCK, "movements", rowsOf(1_000))
      fake.deliverAll()
      await settle()
      expect(limitsOf(fake)).toEqual([201, 401, 801, 201])
      expect(shownOf(h)).toMatchObject({ count: 200, hasMore: true })
      expect(h.inspect.violations()).toEqual([])
    })

    it("the first rights snapshot: the rows it does not prove, back to the first step", async () => {
      const h = harness({ registers: [named] })
      h.fake.setRegisterRows(STOCK, "movements", rowsOf(1_000))
      h.fake.rightsError = { code: "command.unavailable" }
      const handle = h.core.result(movements())
      const { seen } = watchResult(handle)
      await settle()
      expect(h.core.rights()).toBeUndefined()
      expect(handle.getSnapshot().rows).toHaveLength(200)
      h.fake.hold = ofRegister
      await act(() => handle.grow())
      const old = h.fake.take()
      const clock = h.fake.clock
      h.fake.rightsError = undefined
      seen.length = 0
      await act(() => h.core.requestRights())
      expect(h.core.rights()).toBeDefined()
      expect(seen[0]).toMatchObject({ status: "loading", rows: [] })
      h.fake.setRegisterRows(STOCK, "movements", revalued(1_000, "5000"))
      h.fake.hold = undefined
      old.answer(clock)
      await settle()
      expect(seen.flatMap(hours)).not.toContain("1")
      expect(limitsOf(h.fake)).toEqual([201, 401, 201])
      expect(shownOf({ handle })).toMatchObject({ count: 200, hasMore: true })
      expect(h.inspect.violations()).toEqual([])
    })

    it("a stale register: no rows, and the growth in flight writes nothing", async () => {
      const h = await opened({}, 1_000)
      const { core, fake, handle, seen } = h
      fake.hold = ofRegister
      await act(() => handle.grow())
      fake.registerHashes[named.id] = "f".repeat(64)
      await act(() => core.requestVersion())
      expect(handle.getSnapshot()).toMatchObject({ isStale: true, rows: [] })
      seen.length = 0
      fake.hold = undefined
      fake.deliverAll()
      await settle()
      expect(seen.flatMap(hours)).toEqual([])
      const [view] = resultViews(coreInternals(core).registry)
      expect(view).toMatchObject({ held: undefined, step: 200 })
      const before = h.reads()
      await act(() => handle.grow())
      expect(h.reads()).toBe(before)
    })
  })

  describe("the step belongs to the held view", () => {
    it("two subscribers grow together with one read", async () => {
      const h = await opened({}, 1_000)
      const other = h.core.result(movements())
      watchResult(other)
      await act(() => other.grow())
      expect(h.handle.getSnapshot()).toBe(other.getSnapshot())
      expect(h.handle.getSnapshot().rows).toHaveLength(400)
      expect(limitsOf(h.fake)).toEqual([201, 401])
    })

    it("opened again before the release it shows as many rows, after it — the first step", async () => {
      const h = await opened({}, 1_000)
      await act(() => h.handle.grow())
      h.unsubscribe()
      await advance(1)
      const again = h.core.result(movements())
      const { unsubscribe } = watchResult(again)
      expect(again.getSnapshot().rows).toHaveLength(400)
      await settle()
      expect(again.getSnapshot().rows).toHaveLength(400)
      unsubscribe()
      await advance(600_000)
      const later = h.core.result(movements())
      watchResult(later)
      await settle()
      expect(later.getSnapshot().rows).toHaveLength(200)
    })

    it.each<[string, Partial<ResultSpec>]>([
      ["where", { where: { attribute: "hours", op: "gt", value: "0" } }],
      ["orderBy", { orderBy: [{ attribute: "hours", direction: "desc" }] }],
      ["source", { source: { virtualTable: "balance" } }],
      ["include", { include: ["task"] }],
    ])("another %s is another view", async (_name, over) => {
      const h = await opened({}, 1_000)
      await act(() => h.handle.grow())
      h.fake.setRegisterRows(STOCK, "balance", [{ org: S, hours: "1" }])
      const other = h.core.result(movements(over))
      expect(other).not.toBe(h.handle)
      watchResult(other)
      await settle()
      expect(limitsOf(h.fake)).toEqual([201, 401, 201])
      expect(other.getSnapshot().rows.length).toBeLessThanOrEqual(200)
      expect(h.handle.getSnapshot().rows).toHaveLength(400)
    })
  })
})

describe("the targets of a growth", () => {
  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => key(from + i))
  /** Ключі цілей, які пішли на сервер після `from` попередніх читань. */
  const asked = (fake: FakeSource, from: number) =>
    readsOf(fake, TASK)
      .slice(from)
      .flatMap(({ query }) => keysOf(query))
      .map(String)
      .sort()
  const titleAt = ({ handle }: Pick<Opened, "handle">, at: number) => {
    const task = handle.getSnapshot().rows[at]?.refs.task
    return task && "values" in task ? task.values.title : null
  }
  async function named300() {
    const h = await opened({ include: ["task"] }, 300, {}, 300)
    expect(titleAt(h, 0)).toBe("t1")
    return { ...h, before: () => readsOf(h.fake, TASK).length }
  }

  it("only the keys the view does not hold are read; the held names stay", async () => {
    const h = await named300()
    const from = h.before()
    h.fake.edit(TASK, key(1), { title: "renamed" })
    await act(() => h.handle.grow())
    expect(asked(h.fake, from)).toEqual(range(201, 300))
    expect([0, 199, 200, 299].map((at) => titleAt(h, at))).toEqual([
      ...["t1", "t200", "t201", "t300"],
    ])
    expect(h.inspect.violations()).toEqual([])
  })

  it.each([
    ["a refresh", (h: Opened) => act(() => h.handle.refresh())],
    ["the interval", () => advance(61_000)],
  ])("%s after it reads all of them", async (_name, again) => {
    const h = await named300()
    await act(() => h.handle.grow())
    const from = h.before()
    h.fake.edit(TASK, key(1), { title: "renamed" })
    await again(h)
    expect(asked(h.fake, from)).toEqual(range(1, 300))
    expect(titleAt(h, 0)).toBe("renamed")
  })

  it("a growth that also answers a standing requirement reads all of them", async () => {
    const h = await named300()
    const from = h.before()
    h.core.commit((w) => {
      w.hide(TASK, [key(1)])
    }, h.core.token())
    expect(titleAt(h, 0)).toBeNull()
    // Людина встигла раніше за такт, що прочитав би вимогу.
    await act(() => h.handle.grow())
    // Схований рядок сховище дочитує й саме.
    expect([...new Set(asked(h.fake, from))]).toEqual(range(1, 300))
    expect(limitsOf(h.fake)).toEqual([201, 401])
    expect(titleAt(h, 0)).toBe("t1")
  })

  it("a growth after a failed refresh reads all of them", async () => {
    const h = await named300()
    h.fake.hold = ofRegister
    h.fake.edit(TASK, key(1), { title: "renamed" })
    await act(() => h.handle.refresh())
    h.fake.take().fail("command.unavailable")
    await settle()
    h.fake.hold = undefined
    const from = h.before()
    await act(() => h.handle.grow())
    expect(asked(h.fake, from)).toEqual(range(1, 300))
    expect(titleAt(h, 0)).toBe("renamed")
  })

  it("a growth read again after a discarded answer reads all of them", async () => {
    const [A, B] = ["a".repeat(64), "b".repeat(64)]
    const h = await opened({ include: ["task"] }, 300, { epoch: A }, 300)
    h.fake.epoch = B
    await act(() => h.handle.refresh())
    h.fake.epoch = A
    await act(() => h.handle.grow())
    expect(h.handle.getSnapshot().rows).toHaveLength(200)
    h.fake.epoch = B
    const from = readsOf(h.fake, TASK).length
    await advance(5_000)
    expect(h.handle.getSnapshot().rows).toHaveLength(300)
    expect(asked(h.fake, from)).toEqual(range(1, 300))
  })

  it("a held target no row names any more is let go", async () => {
    const h = await named300()
    h.fake.setRegisterRows(STOCK, "movements", rowsOf(300).slice(1))
    await act(() => h.handle.grow())
    const { rows } = coreInternals(h.core).objects.get(TASK)!
    expect(rows.get(key(1))).toBeUndefined()
    expect(rows.get(key(2))).toBeDefined()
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
    opened({ include: ["task"], ...over }, 4)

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
    const handle = h.core.result(movements({ include: ["task"] }))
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
    await act(() => h.core.view(card(1)).refresh())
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
    ["the rows", ofRegister],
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
      await act(() => handle.refresh())
      expect(h.fake.pending).toHaveLength(1)
      if (!watched) unsubscribe()
      // Нове читання регістра чекає, доки рядок зникне для людини.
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

  it("leave the store with their rows, a lost right and the view", async () => {
    const h = await withNames()
    const held = () => [...coreInternals(h.core).objects.get(TASK)!.rows.keys()]
    expect(held().sort()).toEqual([key(1), key(2), key(3)])
    h.fake.setRegisterRows(STOCK, "movements", rowsOf(3).slice(2))
    await act(() => h.handle.refresh())
    expect(held()).toEqual([key(3)])
    h.fake.hold = ofRegister
    grant(h.fake, rightsOf())
    h.core.requestRights()
    await settle()
    expect(held()).toEqual([])
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(held()).toEqual([key(3)])
    h.unsubscribe()
    await advance(600_000)
    expect(held()).toEqual([])
    expect(h.inspect.violations()).toEqual([])
  })

  it.each([
    ["a replaced snapshot", false],
    ["the first snapshot", true],
  ])("%s while the targets still fly drops the rows", async (_name, first) => {
    const h = harness({ registers: [named] })
    h.fake.setRegisterRows(STOCK, "movements", rowsOf(2))
    seed(h.fake, 1, 2)
    if (first) h.fake.rightsError = { code: "command.unavailable" }
    h.core.requestRights()
    await settle()
    expect(h.core.rights() === undefined).toBe(first)
    h.fake.hold = (read) => read.object === TASK
    const handle = h.core.result(movements({ include: ["task"] }))
    const { seen } = watchResult(handle)
    await settle()
    // Регістр відповів, летять лише цілі.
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

  it("a register marked stale while the targets still fly shows no rows", async () => {
    const h = harness({ registers: [named] })
    h.fake.setRegisterRows(STOCK, "movements", rowsOf(2))
    seed(h.fake, 1, 2)
    h.fake.hold = (read) => read.object === TASK
    const handle = h.core.result(movements({ include: ["task"] }))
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
    h.fake.setRegisterRows(STOCK, "movements", rowsOf(1))
    const form = movements({ include: ["task"] })
    const first = h.core.result(
      movements({
        include: ["task"],
        orderBy: [{ attribute: "hours", direction: "desc" }],
      })
    )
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

  it("of the request that brought the first snapshot stay with their rows", async () => {
    const h = harness({ registers: [named] })
    h.fake.setRegisterRows(STOCK, "movements", rowsOf(2))
    seed(h.fake, 1, 2)
    const handle = h.core.result(movements({ include: ["task"] }))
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
