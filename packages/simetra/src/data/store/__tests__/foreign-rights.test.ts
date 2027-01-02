import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { channelTopic, type RightsSnapshot } from "simetra/model"
import { SCOPE_KIND_ID } from "../../../model/runtime/__tests__/entries"
import { coreInternals } from "../core"
import { orderPathObjects } from "../forms"
import { createFakeSignalTransport } from "../testing/fake-signal-transport"
import type { CoreSnapshot, ViewHandle, ViewSpec } from "../types"
import { ORG, S, isPage, key, keysIn, settle, watch } from "./core-support"
import {
  CLIENT,
  COUNTRY,
  DEAL,
  DEAL_OBJECTS_R,
  addClient,
  addDeal,
  byClient,
  clientKey,
  deal,
  isCellsRead,
  roadSetup,
} from "./foreign-support"
import { T, grant, orgRoot, readRow, snapshotOf } from "./rights-support"

/*
 * Список у порядку за назвою країни клієнта угоди: угода → клієнт → країна.
 * Країна живе у власному скоупі, тож право на неї зникає окремо. `include`
 * немає, і рядків клієнтів чи країн у сховищі немає: назви тримає лише вигляд
 * (спека динамічних списків §5.1 «Зміна прав», §6).
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

type Stand = ReturnType<typeof stand>
const NAME = "client.country.name"
const spec: ViewSpec = {
  kind: "window",
  object: DEAL,
  orderBy: byClient("asc", NAME),
  pageSize: 2,
}

const deals = readRow(S, { object: "deal" })
const clients = readRow(S, { object: "client" })
const countries = readRow(T, { object: "country" })
const ALL = snapshotOf([deals, clients, countries])
const NO_COUNTRY = snapshotOf([deals, clients])
const NO_CLIENT = snapshotOf([deals, countries])

/** A read of missing cells on the wire: by keys, in the order of the list. */
const isCellsPart = (query: unknown) =>
  "orderBy" in (query as object) && JSON.stringify(query).includes('"op":"in"')

/** The stand of {@link roadSetup} with every right of the path. */
function stand(options?: Parameters<typeof roadSetup>[0]) {
  const h = roadSetup(options)
  grant(h.fake, ALL)
  h.fake.setVisibleScopes([S, T, null])
  return h
}

/** Deals 1…n, each with a client and a country of its own, in the order of the names. */
const seed = (h: Pick<Stand, "fake">, n: number) => seedMore(h, 1, n)
const seedMore = ({ fake }: Pick<Stand, "fake">, from: number, to: number) => {
  for (let i = from; i <= to; i++) {
    fake.insert(COUNTRY, { ref: key(900 + i), org: T, name: `land${i}` })
    addClient(fake, i, { country: key(900 + i) })
    addDeal(fake, i, i)
  }
}
const open = async ({ core }: Pick<Stand, "core">) => {
  const handle = core.view(spec)
  const { unsubscribe } = watch(handle)
  await settle()
  expect(handle.getSnapshot().status).toBe("ready")
  return { handle, unsubscribe }
}
const scroll = async (handle: ViewHandle) => {
  handle.loadAfter()
  await settle()
}
const reread = async ({ core }: Pick<Stand, "core">) => {
  await core.revalidate(DEAL, { visibleOnly: true })
  await settle()
}
const change = async (
  { core, fake }: Pick<Stand, "core" | "fake">,
  rights: RightsSnapshot,
  ...visible: string[]
) => {
  grant(fake, rights)
  fake.setVisibleScopes([...visible, null])
  core.requestRights()
  await settle()
}
const lose = (h: Pick<Stand, "core" | "fake">) => change(h, NO_COUNTRY, S)

const subsetOf = ({ core }: Pick<Stand, "core">) =>
  coreInternals(core).registry.find(spec)!
/** Each place of the view that may hold a name, apart. */
const held = (h: Pick<Stand, "core">) => {
  const s = subsetOf(h)
  const has = (value: unknown) => JSON.stringify(value).includes("land")
  return {
    cells: has([...s.cells]),
    places: has([...s.placement]),
    bounds: has(s.window!.pages),
    frontier: has(s.window!.frontier),
    snapshot: has([...(s.snapshot?.cells ?? [])]),
    html: has(h.core.dehydrate()),
  }
}
const NOTHING = {
  ...{ cells: false, places: false, bounds: false },
  ...{ frontier: false, snapshot: false, html: false },
}
const stored = ({ core }: Pick<Stand, "core">, object: string) =>
  coreInternals(core).objects.get(object as `Catalog.${string}`)!.rows.size
