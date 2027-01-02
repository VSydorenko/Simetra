import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { OrderBy, ReadQuery } from "simetra/model"
import { coreInternals } from "../core"
import { requireConfirmation } from "../readers"
import type { CoreSnapshot, ViewHandle, ViewSpec } from "../types"
import { S, isKeys, isPage, key, keysIn, settle, watch } from "./core-support"
import {
  CLIENT,
  DEAL,
  addClient,
  addDeal,
  byClient,
  clientKey,
  dealSetup,
  isCellsRead,
  roadSetup,
} from "./foreign-support"
import { T, grant, readRow, snapshotOf } from "./rights-support"

/*
 * Запити списку в порядку за полем через посилання (спека динамічних списків
 * §5.1 «Перечитування», «Межа часу», «Межі запиту»): кожен коштує базі повного
 * сортування, тож скільки їх і в якій черзі — частина поведінки. Фейк тримає
 * межу сервера: третє таке читання одного запиту він відмовляє.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

type Stand = ReturnType<typeof dealSetup>

const spec = (pageSize: number, orderBy: OrderBy = byClient()): ViewSpec => ({
  kind: "window",
  object: DEAL,
  orderBy,
  pageSize,
})
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => key(from + i))
const padded = (n: number) => String(n).padStart(4, "0")

/** A deal of the client of its own, named by `place`: the order of the list. */
const addAt = ({ fake }: Pick<Stand, "fake">, n: number, place = n * 10) => {
  addClient(fake, n, { name: `c${padded(place)}` })
  addDeal(fake, n, n)
}
/** Deals 1…n in the order of the list. */
const seed = (h: Pick<Stand, "fake">, n: number) => {
  for (let i = 1; i <= n; i++) addAt(h, i)
}

/** The list with `count` pages of `size` rows on the screen. */
const shown = async (h: Pick<Stand, "core">, size: number, count: number) => {
  const handle = h.core.view(spec(size))
  const { unsubscribe } = watch(handle)
  await settle()
  for (let i = 1; i < count; i++) {
    handle.loadAfter()
    await settle()
  }
  expect(keysIn(handle.getSnapshot())).toEqual(range(1, size * count))
  return { handle, unsubscribe }
}
const reread = async ({ core }: Pick<Stand, "core">) => {
  await core.revalidate(DEAL, { visibleOnly: true })
  await settle()
}
const subsetOf = ({ core }: Pick<Stand, "core">, size: number) =>
  coreInternals(core).registry.find(spec(size))!
const state = (handle: ViewHandle) => {
  const { status, hasNewRows, needsRefresh } = handle.getSnapshot()
  return { status, hasNewRows, needsRefresh }
}
const CALM = { status: "ready", hasNewRows: false, needsRefresh: false }
const limitOf = ({ query }: { query: ReadQuery | undefined }) =>
  query !== undefined && "limit" in query ? query.limit : undefined
/** The reads of the list since `from`, each in a request of its own. */
const sent = ({ fake }: Pick<Stand, "fake">, from: number) => {
  const reads = fake.log.slice(from)
  expect(new Set(reads.map(({ request }) => request)).size).toBe(reads.length)
  return reads
}

