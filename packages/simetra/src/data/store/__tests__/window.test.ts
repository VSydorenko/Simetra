import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  fieldInfoOf,
  filterWithinLimits,
  keysetFilter,
  nullableOf,
  READ_LIMIT_MAX,
  type ReadQuery,
} from "simetra/model"
import { coreInternals } from "../core"
import { shareSnapshot } from "../snapshot"
import { createCoreSource, createReadLimiter } from "../source"
import { createCore, inspectCore } from "../core"
import { createFakeSource } from "../testing/fake-source"
import { DEFAULT_CORE_LIMITS, type ViewSnapshot, type ViewSpec } from "../types"
import { DISCARD_PAUSE_MS, DISCARDS_MAX } from "../session"
import { EPOCH_UNAVAILABLE, failView } from "../subsets"
import { derivedInputChanged } from "../sync/target-state"
import { reversedOrder } from "../window"
import {
  OBJECTS,
  S,
  TASK,
  isPage,
  key,
  keysIn,
  seed,
  settle,
  setup,
  rankedTask,
  org,
  taskValues,
  watch,
  isValued,
} from "./core-support"
import { collectCore } from "./oracles"

// Розмір сторінки — типове `limits.windowPage`: одне джерело.
const WINDOW_PAGE = DEFAULT_CORE_LIMITS.windowPage
const EA = "a".repeat(64)
const EB = "b".repeat(64)

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const win: ViewSpec = { kind: "window", object: TASK }
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => key(from + i))

/** The held subset of the only window of a harness (tests reach into the core). */
const subsetOf = (core: Parameters<typeof coreInternals>[0]) =>
  [...coreInternals(core).registry.subsets()][0]!

const pageReads = (fake: ReturnType<typeof setup>["fake"]) =>
  fake.log.filter(isPage)

describe("a window with a page size of its own", () => {
  const five: ViewSpec = { ...win, pageSize: 5 }
  const limits = (fake: ReturnType<typeof setup>["fake"]) =>
    pageReads(fake).map(({ query }) => (query as { limit?: number }).limit)

  it("two sizes of one query are two views, each with its whole page", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 150)
    const small = core.view(five)
    const usual = core.view(win)
    watch(small)
    watch(usual)
    await settle()
    expect(keysIn(small.getSnapshot())).toEqual(range(1, 5))
    expect(keysIn(usual.getSnapshot())).toEqual(range(1, 100))
    expect(limits(fake)).toEqual([5, 100])
    expect(inspect.violations()).toEqual([])
  })

  it("the usual size, written or not, is one view and one read", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 3)
    watch(core.view(win))
    watch(core.view({ ...win, pageSize: WINDOW_PAGE }))
    await settle()
    expect(limits(fake)).toEqual([WINDOW_PAGE])
  })

  it("loadAfter reads the next page of the same size, and the end is the end of the order", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 12)
    const handle = core.view(five)
    watch(handle)
    await settle()
    expect(handle.getSnapshot().atEnd).toBe(false)
    handle.loadAfter()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 10))
    expect(handle.getSnapshot().atEnd).toBe(false)
    handle.loadAfter()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 12))
    expect(handle.getSnapshot().atEnd).toBe(true)
    expect(limits(fake)).toEqual([5, 5, 5])
    expect(inspect.violations()).toEqual([])
  })

  it("loadBefore reads a page of the same size", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 15)
    const handle = core.view(five)
    watch(handle)
    await settle()
    handle.loadAfter()
    await settle()
    handle.loadAfter()
    await settle()
    // Вікно, що почалося посеред порядку.
    const s = subsetOf(core)
    const last = s.window!.pages.at(-1)!
    s.window = { ...s.window!, pages: [last], atStart: false }
    s.layout = [...last.keys]
    s.layoutSet = new Set(s.layout)
    s.targetState = derivedInputChanged(s.targetState, "affected")
    handle.loadBefore()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(6, 15))
    expect(limits(fake).at(-1)).toBe(5)
  })

  it("a system re-read asks for its own page, and a row past it is not new", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 12)
    const handle = core.view(five)
    watch(handle)
    await settle()
    await core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(limits(fake)).toEqual([5, 5])
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 5))
    expect(handle.getSnapshot().hasNewRows).toBe(false)
  })

  it("comes back from a snapshot as the same view, without a read of the first page", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 12)
    watch(core.view(five))
    await settle()
    const next = setup()
    seed(next.fake, 1, 12)
    next.core.hydrate(core.dehydrate())
    const handle = next.core.view(five)
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 5))
    expect(handle.getSnapshot().status).toBe("ready")
    expect(pageReads(next.fake)).toEqual([])
  })

  it.each<[string, object]>([
    ["zero", { pageSize: 0 }],
    ["not an integer", { pageSize: 2.5 }],
    ["over the maximum of a read", { pageSize: READ_LIMIT_MAX + 1 }],
    ["text", { pageSize: "5" }],
    ["a view that is no window", { kind: "full", pageSize: 5 }],
  ])("refuses %s before a request", async (_, over) => {
    const { core, fake } = setup()
    expect(() => core.view({ ...win, ...over } as ViewSpec)).toThrow(
      expect.objectContaining({ code: "data.page-size-invalid" })
    )
    await settle()
    expect(fake.log).toEqual([])
  })
})