const cellsOf = (handle: ViewHandle) =>
  handle.getSnapshot().rows.map((row) => {
    const cells = handle.getSnapshot().cells!.get(row.key)
    return cells === undefined
      ? "not read"
      : cells.hidden?.includes(NAME) === true
        ? "no access"
        : cells.values[NAME]
  })
/** Every read of the list: its pages and its rows by key. */
const isListRead = (read: Parameters<typeof isPage>[0]) =>
  isPage(read) || isCellsRead(read)
const listReads = ({ fake }: Pick<Stand, "fake">) =>
  fake.log.filter(isListRead).length
const cellReads = ({ fake }: Pick<Stand, "fake">) =>
  fake.log.filter(isCellsRead).length
const range = (n: number) => Array.from({ length: n }, (_, i) => key(i + 1))

/** Two pages and a cursor the view took from a page that brought nothing new. */
async function shown() {
  const h = stand()
  seed(h, 7)
  const { handle, unsubscribe } = await open(h)
  await scroll(handle)
  // Угода з уже прочитаного діапазону переїхала далі: сторінка несе лише її.
  const s = subsetOf(h)
  const { lower } = s.window!.pages[1]!
  if (lower.kind !== "after") throw new Error("the second page has its bound")
  s.window = { ...s.window!, frontier: { after: lower.cursor } }
  expect(held(h)).toEqual({
    ...{ cells: true, places: true, bounds: true },
    ...{ frontier: true, snapshot: true, html: true },
  })
  expect([stored(h, CLIENT), stored(h, COUNTRY)]).toEqual([0, 0])
  return { h, handle, unsubscribe }
}