describe("the re-read of a list ordered through references", () => {
  it("ten pages: neighbours by one statement up to the limit, one request after another", async () => {
    const h = dealSetup()
    seed(h, 520)
    const { handle } = await shown(h, 50, 10)
    const before = h.fake.log.length
    h.fake.hold = () => true
    void h.core.revalidate(DEAL, { visibleOnly: true })
    for (const limit of [200, 200, 100]) {
      await settle()
      expect(h.fake.pending.map(limitOf)).toEqual([limit])
      h.fake.take().answer()
    }
    await settle()
    expect(sent(h, before)).toHaveLength(3)
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 500))
    // Рядки після краю прочитаного — не нові.
    expect(state(handle)).toEqual(CALM)
    expect(h.inspect.violations()).toEqual([])
  })

  it("an answer cut by the budget goes on from its last row, in every group", async () => {
    const h = dealSetup()
    seed(h, 510)
    const { handle } = await shown(h, 100, 5)
    const before = h.fake.log.length
    h.fake.responseRows = 70
    await reread(h)
    const reads = sent(h, before)
    expect(reads.map(limitOf)).toEqual([
      ...[200, 130, 60],
      ...[200, 130, 60],
      ...[100, 30],
    ])
    // Загублений рядок шва читали б за ключем.
    expect(reads.some(isKeys)).toBe(false)
    expect(state(handle)).toEqual(CALM)
  })

  it.each<[string, (h: Stand) => void, Partial<typeof CALM>, number[]]>([
    [
      "rows deleted in both groups: what lies past the edge is not new",
      ({ fake }) => {
        for (let n = 51; n <= 250; n++) fake.remove(DEAL, key(n))
      },
      {},
      [51, 250],
    ],
    [
      "a row that came into the first group is new",
      (h) => addAt(h, 900, 155),
      { hasNewRows: true },
      [],
    ],
    [
      "a row that came right at the seam is new",
      (h) => addAt(h, 900, 2005),
      { hasNewRows: true },
      [],
    ],
    [
      "a row that came past the edge is not",
      (h) => addAt(h, 900, 3005),
      {},
      [],
    ],
    [
      "a shown row that left for the end of the list stays where it stood",
      ({ fake }) =>
        void fake.edit("Catalog.Client", key(505), { name: "c9999" }),
      { needsRefresh: true },
      [],
    ],
  ])("%s", async (_, change, expected, [from, to] = []) => {
    const h = dealSetup()
    seed(h, 600)
    const { handle } = await shown(h, 100, 3)
    change(h)
    await reread(h)
    const { rows } = handle.getSnapshot()
    expect(rows.map((row) => row.key)).toEqual(range(1, 300))
    const removed = rows.filter((row) => row.state === "removed")
    expect(removed.map((row) => row.key)).toEqual(
      from === undefined ? [] : range(from, to!)
    )
    expect(state(handle)).toEqual({ ...CALM, ...expected })
    expect(h.inspect.violations()).toEqual([])
  })

  it("its last statement is newer than a read sent before it: the late answer of that one brings no older name", async () => {
    const h = dealSetup()
    seed(h, 400)
    const { handle } = await shown(h, 100, 3)
    h.fake.hold = (read) => isPage(read) || isCellsRead(read)
    void h.core.revalidate(DEAL, { visibleOnly: true })
    await settle()
    // Рядок останньої сторінки змінився, тож його клітинку читають поруч, ще зі
    // старою назвою.
    h.fake.edit(DEAL, key(250), { title: "new" })
    const other = h.core.view({ kind: "keys", object: DEAL, keys: [key(250)] })
    watch(other)
    await settle()
    other.refresh()
    await settle()
    expect(h.fake.pending.map(isCellsRead)).toEqual([false, true])
    const before = h.fake.clock
    const renamed = `c${padded(2501)}`
    h.fake.edit(CLIENT, clientKey(250), { name: renamed })
    for (const limit of [200, 100]) {
      const part = h.fake.take(isPage)
      expect(limitOf(part)).toBe(limit)
      part.answer()
      await settle()
    }
    const name = () =>
      handle.getSnapshot().cells!.get(key(250))!.values["client.name"]
    expect(name()).toBe(renamed)
    h.fake.take().answer(before)
    await settle()
    expect(h.fake.pending).toEqual([])
    expect(name()).toBe(renamed)
  })

  it("a page without its bound is read on from the one before it: a new row of the next one is seen", async () => {
    const h = dealSetup()
    seed(h, 8)
    const { handle } = await shown(h, 2, 3)
    const s = subsetOf(h, 2)
    s.window = {
      ...s.window!,
      pages: s.window!.pages.map((page, i) =>
        i === 1 ? { ...page, lower: { kind: "unread" } } : page
      ),
    }
    addAt(h, 900, 55)
    await reread(h)
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 6))
    expect(state(handle)).toEqual({ ...CALM, hasNewRows: true })
  })
})