describe("window", () => {
  it("reads the first page from the start of the order", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    expect(handle.getSnapshot()).toMatchObject({
      status: "ready",
      strategy: "window",
      truncated: false,
      atStart: true,
      atEnd: false,
      chain: 1,
      target: "start",
    })
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, WINDOW_PAGE))
    const reads = pageReads(fake)
    expect(reads).toHaveLength(1)
    expect(reads[0]!.query).toMatchObject({ limit: WINDOW_PAGE })
    expect(reads[0]!.query).not.toHaveProperty("where")
    expect(inspect.violations()).toEqual([])
  })

  it("reads the next page by a keyset after the last row, without gaps", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    handle.loadAfter()
    await settle()
    handle.loadAfter()
    await settle()
    const snapshot = handle.getSnapshot()
    expect(keysIn(snapshot)).toEqual(range(1, 250))
    expect(snapshot).toMatchObject({ atEnd: true, chain: 1 })
    const [, second] = pageReads(fake)
    expect(second!.query).toMatchObject({
      where: keysetFilter(
        [],
        { values: {}, key: key(100), direction: "after" },
        "ref",
        () => false
      ),
    })
    expect(inspect.violations()).toEqual([])
  })

  it("asks no more once the order has ended", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 150)
    const handle = core.view(win)
    watch(handle)
    await settle()
    handle.loadAfter()
    await settle()
    expect(handle.getSnapshot().atEnd).toBe(true)
    const reads = pageReads(fake).length
    handle.loadAfter()
    await settle()
    expect(pageReads(fake)).toHaveLength(reads)
  })

  it("reads one page per direction at a time", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    fake.hold = (read) => isPage(read)
    handle.loadAfter()
    handle.loadAfter()
    await settle()
    expect(fake.pending).toHaveLength(1)
    fake.take().answer()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 200))
  })

  // Хост, що дочитує до краю з підписника: позначка читання напряму має
  // зникнути до сповіщення про сторінку, інакше другий виклик губиться (#233).
  it("accepts a loadAfter called from a subscriber of the page commit", async () => {
    const { core, fake, inspect } = setup({ limits: { windowPage: 5 } })
    seed(fake, 1, 15)
    const handle = core.view(win)
    handle.subscribe(() => {
      const snapshot = handle.getSnapshot()
      if (snapshot.status === "ready" && !snapshot.atEnd) handle.loadAfter()
    })
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 15))
    expect(handle.getSnapshot().atEnd).toBe(true)
    expect(inspect.violations()).toEqual([])
  })

  it("accepts a loadBefore called from a subscriber of the page commit", async () => {
    const { core, fake, inspect } = setup({ limits: { windowPage: 5 } })
    seed(fake, 1, 15)
    const handle = core.view(win)
    watch(handle)
    await settle()
    handle.loadAfter()
    await settle()
    handle.loadAfter()
    await settle()
    // Вікно, що почалося посеред порядку (так його ставитиме `goTo`).
    const s = subsetOf(core)
    const w = s.window!
    const last = w.pages.at(-1)!
    s.window = { ...w, pages: [last], atStart: false }
    s.layout = [...last.keys]
    s.layoutSet = new Set(s.layout)
    s.targetState = derivedInputChanged(s.targetState, "affected")
    expect(keysIn(handle.getSnapshot())).toEqual(range(11, 15))
    handle.subscribe(() => {
      if (!handle.getSnapshot().atStart) handle.loadBefore()
    })
    handle.loadBefore()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 15))
    expect(handle.getSnapshot().atStart).toBe(true)
    expect(inspect.violations()).toEqual([])
  })

  it("accepts a loadAfter after a page read that failed", async () => {
    const { core, fake } = setup({ limits: { windowPage: 5 } })
    seed(fake, 1, 15)
    const handle = core.view(win)
    watch(handle)
    await settle()
    fake.hold = (read) => isPage(read)
    handle.loadAfter()
    await settle()
    fake.take().fail("command.unavailable")
    await settle()
    expect(handle.getSnapshot().status).toBe("error")
    handle.loadAfter()
    await settle()
    expect(fake.pending).toHaveLength(1)
    fake.take().answer()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 10))
  })

  it("holds a discarded page read against a duplicate until its retry", async () => {
    const { core, fake, inspect } = setup({ limits: { windowPage: 5 } })
    seed(fake, 1, 15)
    fake.epoch = EA
    const handle = core.view(win)
    watch(handle)
    await settle()
    // Перемикання на B: відповідь покинутої епохи A відкидається.
    vi.spyOn(Math, "random").mockReturnValue(0.99)
    fake.epoch = EB
    handle.refresh()
    await settle()
    expect(inspect.versionEpochs().current).toBe(EB)
    fake.epoch = EA
    fake.hold = (read) => isPage(read)
    handle.loadAfter()
    await settle()
    fake.take().answer()
    await settle()
    expect(inspect.versionEpochs().discards).toBe(1)
    // Пауза перед повтором: те саме читання ще триває.
    handle.loadAfter()
    await settle()
    expect(fake.pending).toHaveLength(0)
    fake.epoch = EB
    vi.advanceTimersByTime(DISCARD_PAUSE_MS)
    await settle()
    expect(fake.pending).toHaveLength(1)
    fake.take().answer()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 10))
    expect(inspect.violations()).toEqual([])
  })

  it("a core close in the pause of a discarded page read leaves no timer and sends nothing", async () => {
    const { core, fake, inspect } = setup({ limits: { windowPage: 5 } })
    seed(fake, 1, 15)
    fake.epoch = EA
    const handle = core.view(win)
    watch(handle)
    await settle()
    vi.spyOn(Math, "random").mockReturnValue(0.99)
    fake.epoch = EB
    handle.refresh()
    await settle()
    fake.epoch = EA
    fake.hold = (read) => isPage(read)
    handle.loadAfter()
    await settle()
    fake.take().answer()
    await settle()
    expect(inspect.versionEpochs().discards).toBe(1)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    core.close("disposed")
    expect(vi.getTimerCount()).toBe(0)
    await settle()
    expect(fake.pending).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("keeps the server order of a sorted window across pages", async () => {
    const { core, fake } = setup()
    for (let n = 1; n <= 250; n++)
      fake.insert(TASK, taskValues(n, { title: `t${String(n % 7)}` }))
    const handle = core.view({
      kind: "window",
      object: TASK,
      orderBy: [{ attribute: "title", direction: "desc" }],
    })
    watch(handle)
    await settle()
    handle.loadAfter()
    await settle()
    handle.loadAfter()
    await settle()
    const rows = handle.getSnapshot().rows
    expect(rows).toHaveLength(250)
    const titles = rows.map((r) => (!isValued(r) ? "" : r.values.title))
    expect(titles).toEqual([...titles].sort().reverse())
    // Нічия за ключем: порядок у групі рівних заголовків — за зростанням ключа.
    const group = rows
      .filter((r) => isValued(r) && r.values.title === "t6")
      .map((r) => r.key)
    expect(group).toEqual([...group].sort())
    expect(new Set(rows.map((r) => r.key)).size).toBe(250)
  })

  it("passes a keyset over NULL in the sort column inside the filter budget", async () => {
    const { core, fake } = setup({ objects: [rankedTask, org] })
    for (let n = 1; n <= 150; n++)
      fake.insert(TASK, taskValues(n, { rank: n <= 99 ? 2 : null }))
    const spec: ViewSpec = {
      kind: "window",
      object: TASK,
      where: { attribute: "title", op: "ne", value: "x" },
      orderBy: [{ attribute: "rank", direction: "asc" }],
    }
    const handle = core.view(spec)
    watch(handle)
    await settle()
    // Граница сторінки лежить усередині групи NULL: курсор — NULL.
    handle.loadAfter()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 150))
    const [, second] = pageReads(fake)
    const where = (second!.query as { where?: unknown }).where
    expect(filterWithinLimits(where)).toBe(true)
    const info = fieldInfoOf(rankedTask)
    expect(JSON.stringify(where)).toContain(
      JSON.stringify(
        keysetFilter(
          [{ attribute: "rank", direction: "asc" }],
          {
            values: { rank: null },
            key: key(100),
            direction: "after",
          },
          "ref",
          nullableOf(info)
        )
      )
    )
  })

  it("refuses a filter over the budget before any request", () => {
    const { core, fake } = setup({ objects: [rankedTask, org] })
    const where = {
      and: Array.from({ length: 62 }, () => ({
        attribute: "title",
        op: "ne" as const,
        value: "x",
      })),
    }
    expect(() =>
      core.view({
        kind: "window",
        object: TASK,
        where,
        orderBy: [{ attribute: "rank", direction: "asc" }],
      })
    ).toThrow(
      expect.objectContaining({
        error: {
          code: "command.invalid",
          path: "where",
          pathKind: "structural",
        },
      }) as unknown as Error
    )
    expect(fake.log).toHaveLength(0)
  })

  it("continues a page the response budget cut by a keyset from its last row", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 250)
    fake.responseRows = 40
    const handle = core.view(win)
    watch(handle)
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, WINDOW_PAGE))
    const reads = pageReads(fake)
    expect(reads).toHaveLength(3)
    expect(reads.map((r) => (r.query as { limit: number }).limit)).toEqual([
      100, 60, 20,
    ])
    expect(reads[1]!.query).toMatchObject({
      where: keysetFilter(
        [],
        { values: {}, key: key(40), direction: "after" },
        "ref",
        () => false
      ),
    })
  })

  it("does not repeat a keyset read that did not move the cursor", async () => {
    const fake = createFakeSource({ objects: OBJECTS })
    seed(fake, 1, 250)
    let served = 0
    const adapter = {
      capabilities: fake.adapter.capabilities,
      read: async (items: Parameters<typeof fake.adapter.read>[0]) => {
        const result = await fake.adapter.read(items)
        served++
        return {
          ...result,
          items: result.items.map((item) =>
            item.ok && "rows" in item.value
              ? {
                  ...item,
                  value: {
                    ...item.value,
                    rows: served === 1 ? item.value.rows.slice(0, 30) : [],
                    more: true as const,
                  },
                }
              : item
          ),
        }
      },
    }
    const core = createCore({
      subject: "u1",
      sortLanguage: "en-US",
      timezone: "UTC",
      source: createCoreSource(
        () => adapter,
        fake.index,
        createReadLimiter(4),
        fake.server
      ),
      index: fake.index,
    })
    collectCore(core, fake)
    const handle = core.view(win)
    watch(handle)
    await settle()
    expect(served).toBe(2)
    expect(handle.getSnapshot()).toMatchObject({
      status: "ready",
      atEnd: false,
    })
    expect(handle.getSnapshot().rows).toHaveLength(30)
    expect(inspectCore(core).violations()).toEqual([])
  })

  it("reads the page before the first one backwards and puts it first", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    handle.loadAfter()
    await settle()
    // Вікно, що почалося посеред порядку (так його ставитиме `goTo`).
    const s = subsetOf(core)
    const w = s.window!
    const second = w.pages[1]!
    s.window = { ...w, pages: [second], atStart: false }
    s.layout = [...second.keys]
    s.layoutSet = new Set(s.layout)
    s.targetState = derivedInputChanged(s.targetState, "affected")
    expect(handle.getSnapshot().atStart).toBe(false)

    handle.loadBefore()
    await settle()
    const snapshot = handle.getSnapshot()
    expect(keysIn(snapshot)).toEqual(range(1, 200))
    const read = pageReads(fake).at(-1)!
    expect(read.query).toMatchObject({
      orderBy: reversedOrder([], "ref"),
      where: keysetFilter(
        [],
        { values: {}, key: key(101), direction: "before" },
        "ref",
        () => false
      ),
    })
    // Сто рядків рівно: початок порядку ще не підтверджено.
    expect(snapshot.atStart).toBe(false)
    expect(s.window!.pages[0]!.lower).toMatchObject({
      kind: "from",
      cursor: { key: key(1) },
    })
    handle.loadBefore()
    await settle()
    expect(handle.getSnapshot().atStart).toBe(true)
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 200))
    expect(inspect.violations()).toEqual([])

    // Системне перечитування: перший рядок сторінки `from` лежить на її
    // межі, keyset читає строго після неї — рядок підтверджено за ключем і
    // лишається на місці, це не переїзд.
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 200))
    expect(handle.getSnapshot()).toMatchObject({
      needsRefresh: false,
      hasNewRows: false,
    })
    expect(inspect.violations()).toEqual([])
  })

  it("moves on when a fetched page adds nothing the window did not hold", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    handle.loadAfter()
    await settle()
    // Рядки 101-200 вікно вже тримає, а останньою сторінкою лишається перша.
    const s = subsetOf(core)
    const w = s.window!
    s.window = { ...w, pages: [w.pages[0]!] }
    s.layout = [...w.pages[0]!.keys]
    s.layoutSet = new Set(keysIn(handle.getSnapshot()))
    const before = pageReads(fake).length
    handle.loadAfter()
    await settle()
    expect(pageReads(fake)).toHaveLength(before + 1)
    handle.loadAfter()
    await settle()
    const reads = pageReads(fake).slice(before)
    expect(reads).toHaveLength(2)
    expect(JSON.stringify(reads[1]!.query)).not.toBe(
      JSON.stringify(reads[0]!.query)
    )
    expect(keysIn(handle.getSnapshot())).toEqual([
      ...range(1, WINDOW_PAGE),
      ...range(201, 250),
    ])
  })

  it("reads nothing more on loadAfter during the first load", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 250)
    fake.hold = (read) => isPage(read)
    const handle = core.view(win)
    watch(handle)
    await settle()
    handle.loadAfter()
    await settle()
    expect(fake.pending).toHaveLength(1)
    expect(pageReads(fake)).toHaveLength(1)
  })

  it("reads nothing on loadAfter after a first load that failed", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 250)
    fake.hold = (read) => isPage(read)
    const handle = core.view(win)
    watch(handle)
    await settle()
    fake.take().fail("command.unavailable")
    await settle()
    expect(handle.getSnapshot().status).toBe("error")
    const before = pageReads(fake).length
    handle.loadAfter()
    await settle()
    expect(pageReads(fake)).toHaveLength(before)
    expect(fake.pending).toHaveLength(0)
  })

  it("reads backwards with the mirrored order of a sorted window", async () => {
    const { core, fake } = setup({ objects: [rankedTask, org] })
    for (let n = 1; n <= 30; n++)
      fake.insert(TASK, taskValues(n, { rank: n % 3 === 0 ? null : 2 }))
    const handle = core.view({
      kind: "window",
      object: TASK,
      orderBy: [{ attribute: "rank", direction: "asc" }],
    })
    watch(handle)
    await settle()
    const first = keysIn(handle.getSnapshot())
    expect(first).toHaveLength(30)
    const s = subsetOf(core)
    const w = s.window!
    const tail = first.slice(20)
    s.window = {
      ...w,
      pages: [{ ...w.pages[0]!, keys: tail }],
      atStart: false,
    }
    s.layout = tail
    s.layoutSet = new Set(tail)
    s.targetState = derivedInputChanged(s.targetState, "affected")
    handle.loadBefore()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(first)
    expect(handle.getSnapshot().atStart).toBe(true)
  })

  it("does not write a page whose chain was replaced meanwhile", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    fake.hold = (read) => isPage(read)
    handle.loadAfter()
    await settle()
    const late = fake.take()
    handle.refresh()
    await settle()
    fake.hold = undefined
    fake.take().answer()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ chain: 2 })
    late.answer()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, WINDOW_PAGE))
    expect(inspect.violations()).toEqual([])
    expect(inspect.rowCount()).toBe(WINDOW_PAGE)
  })

  it("writes nothing and asks nothing after the core is closed", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    fake.hold = (read) => isPage(read)
    handle.loadAfter()
    await settle()
    const late = fake.take()
    core.close("disposed")
    late.answer()
    await settle()
    handle.loadAfter()
    await settle()
    expect(inspect.rowCount()).toBe(0)
    expect(fake.pending).toHaveLength(0)
    expect(pageReads(fake)).toHaveLength(2)
  })

  it("drops a purged key from the pages and the composition", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    core.commit((w) => w.purge(TASK, { keys: [key(5)] }), core.token())
    const keys = keysIn(handle.getSnapshot())
    expect(keys).toEqual(range(1, WINDOW_PAGE).filter((k) => k !== key(5)))
    expect(subsetOf(core).window!.pages[0]!.keys).toEqual(keys)
    expect(inspect.violations()).toEqual([])
  })

  it("keeps a window out of the composition changes of a system re-read", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    fake.edit(TASK, key(3), { title: "changed" })
    fake.remove(TASK, key(4))
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    const rows = handle.getSnapshot().rows
    expect(rows.map((r) => r.key)).toEqual(range(1, WINDOW_PAGE))
    expect(rows[2]).toMatchObject({ values: { title: "changed" } })
    expect(rows[3]).toMatchObject({ state: "removed" })
  })

  it("holds the include targets of every page it read", async () => {
    const { core, fake, inspect } = setup()
    fake.insert("Catalog.Organization", {
      ref: "00000000-0000-4000-8000-0000000000b1",
    })
    seed(fake, 1, 250)
    const handle = core.view({ kind: "window", object: TASK, include: ["org"] })
    watch(handle)
    await settle()
    handle.loadAfter()
    await settle()
    expect(handle.getSnapshot().rows[150]).toMatchObject({
      refs: { org: { key: "00000000-0000-4000-8000-0000000000b1" } },
    })
    expect(
      inspect.owners(
        "Catalog.Organization",
        "00000000-0000-4000-8000-0000000000b1"
      )
    ).toBe(1)
    expect(inspect.violations()).toEqual([])
  })
})