describe("the right to an object on the path is lost", () => {
  it.each([
    ["the second step", NO_COUNTRY, [S]],
    ["the intermediate step", NO_CLIENT, [T]],
  ])(
    "%s: no name is left in the view, the rows stay, and the cells are read again",
    async (_, rights, visible) => {
      const { h, handle } = await shown()
      h.fake.hold = isListRead
      const before = listReads(h)
      // Видимість фейка — за скоупами: угоди лишаються видимими в обох випадках.
      await change(h, rights, ...new Set([S, ...visible]))
      expect(held(h)).toEqual(NOTHING)
      expect(keysIn(handle.getSnapshot())).toEqual(range(4))
      expect(cellsOf(handle)).toEqual(Array(4).fill("not read"))
      expect(handle.getSnapshot()).toMatchObject({
        status: "ready",
        needsRefresh: false,
      })
      // Одне повне перечитування, окремого читання клітинок поруч немає.
      expect([listReads(h) - before, cellReads(h)]).toEqual([1, 0])
    }
  )

  it("after the loss of every name: one re-read, the list pages on and shows every row once", async () => {
    const { h, handle } = await shown()
    const before = listReads(h)
    await lose(h)
    expect([listReads(h) - before, cellReads(h)]).toEqual([1, 0])
    expect(cellsOf(handle)).toEqual(Array(4).fill("no access"))
    expect(subsetOf(h).window!.pages.map(({ lower }) => lower.kind)).toEqual([
      "start",
      "after",
    ])
    await scroll(handle)
    await scroll(handle)
    expect(keysIn(handle.getSnapshot())).toEqual(range(7))
    expect(handle.getSnapshot()).toMatchObject({
      atEnd: true,
      needsRefresh: false,
      hasNewRows: false,
    })
    await reread(h)
    expect(keysIn(handle.getSnapshot())).toEqual(range(7))
    expect(handle.getSnapshot().hasNewRows).toBe(false)
    expect(held(h)).toEqual(NOTHING)
    expect(h.inspect.violations()).toEqual([])
  })

  it("a view nobody looks at loses them too, and reads only when shown", async () => {
    const { h, unsubscribe } = await shown()
    unsubscribe()
    const before = listReads(h)
    await lose(h)
    expect(held(h)).toEqual(NOTHING)
    expect(listReads(h)).toBe(before)
    const again = h.core.view(spec)
    watch(again)
    await settle()
    expect([listReads(h) - before, cellReads(h)]).toEqual([1, 0])
    expect(cellsOf(again)).toEqual(Array(4).fill("no access"))
  })

  const starts: [string, (h: Stand, handle: ViewHandle) => void][] = [
    [
      "a page",
      (h, handle) => {
        // Від краю, а не від удаваного курсора: відповідь несе нові рядки з назвами.
        const s = subsetOf(h)
        s.window = { ...s.window!, frontier: {} }
        handle.loadAfter()
      },
    ],
    [
      "a whole re-read",
      (h) => void h.core.revalidate(DEAL, { visibleOnly: true }),
    ],
    ["a load", (_, handle) => handle.refresh()],
  ]
  it.each(starts)(
    "%s in flight does not bring the names back",
    async (_, start) => {
      const { h, handle } = await shown()
      h.road.stops = () => true
      start(h, handle)
      await settle()
      expect(h.road.waiting).toHaveLength(1)
      const [answer] = h.road.waiting
      // Запит у польоті тримає й частину прав: знімок іде сам.
      await lose(h)
      expect(held(h)).toEqual(NOTHING)
      answer!()
      await settle()
      expect(held(h)).toEqual(NOTHING)
      h.road.stops = undefined
      for (const go of h.road.waiting) go()
      await settle()
      expect(held(h)).toEqual(NOTHING)
      expect(cellsOf(handle)).not.toContain("not read")
    }
  )

  it("a read of the cells in flight does not bring them back either", async () => {
    const { h, handle } = await shown()
    h.road.stops = isCellsPart
    await touch(h, 1)
    expect(h.road.waiting).toHaveLength(1)
    h.road.stops = () => true
    await lose(h)
    expect(h.road.waiting).toHaveLength(2)
    h.road.waiting[0]!()
    await settle()
    expect(held(h)).toEqual(NOTHING)
    h.road.waiting[1]!()
    await settle()
    expect(cellsOf(handle)).toEqual(Array(4).fill("no access"))
  })

  it("the page that was in flight is asked for again once the cells are read", async () => {
    const { h, handle } = await shown()
    h.road.stops = () => true
    handle.loadAfter()
    await settle()
    h.road.stops = undefined
    await lose(h)
    expect(keysIn(handle.getSnapshot())).toEqual(range(6))
  })

  it("the channel of the object refuses: the names go before a new snapshot comes", async () => {
    const transport = createFakeSignalTransport()
    const h = stand({ signals: transport })
    seed(h, 2)
    const { handle } = await open(h)
    h.fake.hold = isListRead
    h.fake.holdRights = true
    const rights = channelTopic({
      ...{ kind: "rights", scopeKindId: SCOPE_KIND_ID, scope: T },
    })
    expect(transport.subscribed().has(rights)).toBe(true)
    transport.fail({ kind: "auth", channel: rights })
    await settle()
    expect(held(h)).toEqual(NOTHING)
    expect(keysIn(handle.getSnapshot())).toEqual(range(2))
  })

  it("the right comes back: the hidden cells are read again", async () => {
    const { h, handle } = await shown()
    await lose(h)
    await change(h, ALL, S, T)
    expect(cellsOf(handle)).toEqual(["land1", "land2", "land3", "land4"])
    expect(handle.getSnapshot().needsRefresh).toBe(false)
  })

  it("the window of a created root closes without the right: its names go, though the snapshot is the same", async () => {
    const h = stand({
      isApart: true,
      objects: [...DEAL_OBJECTS_R.slice(0, 3), orgRoot],
    })
    seed(h, 1)
    watch(h.core.view({ kind: "full", object: ORG }))
    await settle()
    // Знімок після створення читається сам: вікно стоїть, доки він у дорозі.
    h.fake.holdRights = true
    const created = await h.core.create(ORG, {}).settled
    const root = created.ok ? created.key! : ""
    await settle()
    // Країна в новому скоупі: творець її бачить, хоч знімок про скоуп не знає.
    h.fake.edit(COUNTRY, key(901), { org: root })
    h.fake.setVisibleScopes([S, T, root, null])
    const { handle } = await open(h)
    expect(cellsOf(handle)).toEqual(["land1"])
    h.fake.hold = isListRead
    h.fake.setVisibleScopes([S, T, null])
    const version = h.core.rights()!.rightsVersion
    h.fake.releaseRights()
    await settle()
    expect(h.core.rights()!.rightsVersion).toBe(version)
    expect(held(h)).toEqual(NOTHING)
  })

  it("rights to another object change nothing here", async () => {
    const { h, handle } = await shown()
    const before = handle.getSnapshot()
    await change(
      h,
      snapshotOf([...ALL.rights, readRow(S, { object: "organization" })]),
      ...[S, T]
    )
    expect(handle.getSnapshot()).toBe(before)
  })

  it("only some names go out of sight: the row stays in place, and «update» is offered", async () => {
    const h = stand()
    seed(h, 3)
    // Країна першої угоди — у скоупі, який лишається.
    h.fake.edit(COUNTRY, key(902), { org: S })
    h.fake.edit(COUNTRY, key(903), { org: S })
    const { handle } = await open(h)
    await lose(h)
    expect(cellsOf(handle)).toEqual(["no access", "land2"])
    expect(keysIn(handle.getSnapshot())).toEqual(range(2))
    expect(handle.getSnapshot().needsRefresh).toBe(true)
  })

  describe("only the last shown name goes out of sight", () => {
    /** Seven deals, four shown; only the country of the fourth is in the scope that goes. */
    const lastHidden = async () => {
      const h = stand()
      seed(h, 7)
      for (const n of [1, 2, 3, 5, 6, 7])
        h.fake.edit(COUNTRY, key(900 + n), { org: S })
      const { handle } = await open(h)
      await scroll(handle)
      return { h, handle }
    }

    it("the rows that now stand before it are told of at once, without a scroll or the interval", async () => {
      const { h, handle } = await lastHidden()
      await lose(h)
      expect(cellsOf(handle)).toEqual(["land1", "land2", "land3", "no access"])
      expect(keysIn(handle.getSnapshot())).toEqual(range(4))
      expect(handle.getSnapshot().hasNewRows).toBe(true)
    })

    it("a page asked for at once does not end the list in silence", async () => {
      const { h, handle } = await lastHidden()
      const loss = lose(h)
      handle.loadAfter()
      await loss
      await scroll(handle)
      const snapshot = handle.getSnapshot()
      // Далі «немає доступу» рядків справді немає, а пропущені названо.
      expect(keysIn(snapshot)).toEqual(range(4))
      expect(snapshot).toMatchObject({ atEnd: true, hasNewRows: true })
      handle.showNew()
      await settle()
      for (let i = 0; i < 3; i++) await scroll(handle)
      expect([...keysIn(handle.getSnapshot())].sort()).toEqual(range(7))
    })

    it("the right comes back: the end proved without it is no end any more", async () => {
      const { h, handle } = await lastHidden()
      await lose(h)
      await scroll(handle)
      expect(handle.getSnapshot().atEnd).toBe(true)
      await change(h, ALL, S, T)
      // Сторінку за колишнім кінцем ядро просить саме; далі гортає людина.
      expect(keysIn(handle.getSnapshot())).toEqual(range(6))
      expect(handle.getSnapshot().atEnd).toBe(false)
      await scroll(handle)
      expect(keysIn(handle.getSnapshot())).toEqual(range(7))
      expect(handle.getSnapshot().atEnd).toBe(true)
    })
  })

  describe("the end of a list that fits the screen is proved again without the host", () => {
    const MORE = snapshotOf([...ALL.rights, readRow(S, { object: "country" })])
    it.each<[string, number, RightsSnapshot, string[]]>([
      ["lost, an empty list", 0, NO_COUNTRY, [S]],
      ["lost, three rows", 3, NO_COUNTRY, [S]],
      ["only added, an empty list", 0, MORE, [S, T]],
      ["only added, three rows", 3, MORE, [S, T]],
    ])("%s", async (_, rows, rights, visible) => {
      const h = stand()
      seed(h, rows)
      const { handle } = await open(h)
      for (let i = 0; i < 2 && handle.getSnapshot().atEnd === false; i++)
        await scroll(handle)
      expect(handle.getSnapshot().atEnd).toBe(true)
      const before = listReads(h)
      h.fake.hold = isListRead
      await change(h, rights, ...visible)
      // Доказ справді зник, а не пережив зміну.
      expect(handle.getSnapshot().atEnd).toBe(false)
      h.fake.hold = undefined
      while (h.fake.pending.length > 0) h.fake.take().answer()
      await settle()
      expect(handle.getSnapshot()).toMatchObject({
        ...{ status: "ready", atEnd: true },
        ...{ hasNewRows: false, needsRefresh: false },
      })
      expect(keysIn(handle.getSnapshot())).toEqual(range(rows))
      // Перечитування й сторінка, що доводить кінець, — і більше нічого.
      expect(listReads(h) - before).toBe(2)
      await vi.advanceTimersByTimeAsync(5_000)
      await settle()
      expect(listReads(h) - before).toBe(2)
    })
  })

  it("rights to the deals narrow with them: the page in flight is still asked for again", async () => {
    const { h, handle } = await shown()
    h.road.stops = () => true
    handle.loadAfter()
    await settle()
    h.road.stops = undefined
    // Той самий знімок міняє й факти прав самих угод.
    const own = readRow(T, { object: "deal" })
    await change(h, snapshotOf([...NO_COUNTRY.rights, own]), S)
    expect(keysIn(handle.getSnapshot())).toEqual(range(6))
    expect(held(h)).toEqual(NOTHING)
  })

  it("a purge of the pair while the list is loading anew: the old answer brings no name", async () => {
    const { h, handle } = await shown()
    h.road.stops = () => true
    handle.refresh()
    await settle()
    expect(h.road.waiting).toHaveLength(1)
    h.core.commit((w) => w.purge(COUNTRY, { scope: T }), h.core.token())
    h.road.waiting[0]!()
    await settle()
    expect(held(h)).toEqual(NOTHING)
    expect(keysIn(handle.getSnapshot())).toEqual(range(4))
    h.road.stops = undefined
    for (const go of h.road.waiting) go()
    await settle()
  })

  it("the own target of a reference field is an object of the path", () => {
    const { index } = stand().fake
    expect([
      ...orderPathObjects(
        index,
        index.byRef.get(DEAL)!,
        byClient("asc", "client.country")
      ),
    ]).toEqual([CLIENT, COUNTRY])
  })
})