describe("what is left of a re-read nobody waits for", () => {
  /** A re-read of two requests; the first one waits for its answer. */
  const halfway = async () => {
    const h = dealSetup()
    seed(h, 400)
    const opened = await shown(h, 100, 3)
    const before = h.fake.log.length
    h.fake.hold = () => true
    void h.core.revalidate(DEAL, { visibleOnly: true })
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    const reads = () => h.fake.log.slice(before).length
    return { h, ...opened, reads }
  }

  it("is not sent once the person looks at another order; shown again, the list is read whole", async () => {
    const { h, handle, unsubscribe, reads } = await halfway()
    unsubscribe()
    h.fake.take().answer()
    await settle()
    expect(reads()).toBe(1)
    h.fake.hold = undefined
    watch(handle)
    await settle()
    expect(reads()).toBe(3)
    expect(state(handle)).toEqual(CALM)
  })

  it("is not sent once the view is released", async () => {
    const { h, unsubscribe, reads } = await halfway()
    unsubscribe()
    await vi.advanceTimersByTimeAsync(1_100)
    h.fake.take().answer()
    await settle()
    expect(reads()).toBe(1)
  })

  it("is not sent once the view is released, though nobody looked at it from the start", async () => {
    const h = dealSetup()
    seed(h, 400)
    const { unsubscribe } = await shown(h, 100, 3)
    unsubscribe()
    const before = h.fake.log.length
    h.fake.hold = () => true
    h.core.commit((w) => w.hide(DEAL, [key(3)]), h.core.token())
    await settle()
    const lists = () => h.fake.log.slice(before).filter(isPage).length
    expect(lists()).toBe(1)
    await vi.advanceTimersByTimeAsync(1_100)
    h.fake.take(isPage).answer()
    await settle()
    expect(lists()).toBe(1)
  })

  it("is not sent once the person asked for the list anew", async () => {
    const { h, handle, reads } = await halfway()
    handle.refresh()
    await settle()
    expect(h.fake.pending.map(limitOf)).toEqual([200, 100])
    h.fake.take().answer()
    await settle()
    expect(reads()).toBe(2)
    h.fake.take().answer()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 100))
  })

  it("is not sent once a row was purged: the answer writes nothing, and the list is read anew", async () => {
    const { h, handle, reads } = await halfway()
    h.fake.remove(DEAL, key(250))
    h.core.commit((w) => w.purge(DEAL, { keys: [key(250)] }), h.core.token())
    const old = h.fake.take()
    h.fake.hold = (read) => limitOf(read) === 100
    old.answer()
    await settle()
    // Один запит старого перечитування й обидва нового.
    expect(reads()).toBe(3)
    h.fake.take().answer()
    await settle()
    expect(keysIn(handle.getSnapshot())).not.toContain(key(250))
    expect(state(handle)).toEqual(CALM)
  })

  it("is not sent once the right to an object of the path is lost, and writes no name", async () => {
    const h = roadSetup()
    const deals = readRow(S, { object: "deal" })
    const clients = readRow(T, { object: "client" })
    grant(h.fake, snapshotOf([deals, clients]))
    h.fake.setVisibleScopes([S, T, null])
    for (let n = 1; n <= 500; n++) {
      addClient(h.fake, n, { org: T, name: `c${padded(n * 10)}` })
      addDeal(h.fake, n, n)
    }
    const { handle } = await shown(h, 100, 3)
    h.road.stops = () => true
    const before = h.fake.log.length
    void h.core.revalidate(DEAL, { visibleOnly: true })
    await settle()
    expect(h.road.waiting).toHaveLength(1)
    grant(h.fake, snapshotOf([deals]))
    h.fake.setVisibleScopes([S, null])
    h.core.requestRights()
    await settle()
    const lost = h.fake.log.length
    h.road.waiting[0]!()
    await settle()
    // Старий ряд запитів скінчився: далі йде перший запит нового.
    expect(h.fake.log.slice(before, lost).filter(isPage)).toHaveLength(1)
    // Меж сторінок уже немає, тож усі читаються підряд, скільки дає один запит.
    expect(h.fake.log.slice(lost).map(limitOf)).toEqual([200])
    const cells = JSON.stringify([...subsetOf(h, 100).cells])
    expect(cells).not.toContain('"c0')
    h.road.stops = undefined
    for (const go of h.road.waiting) go()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 300))
    expect(JSON.stringify([...subsetOf(h, 100).cells])).not.toContain('"c0')
  })
})

describe("the action of a person", () => {
  it("the next page goes at once past a re-read under way, and both are written", async () => {
    const h = dealSetup()
    seed(h, 400)
    const { handle } = await shown(h, 100, 3)
    h.fake.hold = () => true
    void h.core.revalidate(DEAL, { visibleOnly: true })
    await settle()
    handle.loadAfter()
    await settle()
    expect(h.fake.pending.map(limitOf)).toEqual([200, 100])
    h.fake.take(1).answer()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 400))
    h.fake.edit("Catalog.Client", key(501), { name: "c0011" })
    h.fake.hold = undefined
    h.fake.take().answer()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 400))
    expect(handle.getSnapshot().cells!.get(key(1))!.values).toEqual({
      "client.name": "c0011",
    })
    expect(state(handle)).toEqual({ ...CALM, needsRefresh: true })
  })
})