describe("a system re-read of a window", () => {
  const byTitle: ViewSpec = {
    kind: "window",
    object: TASK,
    orderBy: [{ attribute: "title", direction: "asc" }],
  }
  const title = (n: number) => `r${String(n).padStart(3, "0")}`
  const seedTitled = (fake: ReturnType<typeof setup>["fake"], to: number) => {
    for (let n = 1; n <= to; n++)
      fake.insert(TASK, taskValues(n, { title: title(n) }))
  }
  /** Два сторінки у вікні з 250 рядків. */
  async function twoPages() {
    const h = setup()
    seedTitled(h.fake, 250)
    const handle = h.core.view(byTitle)
    const seen = watch(handle).seen
    await settle()
    handle.loadAfter()
    await settle()
    expect(handle.getSnapshot().rows).toHaveLength(2 * WINDOW_PAGE)
    return { ...h, handle, seen }
  }

  it("reads every page from its lower bound in one request", async () => {
    const { core, fake, handle } = await twoPages()
    const requests = fake.requests.length
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(fake.requests.slice(requests)).toEqual([2])
    const [first, second] = fake.log.slice(-2).map((r) => r.query)
    expect(first).toMatchObject({ limit: WINDOW_PAGE })
    expect(first).not.toHaveProperty("where")
    expect(second).toHaveProperty("where")
    expect(handle.getSnapshot().chain).toBe(1)
  })

  it("keeps the composition: a value goes to its place, a new key is hasNewRows", async () => {
    const { core, fake, handle } = await twoPages()
    const before = keysIn(handle.getSnapshot())
    fake.edit(TASK, key(3), { status: "Closed" })
    fake.insert(TASK, taskValues(251, { title: "a000" }))
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    const snap = handle.getSnapshot()
    expect(keysIn(snap)).toEqual(before)
    expect(snap.rows[2]).toMatchObject({ values: { status: "Closed" } })
    // Новий рядок виштовхнув останній ключ першої сторінки: той читається за
    // ключем і лишається на своєму місці — його значення ті самі.
    expect(snap).toMatchObject({ hasNewRows: true, needsRefresh: false })
  })

  it("does not take rows past a purge-shortened last page for new", async () => {
    const { core, fake, handle } = await twoPages()
    // Сторінку скоротив purge: відповідь із запасом сягає за завантажене.
    for (const n of [150, 151, 152]) fake.remove(TASK, key(n))
    core.commit(
      (w) => w.purge(TASK, { keys: [key(150), key(151), key(152)] }),
      core.token()
    )
    await settle()
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(handle.getSnapshot().hasNewRows).toBe(false)
    // Справжня вставка всередині завантаженого діапазону — нова.
    fake.insert(TASK, taskValues(251, { title: "r150a" }))
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(handle.getSnapshot().hasNewRows).toBe(true)
  })

  it("reads a key that fell out by key: present with another sort value is needsRefresh, gone is removed", async () => {
    const { core, fake, handle, inspect } = await twoPages()
    const before = keysIn(handle.getSnapshot())
    // Рядок переїхав за межі складу.
    fake.edit(TASK, key(3), { title: "zzz" })
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    let snap = handle.getSnapshot()
    expect(keysIn(snap)).toEqual(before)
    expect(snap.needsRefresh).toBe(true)
    expect(snap.rows[2]).toMatchObject({ values: { title: "zzz" } })
    // Рядок зник: читання за ключем порожнє.
    fake.remove(TASK, key(4))
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    snap = handle.getSnapshot()
    expect(keysIn(snap)).toEqual(before)
    expect(snap.rows[3]).toMatchObject({ state: "removed" })
    expect(inspect.violations()).toEqual([])
  })

  it("writes nothing when its chain was replaced meanwhile", async () => {
    const { core, fake, handle } = await twoPages()
    fake.edit(TASK, key(3), { status: "Closed" })
    fake.hold = () => true
    const again = core.revalidate(TASK, { visibleOnly: false })
    await settle()
    // Одна частина на сторінку: відповіді старого ланцюжка.
    const late = [fake.take(), fake.take()]
    handle.refresh()
    await settle()
    fake.hold = undefined
    fake.take().answer()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ chain: 2 })
    for (const read of late) read.answer()
    await again
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, WINDOW_PAGE))
    expect(handle.getSnapshot().rows[2]).toMatchObject({
      values: { status: "Closed" },
    })
  })

  it("reads the start of the order of an empty window: a first row is new", async () => {
    const { core, fake } = setup()
    const view = core.view(byTitle)
    watch(view)
    await settle()
    expect(view.getSnapshot().rows).toEqual([])
    fake.insert(TASK, taskValues(1))
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(view.getSnapshot()).toMatchObject({ rows: [], hasNewRows: true })
  })
})