describe("the first snapshot of the rights", () => {
  /** The server part of an SSR page, hydrated in a new core. */
  const hydrated = async (withRights: boolean) => {
    const server = stand({ rightsSnapshot: withRights })
    seed(server, 2)
    await open(server)
    const html = JSON.parse(
      JSON.stringify(server.core.dehydrate())
    ) as CoreSnapshot
    expect(JSON.stringify(html)).toContain("land1")
    const h = stand()
    seed(h, 2)
    h.core.hydrate(html)
    watch(h.core.view(spec))
    expect(held(h).cells).toBe(true)
    return h
  }
  it.each([
    ["narrower than the one of the page", true],
    ["of a page that had none", false],
  ])("%s: the names of the SSR page go with it", async (_, withRights) => {
    const h = await hydrated(withRights)
    h.fake.hold = () => true
    await lose(h)
    expect(held(h)).toEqual(NOTHING)
    expect(keysIn(h.core.view(spec).getSnapshot())).toEqual(range(2))
  })

  it("comes before the first page, in a request of its own: nothing is read twice", async () => {
    const h = stand()
    seed(h, 2)
    await open(h)
    expect(
      h.fake.requestParts.map((parts) => parts.map((p) => p.type))
    ).toEqual([["rights"], ["query"]])
  })

  it("its failure holds no page", async () => {
    const h = stand()
    seed(h, 2)
    h.fake.rightsError = { code: "command.unavailable" }
    const { handle } = await open(h)
    expect(h.fake.log.filter(isPage)).toHaveLength(1)
    // І далі: кожна сторінка не чекає нового читання прав.
    h.fake.holdRights = true
    await scroll(handle)
    expect(h.fake.log.filter(isPage)).toHaveLength(2)
    expect(h.fake.rightsReads).toHaveLength(1)
  })

  it("narrows the page another request read before it, though only the path has a right", async () => {
    // Угоду не судять рядки прав: назви прибирає лише право на країну.
    const objects = [deal, ...DEAL_OBJECTS_R.slice(1)]
    const h = stand({ isApart: true, objects })
    seed(h, 2)
    // Сторінка йде до знімка, лише коли перше читання прав збійнуло.
    h.fake.rightsError = { code: "command.unavailable" }
    h.road.stops = () => true
    const handle = h.core.view(spec)
    watch(handle)
    await settle()
    expect(h.road.waiting).toHaveLength(1)
    expect(h.fake.rightsReads).toHaveLength(1)
    h.fake.rightsError = undefined
    await lose(h)
    h.road.waiting[0]!()
    await settle()
    expect(held(h)).toEqual(NOTHING)
    h.road.stops = undefined
    for (const go of h.road.waiting) go()
    await settle()
    expect(cellsOf(handle)).toEqual(["no access", "no access"])
  })
})