describe("a read over the time of the database", () => {
  const NARROW = { code: "command.timeout", reason: "narrow-filter" } as const
  const PLAIN = { code: "command.timeout" } as const
  const INTERVAL = 100_000
  const isList = (read: { query: ReadQuery | undefined }) =>
    isPage(read) || isCellsRead(read)

  const stand = async () => {
    const h = dealSetup({ limits: { revalidateIntervalMs: INTERVAL } })
    seed(h, 6)
    const opened = await shown(h, 2, 2)
    return { h, ...opened, s: subsetOf(h, 2) }
  }
  type Ready = Awaited<ReturnType<typeof stand>>
  const failOn = async (
    h: Stand,
    start: () => void,
    error: typeof NARROW | typeof PLAIN
  ) => {
    h.fake.hold = isList
    start()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    h.fake.take().fail(error)
    h.fake.hold = undefined
    await settle()
  }
  /** A foreign change of a deal reaches the store past the list. */
  const touch = ({ h }: Ready) => {
    h.fake.edit(DEAL, key(1), { title: "new" })
    const other = h.core.view({ kind: "keys", object: DEAL, keys: [key(1)] })
    other.subscribe(() => {})
  }
  const starts: [string, (r: Ready) => void][] = [
    [
      "a whole re-read",
      ({ h }) => void h.core.revalidate(DEAL, { visibleOnly: true }),
    ],
    ["a page", ({ handle }) => handle.loadAfter()],
    ["a read of the cells", touch],
  ]

  /** Everything the system has to read a view by. */
  const pushAll = async ({ h, handle, s, unsubscribe }: Ready) => {
    h.core.commit(() => {
      requireConfirmation(s, coreInternals(h.core).epochs.next())
    }, h.core.token())
    await settle()
    h.fake.edit(DEAL, key(2), { title: "newer" })
    await h.core.revalidate(DEAL, { visibleOnly: true })
    h.core.commit((w) => w.hide(DEAL, [key(3)]), h.core.token())
    await settle()
    h.core.suspend()
    await vi.advanceTimersByTimeAsync(INTERVAL)
    h.core.resume()
    await settle()
    unsubscribe()
    watch(handle)
    await vi.advanceTimersByTimeAsync(3 * INTERVAL)
  }

  it.each(starts)(
    "%s: the rows stay, the error is on the view, and only a person reads again",
    async (_, start) => {
      const r = await stand()
      const { h, handle } = r
      await failOn(h, () => start(r), NARROW)
      expect(keysIn(handle.getSnapshot())).toEqual(range(1, 4))
      expect(handle.getSnapshot()).toMatchObject({
        status: "error",
        error: NARROW,
      })
      const before = h.fake.log.filter(isList).length
      await pushAll(r)
      expect(h.fake.log.filter(isList)).toHaveLength(before)
      expect(handle.getSnapshot()).toMatchObject({
        status: "error",
        error: NARROW,
      })
      handle.refresh()
      await settle()
      expect(h.fake.log.filter(isList)).toHaveLength(before + 1)
      expect(state(handle)).toEqual(CALM)
      expect(handle.getSnapshot().error).toBeUndefined()
      // Далі список живе, як завжди.
      await vi.advanceTimersByTimeAsync(1.1 * INTERVAL)
      expect(h.fake.log.filter(isList)).toHaveLength(before + 2)
    }
  )

  it.each(starts)(
    "%s: without the reason the system repeats it as before",
    async (_, start) => {
      const r = await stand()
      const { h, handle } = r
      await failOn(h, () => start(r), PLAIN)
      await vi.advanceTimersByTimeAsync(1.1 * INTERVAL)
      expect(state(handle).status).toBe("ready")
    }
  )

  it.each([
    ["narrow-filter: waits for the person", NARROW, 1],
    ["a plain timeout: the pause repeats it", PLAIN, 2],
  ])("the first load, %s", async (_, error, reads) => {
    const h = dealSetup({ limits: { revalidateIntervalMs: INTERVAL } })
    seed(h, 2)
    const handle = h.core.view(spec(2))
    await failOn(h, () => void watch(handle), error)
    await vi.advanceTimersByTimeAsync(INTERVAL / 5)
    h.core.suspend()
    h.core.resume()
    await settle()
    expect(h.fake.log.filter(isList)).toHaveLength(reads)
    handle.refresh()
    await settle()
    expect(state(handle)).toEqual(CALM)
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 2))
  })

  it("the page asked for again lifts it", async () => {
    const r = await stand()
    await failOn(r.h, () => r.handle.loadAfter(), NARROW)
    r.handle.loadAfter()
    await settle()
    expect(keysIn(r.handle.getSnapshot())).toEqual(range(1, 6))
    expect(state(r.handle)).toEqual(CALM)
  })

  it("a re-read dropped by a purge is not repeated over it", async () => {
    const r = await stand()
    const { h, handle } = r
    h.fake.hold = isList
    void h.core.revalidate(DEAL, { visibleOnly: true })
    await settle()
    handle.loadAfter()
    await settle()
    h.fake.take(1).fail(NARROW)
    await settle()
    h.core.commit((w) => w.purge(DEAL, { keys: [key(4)] }), h.core.token())
    const before = h.fake.log.filter(isList).length
    h.fake.hold = undefined
    h.fake.take().answer()
    await settle()
    expect(h.fake.log.filter(isList)).toHaveLength(before)
    expect(handle.getSnapshot()).toMatchObject({ error: NARROW })
  })

  it("the page of the server is not read over it either, when it is shown again", async () => {
    const server = dealSetup()
    seed(server, 2)
    await shown(server, 2, 1)
    const html = JSON.parse(
      JSON.stringify(server.core.dehydrate())
    ) as CoreSnapshot
    const h = dealSetup()
    seed(h, 2)
    h.core.hydrate(html)
    const handle = h.core.view(spec(2))
    const { unsubscribe } = watch(handle)
    await failOn(h, () => void h.core.endHydration(), NARROW)
    expect(handle.getSnapshot()).toMatchObject({ error: NARROW })
    const before = h.fake.log.length
    unsubscribe()
    watch(handle)
    await settle()
    expect(h.fake.log).toHaveLength(before)
  })
})