describe("refresh and showNew of a window", () => {
  it("shows the old chain while the new one is read, then replaces it in one commit", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    const { seen } = watch(handle)
    await settle()
    const old = handle.getSnapshot()
    fake.insert(TASK, taskValues(0))
    fake.hold = (read) => isPage(read)
    handle.refresh()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({
      status: "refreshing",
      chain: 1,
    })
    expect(keysIn(handle.getSnapshot())).toEqual(keysIn(old))
    const frames = seen.length
    fake.take().answer()
    await settle()
    const next = handle.getSnapshot()
    expect(next).toMatchObject({ status: "ready", chain: 2, target: "start" })
    expect(next.rows[0]!.key).toBe(key(0))
    // Одним кадром: старий склад замінено новим разом.
    expect(seen.length).toBe(frames + 1)
    expect(inspect.violations()).toEqual([])
    expect(inspect.rowCount()).toBe(WINDOW_PAGE)
  })

  it("clears hasNewRows with showNew and starts from the start of the order", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    fake.insert(TASK, taskValues(0))
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(handle.getSnapshot().hasNewRows).toBe(true)
    handle.loadAfter()
    await settle()
    handle.showNew()
    await settle()
    const snap = handle.getSnapshot()
    expect(snap).toMatchObject({ hasNewRows: false, chain: 2, atStart: true })
    expect(snap.rows).toHaveLength(WINDOW_PAGE)
    expect(snap.rows[0]!.key).toBe(key(0))
  })

  it("asks nothing and writes nothing after the core is closed", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    fake.hold = (read) => isPage(read)
    handle.refresh()
    await settle()
    const late = fake.take()
    core.close("disposed")
    late.answer()
    await settle()
    handle.refresh()
    await settle()
    expect(inspect.rowCount()).toBe(0)
    expect(fake.pending).toHaveLength(0)
  })

  it("lets the new chain read pages while a page of the old one is still in flight", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    fake.hold = (read) => isPage(read)
    handle.loadAfter()
    await settle()
    fake.hold = undefined
    handle.refresh()
    await settle()
    // Читання старого ланцюжка в польоті не блокує сторінку нового.
    handle.loadAfter()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 2 * WINDOW_PAGE))
  })
})