describe("an answer older than the first snapshot", () => {
  it("does not show names the first snapshot no longer allows", async () => {
    // Право забрали між сторінкою й знімком: назви вона прочитала ще з ним.
    const objects = [deal, ...DEAL_OBJECTS_R.slice(1)]
    const h = stand({ isApart: true, objects })
    grant(h.fake, NO_COUNTRY)
    seed(h, 2)
    // Сторінка йде до знімка, лише коли перше читання прав збійнуло.
    h.fake.rightsError = { code: "command.unavailable" }
    h.road.stops = () => true
    const handle = h.core.view(spec)
    watch(handle)
    await settle()
    expect(h.road.waiting).toHaveLength(1)
    h.fake.rightsError = undefined
    h.core.requestRights()
    await settle()
    expect(h.core.rights()!.snapshot.rights).toEqual(NO_COUNTRY.rights)
    h.fake.setVisibleScopes([S, null])
    h.road.waiting[0]!()
    await settle()
    expect(held(h)).toEqual(NOTHING)
    h.road.stops = undefined
    for (const go of h.road.waiting) go()
    await settle()
    expect(cellsOf(handle)).toEqual(["no access", "no access"])
  })
})

/** A foreign change of deals reaches the store past the list. */
const touch = async (
  { core, fake }: Pick<Stand, "core" | "fake">,
  ...numbers: number[]
) => {
  for (const n of numbers) fake.edit(DEAL, key(n), { title: `new ${n}` })
  const other = core.view({
    kind: "keys",
    object: DEAL,
    keys: numbers.map(key),
  })
  const unsubscribe = other.subscribe(() => {})
  await settle()
  other.refresh()
  await settle()
  unsubscribe()
}

