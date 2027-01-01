import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { OrderBy, ReadQuery } from "simetra/model"
import { coreInternals } from "../core"
import type { ViewHandle, ViewSpec } from "../types"
import { S, isKeys, isPage, key, keysIn, settle, watch } from "./core-support"
import {
  DEAL,
  addClient,
  addDeal,
  byClient,
  dealSetup,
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
        for (let n = 101; n <= 250; n++) fake.remove(DEAL, key(n))
      },
      {},
      [101, 250],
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

  it("a page without its bound parts its neighbours: a new row of the next one is seen", async () => {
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
    for (let n = 1; n <= 400; n++) {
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
    expect(h.fake.log.slice(lost).map(limitOf)).toEqual([100])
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