describe("purge and hide of window keys", () => {
  it("takes purged keys out of the pages in one commit", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    const { seen } = watch(handle)
    await settle()
    handle.loadAfter()
    await settle()
    const frames = seen.length
    core.commit(
      (w) => w.purge(TASK, { keys: [key(5), key(150)] }),
      core.token()
    )
    expect(seen.length).toBe(frames + 1)
    const keys = keysIn(handle.getSnapshot())
    expect(keys).not.toContain(key(5))
    expect(keys).not.toContain(key(150))
    expect(keys).toHaveLength(2 * WINDOW_PAGE - 2)
    expect(inspect.violations()).toEqual([])
  })

  it("drops the answer of a page read that a purge overtook", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    fake.hold = (read) => isPage(read)
    handle.loadAfter()
    await settle()
    const late = fake.take()
    core.commit((w) => w.purge(TASK, { keys: [key(150)] }), core.token())
    fake.hold = undefined
    late.answer()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, WINDOW_PAGE))
    expect(inspect.rowCount()).toBe(WINDOW_PAGE)
    // Наступну сторінку читає нова дія (рядок на сервері лишився).
    handle.loadAfter()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 2 * WINDOW_PAGE))
    expect(inspect.violations()).toEqual([])
  })

  it("shows null for the include target that a purge took away", async () => {
    const { core, fake, inspect } = setup()
    const orgKey = "00000000-0000-4000-8000-0000000000b1"
    fake.insert("Catalog.Organization", { ref: orgKey })
    seed(fake, 1, 3)
    const handle = core.view({ kind: "window", object: TASK, include: ["org"] })
    watch(handle)
    await settle()
    expect(handle.getSnapshot().rows[0]).toMatchObject({
      refs: { org: { key: orgKey } },
    })
    core.commit(
      (w) => w.purge("Catalog.Organization", { keys: [orgKey] }),
      core.token()
    )
    await settle()
    expect(handle.getSnapshot().rows[0]).toMatchObject({ refs: { org: null } })
    expect(inspect.violations()).toEqual([])
  })

  it("hides the values of a page key until a read that started after the hide", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    fake.hold = () => true
    core.commit((w) => w.hide(TASK, [key(2)]), core.token())
    await settle()
    expect(handle.getSnapshot().rows[1]).toMatchObject({ state: "hidden" })
    expect(keysIn(handle.getSnapshot())).toHaveLength(WINDOW_PAGE)
    fake.hold = undefined
    fake.deliverAll()
    await settle()
    expect(handle.getSnapshot().rows[1]).toMatchObject({
      values: { title: "t2" },
    })
    expect(handle.getSnapshot().rows[1]).not.toMatchObject({ state: "hidden" })
  })
})