describe("the interval of a long list ordered through references", () => {
  const INTERVAL = 100_000
  const stand = async (count: number) => {
    const h = dealSetup({ limits: { revalidateIntervalMs: INTERVAL } })
    for (let n = 1; n <= 1_010; n++) addAt(h, n, n)
    const { handle } = await shown(h, 100, count)
    let from = h.fake.log.length
    /** The reads of the list since the last call. */
    const reads = () => {
      const { length } = h.fake.log.slice(from).filter(isPage)
      from = h.fake.log.length
      return length
    }
    return { h, handle, reads }
  }

  it.each([
    [1, 1, 1],
    [2, 1, 1],
    [3, 2, 2],
    [10, 5, 5],
  ])(
    "%i pages of 100 rows are read again after %i intervals, by %i statements",
    async (count, intervals, statements) => {
      const { reads } = await stand(count)
      for (let i = 0; i < 2; i++) {
        await vi.advanceTimersByTimeAsync(intervals * INTERVAL - 1)
        expect(reads()).toBe(0)
        await vi.advanceTimersByTimeAsync(1)
        expect(reads()).toBe(statements)
      }
    }
  )

  it("opened anew from the first page, it waits for one interval again", async () => {
    const { handle, reads } = await stand(10)
    handle.refresh()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(1, 100))
    expect(reads()).toBe(1)
    await vi.advanceTimersByTimeAsync(INTERVAL)
    expect(reads()).toBe(1)
  })

  it("is not taken along by the tick of another view", async () => {
    const { h, reads } = await stand(10)
    const cards = { kind: "keys", object: DEAL, keys: [key(1)] } as const
    watch(h.core.view(cards))
    await settle()
    await vi.advanceTimersByTimeAsync(INTERVAL)
    expect(h.fake.log.filter(isKeys)).toHaveLength(2)
    expect(reads()).toBe(0)
  })

  it.each<[string, (h: Stand, handle: ViewHandle) => void, number]>([
    [
      "coming back to the tab",
      ({ core }) => {
        core.suspend()
        core.resume()
      },
      5,
    ],
    [
      "a requirement",
      (h) =>
        void h.core.commit(() => {
          const { epochs } = coreInternals(h.core)
          requireConfirmation(subsetOf(h, 100), epochs.next())
        }, h.core.token()),
      5,
    ],
    [
      "a signal",
      ({ core }) => void core.revalidate(DEAL, { visibleOnly: true }),
      5,
    ],
    [
      "a caller with an age of its own",
      ({ core }) =>
        void core.revalidate(DEAL, { visibleOnly: true, minAgeMs: 15_000 }),
      5,
    ],
    ["the person", (_, handle) => handle.refresh(), 1],
  ])("%s does not wait for it", async (_, ask, statements) => {
    const { h, handle, reads } = await stand(10)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(reads()).toBe(0)
    ask(h, handle)
    await settle()
    expect(reads()).toBe(statements)
  })
})