describe("the cells of a changed row are read again", () => {
  const ready = async (options?: Parameters<typeof stand>[0]) => {
    const h = stand(options)
    seed(h, 4)
    const opened = await open(h)
    await scroll(opened.handle)
    return { h, ...opened }
  }
  const moveDeal = ({ fake }: Stand, n: number, to: number) =>
    fake.edit(DEAL, key(n), { client: clientKey(to) })

  it("an own edit: not read, then one read, then «update» for another place", async () => {
    const { h, handle } = await ready()
    const own = h.core.update(
      DEAL,
      key(1),
      { client: clientKey(4) },
      { expectedVersion: h.fake.row(DEAL, key(1))!.version }
    )
    expect(cellsOf(handle)[0]).toBe("not read")
    expect(handle.getSnapshot().needsRefresh).toBe(false)
    // Доки запис летить, читання принесло б старе значення.
    expect(cellReads(h)).toBe(0)
    await settle()
    expect(await own.settled).toMatchObject({ ok: true })
    expect(cellReads(h)).toBe(1)
    expect(cellsOf(handle)).toEqual(["land4", "land2", "land3", "land4"])
    expect(keysIn(handle.getSnapshot())).toEqual(range(4))
    expect(handle.getSnapshot().needsRefresh).toBe(true)
  })

  it("the row moves on while the own edit is on its way: its cells wait for the edit", async () => {
    const sent: (() => void)[] = []
    const h = stand({
      server: (fake) => ({
        ...fake.server,
        run: async (command) => {
          await new Promise<void>((go) => sent.push(go))
          return fake.server.run(command)
        },
      }),
    })
    seed(h, 3)
    const { handle } = await open(h)
    const own = h.core.update(
      DEAL,
      key(1),
      { client: clientKey(3) },
      { expectedVersion: h.fake.row(DEAL, key(1))!.version }
    )
    await settle()
    expect(sent).toHaveLength(1)
    await touch(h, 1)
    expect(cellReads(h)).toBe(0)
    expect(cellsOf(handle)[0]).toBe("not read")
    sent[0]!()
    await own.settled
    await settle()
    // Запис за старою базою відхилено: рядок сервера показано, клітинку прочитано.
    expect(cellReads(h)).toBe(1)
    expect(cellsOf(handle)[0]).toBe("land1")
  })

  it("a refused edit waits for the person, its cell does not: the row shows what the server has", async () => {
    const { h, handle } = await ready()
    const { version } = h.fake.row(DEAL, key(1))!
    moveDeal(h, 1, 3)
    const own = h.core.update(
      DEAL,
      key(1),
      { client: clientKey(4) },
      { expectedVersion: version }
    )
    await settle()
    void own
    expect(handle.getSnapshot().rows[0]).toMatchObject({ state: "conflict" })
    expect(cellsOf(handle)[0]).toBe("land3")
  })

  it("the key is free again though its row is the same: the cell is shown at once", async () => {
    const { h, handle } = await ready()
    const { version } = h.fake.row(DEAL, key(1))!
    moveDeal(h, 1, 3)
    h.road.stops = () => true
    h.core.update(
      DEAL,
      key(1),
      { client: clientKey(4) },
      { expectedVersion: version }
    )
    await settle()
    // У дорозі стоїть перечитування ключа після відмови; рядок і клітинку
    // приносять інші читання.
    expect(h.road.waiting).toHaveLength(1)
    h.road.stops = undefined
    await touch(h, 1)
    await reread(h)
    expect(cellsOf(handle)[0]).toBe("not read")
    h.road.waiting[0]!()
    await settle()
    expect(cellsOf(handle)[0]).toBe("land3")
  })

  it("rows from another view: one read for all of them", async () => {
    const { h, handle } = await ready()
    for (const n of [1, 2, 3]) moveDeal(h, n, 4)
    await touch(h, 1, 2, 3)
    expect(cellReads(h)).toBe(1)
    expect(cellsOf(handle)).toEqual(Array(4).fill("land4"))
  })

  it("an own edit does not wait for the whole re-read under way: its cell is read beside it, once", async () => {
    const { h, handle } = await ready()
    h.fake.hold = (read) => isPage(read)
    const whole = h.core.revalidate(DEAL, { visibleOnly: true })
    await settle()
    const own = h.core.update(
      DEAL,
      key(1),
      { client: clientKey(2) },
      { expectedVersion: h.fake.row(DEAL, key(1))!.version }
    )
    await own.settled
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    expect(cellReads(h)).toBe(1)
    expect(cellsOf(handle)[0]).toBe("land2")
    h.fake.hold = undefined
    for (const read of [...h.fake.pending]) read.answer()
    await whole
    await settle()
    expect(cellReads(h)).toBe(1)
    expect(cellsOf(handle)[0]).toBe("land2")
  })

  it("the cells that were missing when the whole re-read started come with it: no read of their own", async () => {
    const { h, handle } = await ready()
    h.fake.hold = isCellsRead
    moveDeal(h, 1, 4)
    await touch(h, 1)
    h.fake.hold = isPage
    const whole = h.core.revalidate(DEAL, { visibleOnly: true })
    await settle()
    // Збій окремого читання: повне, що летить, стартувало вже за новим рядком.
    h.fake.take(isCellsRead).fail("command.unavailable")
    await settle()
    expect(cellReads(h)).toBe(1)
    h.fake.hold = undefined
    for (const read of [...h.fake.pending]) read.answer()
    await whole
    await settle()
    expect(cellReads(h)).toBe(1)
    expect(cellsOf(handle)[0]).toBe("land4")
  })

  it("a tick that starts a whole re-read asks for no cells beside it", async () => {
    const h = stand({ limits: { revalidateIntervalMs: 100_000 } })
    seed(h, 2)
    const { handle } = await open(h)
    await vi.advanceTimersByTimeAsync(95_000)
    moveDeal(h, 1, 2)
    await touch(h, 1)
    expect(cellReads(h)).toBe(0)
    expect(cellsOf(handle)).toEqual(["land2", "land2"])
  })

  it("rows that change while the cells are on their way wait for them: one read at a time", async () => {
    const { h, handle } = await ready()
    h.road.stops = isCellsPart
    moveDeal(h, 1, 4)
    await touch(h, 1)
    moveDeal(h, 2, 4)
    await touch(h, 2)
    expect(cellReads(h)).toBe(1)
    h.road.stops = undefined
    for (const go of h.road.waiting) go()
    await settle()
    expect(cellReads(h)).toBe(2)
    expect(cellsOf(handle)).toEqual(["land4", "land4", "land3", "land4"])
  })

  it("a failed read repeats by the pause of the view, not in a loop", async () => {
    const { h, handle } = await ready({
      limits: { revalidateIntervalMs: 100_000 },
    })
    moveDeal(h, 1, 4)
    h.fake.hold = (read) => isCellsRead(read) || isPage(read)
    const { length } = h.fake.log
    await touch(h, 1)
    const fail = async () => {
      while (h.fake.pending.length > 0)
        h.fake.take().fail("command.unavailable")
      await settle()
    }
    const reads = () =>
      h.fake.log.slice(length).filter((r) => isCellsRead(r) || isPage(r)).length
    expect(reads()).toBe(1)
    // Далі — повне перечитування за вимогою складу; його збій ставить паузу.
    await fail()
    const whole = reads()
    expect(whole).toBeGreaterThan(1)
    await fail()
    // І новий рядок паузи не обходить: його клітинку принесе те саме повне читання.
    moveDeal(h, 2, 4)
    await touch(h, 2)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(reads()).toBe(whole)
    h.fake.hold = undefined
    await vi.advanceTimersByTimeAsync(2_000)
    await settle()
    expect(cellsOf(handle)[0]).toBe("land4")
  })

  it("an answer that proves nothing is not asked for again until the row changes", async () => {
    const { h, handle } = await ready()
    // Репліка відстала: рядок старший за показаний, клітинок із ним не беруть.
    const before = h.fake.clock
    moveDeal(h, 1, 4)
    h.fake.hold = isCellsRead
    await touch(h, 1)
    const [read] = h.fake.pending
    h.fake.hold = undefined
    read!.answer(before)
    await settle()
    expect(cellReads(h)).toBe(1)
    expect(cellsOf(handle)[0]).toBe("not read")
    await reread(h)
    expect(cellsOf(handle)[0]).toBe("land4")
  })

  it("the last row moved to the end of the order: the next page goes on from a row in its place", async () => {
    const { h, handle } = await ready()
    seedMore(h, 5, 7)
    // Угоду 4 перевели на останню країну: за її новим місцем рядків уже немає.
    moveDeal(h, 4, 7)
    await touch(h, 4)
    subsetOf(h).atEnd = false
    await scroll(handle)
    expect(keysIn(handle.getSnapshot())).toEqual(range(6))
    expect(handle.getSnapshot().needsRefresh).toBe(true)
  })

  it("a hidden tab reads nothing until it is shown", async () => {
    const { h, handle } = await ready()
    h.core.suspend()
    await touch(h, 1)
    expect(cellReads(h)).toBe(0)
    h.core.resume()
    await settle()
    expect(cellReads(h)).toBe(1)
    expect(cellsOf(handle)[0]).toBe("land1")
  })

  it("a page the person asked for without a cursor comes by itself after the cells", async () => {
    const h = stand()
    seed(h, 4)
    const { handle } = await open(h)
    h.fake.hold = isCellsRead
    await touch(h, 1, 2)
    await scroll(handle)
    expect(keysIn(handle.getSnapshot())).toEqual(range(2))
    for (const read of [...h.fake.pending]) read.answer()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(4))
  })

  it("the whole re-read after the loss fails: the next one reads the list without its bounds, none is lost", async () => {
    const { h, handle } = await ready({
      limits: { revalidateIntervalMs: 100_000 },
    })
    h.fake.hold = isListRead
    await lose(h)
    expect(subsetOf(h).window!.pages[1]!.lower).toEqual({ kind: "unread" })
    h.fake.take().fail("command.unavailable")
    h.fake.hold = undefined
    await settle()
    expect(cellsOf(handle)).toEqual(Array(4).fill("not read"))
    await vi.advanceTimersByTimeAsync(10_500)
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(range(4))
    expect(cellsOf(handle)).toEqual(Array(4).fill("no access"))
    expect(subsetOf(h).window!.pages[1]!.lower.kind).toBe("after")
    expect(handle.getSnapshot()).toMatchObject({
      ...{ status: "ready", needsRefresh: false, hasNewRows: false },
    })
  })

  it("no page before the one without a bound: its rows are read by key", async () => {
    const { h, handle } = await ready()
    const s = subsetOf(h)
    s.window = {
      ...s.window!,
      atStart: false,
      pages: s.window!.pages.map((page) => ({
        ...page,
        lower: { kind: "unread" },
      })),
    }
    const before = listReads(h)
    await reread(h)
    expect([listReads(h) - before, cellReads(h)]).toEqual([1, 1])
    expect(keysIn(handle.getSnapshot())).toEqual(range(4))
    expect(subsetOf(h).window!.pages.map(({ lower }) => lower.kind)).toEqual([
      "from",
      "after",
    ])
  })
})