describe("window snapshot sharing", () => {
  const base: ViewSnapshot = {
    status: "ready",
    rows: [],
    hasNewRows: false,
    needsRefresh: false,
    strategy: "window",
    truncated: false,
    atEnd: false,
    atStart: true,
    chain: 1,
    target: "start",
  }
  const next = (extra: Partial<ViewSnapshot>) => ({ ...base, ...extra })

  it("keeps the snapshot while nothing it carries changed", () => {
    const first = shareSnapshot(undefined, base)
    expect(shareSnapshot(first, next({}))).toBe(first)
  })

  it.each([{ chain: 2 }, { target: "end" as const }, { atStart: false }])(
    "gives a new snapshot when only %o changed",
    (extra) => {
      const first = shareSnapshot(undefined, base)
      expect(shareSnapshot(first, next(extra))).not.toBe(first)
    }
  )
})

describe("setVisibleRange", () => {
  it("changes nothing: no read, the same snapshot", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 250)
    const handle = core.view(win)
    watch(handle)
    await settle()
    const before = handle.getSnapshot()
    const reads = fake.log.length
    handle.setVisibleRange({ first: 10, last: 20 })
    await settle()
    expect(handle.getSnapshot()).toBe(before)
    expect(fake.log).toHaveLength(reads)
  })
})

describe("a full over its limit", () => {
  it("becomes a window that reads on from its first page with the filter", async () => {
    const { core, fake, log, inspect } = setup({ limits: { fullLimit: 300 } })
    seed(fake, 1, 450)
    fake.insert(TASK, taskValues(451, { title: "x" }))
    const handle = core.view({
      kind: "full",
      object: TASK,
      where: { attribute: "title", op: "ne", value: "x" },
    })
    watch(handle)
    await settle()
    expect(handle.getSnapshot()).toMatchObject({
      strategy: "window",
      truncated: true,
      atStart: true,
      atEnd: false,
      chain: 1,
    })
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, WINDOW_PAGE))
    expect(log).toContainEqual({
      kind: "full-truncated",
      object: TASK,
      limit: 300,
    })
    const before = fake.log.length
    handle.loadAfter()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 200))
    const read = fake.log[before]!.query as ReadQuery & { where?: unknown }
    // Продовження читає фільтр на сервері: `full` відфільтровував локально.
    expect(JSON.stringify(read.where)).toContain('"title"')
    expect(inspect.violations()).toEqual([])
  })

  it("reaches matching rows when the filter matches none of the first fullLimit rows", async () => {
    const { core, fake, inspect } = setup({ limits: { fullLimit: 120 } })
    for (let n = 1; n <= 250; n++)
      fake.insert(TASK, taskValues(n, { title: "x" }))
    for (let n = 251; n <= 300; n++)
      fake.insert(TASK, taskValues(n, { title: "y" }))
    const handle = core.view({
      kind: "full",
      object: TASK,
      where: { attribute: "title", op: "eq", value: "y" },
    })
    watch(handle)
    await settle()
    expect(handle.getSnapshot()).toMatchObject({
      strategy: "window",
      truncated: true,
      atEnd: false,
    })
    expect(handle.getSnapshot().rows).toHaveLength(0)
    handle.loadAfter()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(251, 300))
    expect(inspect.violations()).toEqual([])
  })

  it("is a full again once the object fits", async () => {
    const { core, fake } = setup({ limits: { fullLimit: 120 } })
    seed(fake, 1, 150)
    const handle = core.view({ kind: "full", object: TASK })
    watch(handle)
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ strategy: "window" })
    for (let n = 1; n <= 40; n++) fake.remove(TASK, key(n))
    handle.refresh()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({
      strategy: "full",
      truncated: false,
      atEnd: true,
    })
    expect(handle.getSnapshot()).not.toHaveProperty("chain")
    expect(handle.getSnapshot().rows).toHaveLength(110)
  })
})

// Сторінка підтверджує лише себе: ні готовності вигляду, ні чужої помилки її
// успіх не дає (#1437; вимога шапки — `owner-header.test.ts`, #1431).
describe("a page over a window whose own read did not succeed", () => {
  const OWN = key(500)

  /** Перше читання вікна утримано; поруч стоїть прочитаний вигляд (епоха відома). */
  async function firstRead(settleFirst: "fails" | "flies") {
    const h = setup({ epoch: EA })
    seed(h.fake, 1, 6)
    watch(h.core.view({ kind: "keys", object: TASK, keys: [key(6)] }))
    await settle()
    h.fake.mode = "manual"
    const handle = h.core.view(win)
    const seen = watch(handle)
    await settle()
    if (settleFirst === "fails") {
      h.fake.take().fail("command.unavailable")
      await settle()
    }
    const made = h.core.create(TASK, { title: "own", org: S }, { key: OWN })
    await settle()
    expect((await made.settled).ok).toBe(true)
    expect(keysIn(handle.getSnapshot())).toEqual([OWN])
    return { ...h, handle, seen }
  }

  it("a failed first read stays an error, scrolling reads nothing, and a refresh reads the list from its start", async () => {
    const { fake, handle, inspect } = await firstRead("fails")
    const shown = handle.getSnapshot()
    expect(shown).toMatchObject({
      status: "error",
      error: { code: "command.unavailable" },
      atEnd: false,
    })
    fake.mode = "auto"
    const reads = pageReads(fake).length
    for (let i = 0; i < 5; i++) {
      handle.loadAfter()
      handle.loadBefore()
      await settle()
    }
    // Той самий знімок: список, що питає край на кожен показ, колом не ходить.
    expect(handle.getSnapshot()).toBe(shown)
    expect(pageReads(fake)).toHaveLength(reads)

    handle.refresh()
    await settle()
    expect(pageReads(fake).at(-1)!.query).not.toHaveProperty("where")
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", atEnd: true })
    expect(keysIn(handle.getSnapshot())).toEqual([...range(1, 6), OWN])
    expect(inspect.violations()).toEqual([])
  })

  it("scrolling does not cancel the retry of the failed first read after its pause", async () => {
    const { fake, handle } = await firstRead("fails")
    fake.mode = "auto"
    handle.loadAfter()
    await vi.advanceTimersByTimeAsync(
      2 * DEFAULT_CORE_LIMITS.revalidateIntervalMs
    )
    await settle()
    expect(handle.getSnapshot().status).toBe("ready")
    expect(keysIn(handle.getSnapshot())).toEqual([...range(1, 6), OWN])
  })

  it("a first read in flight takes no page beside it", async () => {
    const { fake, handle } = await firstRead("flies")
    const reads = pageReads(fake).length
    handle.loadAfter()
    handle.loadBefore()
    await settle()
    expect(pageReads(fake)).toHaveLength(reads)
    fake.mode = "auto"
    fake.deliverAll()
    await settle()
    expect(handle.getSnapshot().status).toBe("ready")
    expect(keysIn(handle.getSnapshot())).toEqual(
      expect.arrayContaining(range(1, 6))
    )
  })

  it.each(["re-read", "refresh"] as const)(
    "a page read after a failed %s of the loaded window keeps the error of the view",
    async (how) => {
      const { core, fake } = setup({ limits: { windowPage: 2 } })
      seed(fake, 1, 6)
      const handle = core.view(win)
      watch(handle)
      await settle()
      fake.mode = "manual"
      if (how === "refresh") handle.refresh()
      else void core.revalidate(TASK, { visibleOnly: true }).catch(() => {})
      await settle()
      while (fake.pending.length > 0) {
        fake.take().fail("command.unavailable")
        await settle()
      }
      expect(handle.getSnapshot().status).toBe("error")
      fake.mode = "auto"
      handle.loadAfter()
      await settle()
      expect(keysIn(handle.getSnapshot())).toEqual(range(1, 4))
      expect(handle.getSnapshot()).toMatchObject({
        status: "error",
        error: { code: "command.unavailable" },
      })
      handle.refresh()
      await settle()
      expect(handle.getSnapshot().status).toBe("ready")
    }
  )

  it("the error of a page goes with the next successful page, but not over an error of the view", async () => {
    const { core, fake } = setup({ limits: { windowPage: 2 } })
    seed(fake, 1, 6)
    const handle = core.view(win)
    watch(handle)
    await settle()
    const page = async (ok: boolean) => {
      fake.mode = "manual"
      handle.loadAfter()
      await settle()
      if (ok) fake.take().answer()
      else fake.take().fail("command.unavailable")
      await settle()
    }
    await page(false)
    expect(handle.getSnapshot().status).toBe("error")
    await page(true)
    expect(handle.getSnapshot().status).toBe("ready")

    handle.refresh()
    await settle()
    fake.take().fail("command.busy")
    await settle()
    await page(false)
    await page(true)
    expect(handle.getSnapshot()).toMatchObject({
      status: "error",
      error: { code: "command.busy" },
    })
  })

  // Межу відкинутих ставить сесія, і після неї сторінка вже не застосується:
  // тут справжній шлях доводить, чия помилка стоїть, а наступний випадок — що
  // такої помилки успіх сторінки не знімає.
  it.each([
    ["refresh", "before the answer"],
    ["refresh", "by the answer"],
    ["re-read", "before the answer"],
    ["re-read", "by the answer"],
  ] as const)(
    "after a failed page the discard limit of a %s, reached %s, is an error of the view",
    async (how, reached) => {
      const { core, fake, inspect } = setup({
        epoch: EB,
        limits: { windowPage: 2, revalidateIntervalMs: 10_000_000 },
      })
      const pass = (e: string) =>
        core.commit(
          (w) =>
            void w.apply(TASK, { rows: [], absent: [] }, core.readEpoch(), e),
          core.token()
        )
      pass(EA)
      pass(EB)
      seed(fake, 1, 6)
      const handle = core.view(win)
      watch(handle)
      await settle()
      fake.mode = "manual"
      handle.loadAfter()
      await settle()
      fake.take().fail("command.busy")
      await settle()
      expect(handle.getSnapshot()).toMatchObject({
        status: "error",
        error: { code: "command.busy" },
      })
      expect(subsetOf(core).errorOfPage).toBe(true)

      // Прохід рахує лише відповідь на читання, що стартувало після
      // попереднього: останнім проходом є або ця відповідь, або чужий прохід.
      for (let i = 1; i < DISCARDS_MAX; i++) pass(EA)
      if (how === "refresh") handle.refresh()
      else void core.revalidate(TASK, { visibleOnly: true }).catch(() => {})
      await settle()
      expect(fake.pending.length).toBeGreaterThan(0)
      if (reached === "before the answer") pass(EA)
      expect(inspect.versionEpochs().unavailable).toBe(
        reached === "before the answer"
      )
      fake.epoch = EA
      fake.deliverAll()
      await settle()
      expect(inspect.versionEpochs().unavailable).toBe(true)
      expect(handle.getSnapshot()).toMatchObject({
        status: "error",
        error: { code: "command.unavailable" },
      })
      expect(subsetOf(core).errorOfPage).toBe(false)
    }
  )

  it("a failed page, then the discard limit: a successful page keeps the error", async () => {
    const { core, fake } = setup({ limits: { windowPage: 2 } })
    seed(fake, 1, 6)
    const handle = core.view(win)
    watch(handle)
    await settle()
    fake.mode = "manual"
    handle.loadAfter()
    await settle()
    fake.take().fail("command.busy")
    await settle()
    failView(subsetOf(core), EPOCH_UNAVAILABLE, "view")
    handle.loadAfter()
    await settle()
    fake.take().answer()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 4))
    expect(handle.getSnapshot()).toMatchObject({
      status: "error",
      error: { code: "command.unavailable" },
    })
  })
})
