import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { filterFitsPages, type OrderBy } from "simetra/model"
import { coreInternals } from "../core"
import { isForeignRead } from "../source"
import { derivedInputChanged } from "../sync/target-state"
import type { CoreSnapshot, ViewHandle, ViewSpec } from "../types"
import { S, isKeys, isPage, key, keysIn, settle, watch } from "./core-support"
import {
  CLIENT,
  COUNTRY,
  DEAL,
  EPOCH,
  HIDDEN_ORG,
  addClient,
  addDeal,
  byClient,
  clientKey,
  dealSetup,
  isCellsRead,
} from "./foreign-support"

/*
 * Вікно в порядку за полем через посилання (спека динамічних списків §5.1):
 * клітинки тримає вигляд, а не рядок сховища, тож у них свій стан «не
 * прочитана». Фейк рахує порядок сам, за своїми рядками цілей.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

type Stand = ReturnType<typeof dealSetup>
type Fake = Stand["fake"]
const NAME = "client.name"

const spec = (pageSize: number, orderBy = byClient()): ViewSpec => ({
  kind: "window",
  object: DEAL,
  orderBy,
  pageSize,
})
const keys = (...numbers: number[]) => numbers.map(key)
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i)

/** Deals 1…n, each of its own client, in the order of the client names. */
const seed = (fake: Fake, n: number) => {
  for (const i of range(1, n)) {
    addClient(fake, i, { name: `c${i}0` })
    addDeal(fake, i, i)
  }
}
const open = async ({ core }: Stand, view: ViewSpec) => {
  const handle = core.view(view)
  const { seen } = watch(handle)
  await settle()
  expect(handle.getSnapshot().status).toBe("ready")
  return { handle, seen }
}
const scroll = async (handle: ViewHandle) => {
  handle.loadAfter()
  await settle()
}
/** Scrolls while the list has more. */
const toTheEnd = async (handle: ViewHandle) => {
  // Межа: хибний курсор повертав би ту саму сторінку вічно.
  for (let i = 0; i < 20 && handle.getSnapshot().atEnd === false; i++)
    await scroll(handle)
  expect(handle.getSnapshot().atEnd).toBe(true)
}
/**
 * A foreign change of deals reaches the store past the list: their cells grow
 * old. The server holds the read of the cells until {@link reread}: here it is
 * the time in between that counts.
 */
const touch = async ({ core, fake }: Stand, ...numbers: number[]) => {
  fake.hold = isCellsRead
  for (const n of numbers) fake.edit(DEAL, key(n), { title: `new ${n}` })
  const cards = core.view({
    kind: "keys",
    object: DEAL,
    keys: keys(...numbers),
  })
  const unsubscribe = cards.subscribe(() => {})
  await settle()
  cards.refresh()
  await settle()
  unsubscribe()
}
const reread = async ({ core, fake }: Stand) => {
  fake.hold = undefined
  await core.revalidate(DEAL, { visibleOnly: true })
  await settle()
}
/** What the view tells of the client name of a deal. */
const cellOf = (handle: ViewHandle, n: number) => {
  const cells = handle.getSnapshot().cells!.get(key(n))
  if (cells === undefined) return "not read"
  return cells.hidden?.includes(NAME) === true
    ? "no access"
    : cells.values[NAME]
}
const subsetOf = ({ core }: Stand, view: ViewSpec) =>
  coreInternals(core).registry.find(view)!
const waits = (h: Stand, view: ViewSpec) =>
  coreInternals(h.core).registry.waitsForCells(subsetOf(h, view))
const pages = (fake: Fake) => fake.log.filter(isPage).length

describe("the pages of a list ordered through references", () => {
  // Двох клієнтів людина не бачить, дві угоди без клієнта.
  const fill = (fake: Fake) => {
    for (const n of range(1, 3)) addClient(fake, n, { name: `c${n}` })
    for (const n of [4, 5])
      addClient(fake, n, { name: `c${n}`, org: HIDDEN_ORG })
    for (const [i, of] of [4, 1, null, 3, 5, 2, 1, null, 4].entries())
      addDeal(fake, i + 1, of)
  }
  it.each<["asc" | "desc", "first" | "last", number[]]>([
    ["asc", "last", [2, 7, 6, 4, 3, 8, 1, 5, 9]],
    ["desc", "last", [4, 6, 2, 7, 3, 8, 1, 5, 9]],
    ["asc", "first", [1, 5, 9, 3, 8, 2, 7, 6, 4]],
  ])(
    "%s, nulls %s: every row once, in the server order",
    async (direction, nulls, order) => {
      const h = dealSetup()
      fill(h.fake)
      const orderBy: OrderBy = [{ attribute: NAME, direction, nulls }]
      const { handle } = await open(h, spec(2, orderBy))
      await toTheEnd(handle)
      const snapshot = handle.getSnapshot()
      expect(keysIn(snapshot)).toEqual(keys(...order))
      expect(snapshot.needsRefresh).toBe(false)
      expect([2, 3, 1].map((n) => cellOf(handle, n))).toEqual([
        "c1",
        null,
        "no access",
      ])
      expect(h.inspect.violations()).toEqual([])
    }
  )

  it("keeps the cells out of the rows", async () => {
    const h = dealSetup()
    seed(h.fake, 1)
    const { handle } = await open(h, spec(2))
    expect(handle.getSnapshot().rows[0]).toMatchObject({ state: "synced" })
    expect(handle.getSnapshot().rows[0]).not.toHaveProperty(["values", NAME])
    expect(JSON.stringify(h.core.dehydrate().objects)).not.toContain("c10")
  })
})

describe("a row whose cells are not read", () => {
  it("is not the edge: the list reads on from the row before it and loses none", async () => {
    const h = dealSetup()
    seed(h.fake, 6)
    const { handle } = await open(h, spec(3))
    await touch(h, 3)
    expect([2, 3].map((n) => cellOf(handle, n))).toEqual(["c20", "not read"])
    await toTheEnd(handle)
    expect(keysIn(handle.getSnapshot())).toEqual(keys(...range(1, 6)))
    // Сторінка від ближчого рядка принесла й цю клітинку.
    expect(cellOf(handle, 3)).toBe("c30")
  })

  it("a page of rows already shown is no end: one call reads on to the new ones", async () => {
    const h = dealSetup()
    seed(h.fake, 7)
    const { handle } = await open(h, spec(2))
    await scroll(handle)
    await touch(h, 2, 3, 4)
    expect([1, 2, 3, 4].map((n) => cellOf(handle, n))).toEqual([
      ...["c10", "not read", "not read", "not read"],
    ])
    await scroll(handle)
    expect(keysIn(handle.getSnapshot())).toEqual(keys(...range(1, 5)))
    expect(handle.getSnapshot().atEnd).toBe(false)
    expect([2, 3, 4].map((n) => cellOf(handle, n))).toEqual([
      ...["c20", "c30", "c40"],
    ])
    await scroll(handle)
    expect(keysIn(handle.getSnapshot())).toEqual(keys(...range(1, 7)))
    expect(h.inspect.violations()).toEqual([])
  })

  it("whichever shown rows wait for their cells, scrolling to the end shows every row once", async () => {
    // Кожна підмножина показаних рядків, крім «усі»: тоді читати нема звідки.
    for (const mask of range(1, 14)) {
      const h = dealSetup()
      seed(h.fake, 7)
      const { handle } = await open(h, spec(2))
      await scroll(handle)
      const old = range(1, 4).filter((n) => (mask >> (n - 1)) & 1)
      await touch(h, ...old)
      expect(old.map((n) => cellOf(handle, n))).toEqual(
        old.map(() => "not read")
      )
      for (let i = 0; i < 4; i++) await scroll(handle)
      expect(keysIn(handle.getSnapshot()), `${old.join()}`).toEqual(
        keys(...range(1, 7))
      )
      expect(handle.getSnapshot().atEnd).toBe(true)
      h.core.close("disposed")
    }
  })

  it("an answer that does not move the cursor is not asked for again without end", async () => {
    // Сервер, який умови сторінки не бачить: завжди перша.
    const first: unknown[] = []
    const h = dealSetup({
      adapter: (fake) => ({
        ...fake.adapter,
        read: async (...args) => {
          first.push(await fake.adapter.read(...args))
          return first[0] as Awaited<ReturnType<typeof fake.adapter.read>>
        },
      }),
    })
    seed(h.fake, 4)
    const { handle } = await open(h, spec(2))
    await scroll(handle)
    expect(first).toHaveLength(3)
    expect(keysIn(handle.getSnapshot())).toEqual(keys(1, 2))
    expect(handle.getSnapshot().atEnd).toBe(false)
  })

  it("none has them: no page is asked for, and the view waits for the cells", async () => {
    const h = dealSetup()
    seed(h.fake, 4)
    const { handle } = await open(h, spec(2))
    expect(waits(h, spec(2))).toBe(false)
    await touch(h, 1, 2)
    expect([1, 2].map((n) => cellOf(handle, n))).toEqual([
      ...["not read", "not read"],
    ])
    expect(waits(h, spec(2))).toBe(true)
    const before = pages(h.fake)
    await scroll(handle)
    expect(pages(h.fake)).toBe(before)
    await reread(h)
    expect(waits(h, spec(2))).toBe(false)
    // Сторінку, якої просили без курсора, ядро просить саме.
    expect(pages(h.fake)).toBe(before + 2)
    expect(keysIn(handle.getSnapshot())).toEqual(keys(...range(1, 4)))
  })

  it("stands in its place without the flag until the cells come", async () => {
    const h = dealSetup()
    seed(h.fake, 3)
    const { handle } = await open(h, spec(5))
    h.fake.edit(DEAL, key(1), { client: clientKey(3) })
    await touch(h, 1)
    expect(cellOf(handle, 1)).toBe("not read")
    expect(handle.getSnapshot().needsRefresh).toBe(false)
    await reread(h)
    expect(cellOf(handle, 1)).toBe("c30")
    expect(keysIn(handle.getSnapshot())).toEqual(keys(1, 2, 3))
    expect(handle.getSnapshot().needsRefresh).toBe(true)
  })
})

describe("which answer the cells are taken from", () => {
  it("a late older answer does not replace a newer cell of the same row version", async () => {
    const h = dealSetup()
    seed(h.fake, 4)
    const { handle } = await open(h, spec(2))
    await touch(h, 2)
    // Читання самих клітинок тут мовчить: рахуються лише дві відповіді нижче.
    h.fake.take()
    h.fake.hold = isPage
    const again = h.core.revalidate(DEAL, { visibleOnly: true })
    await settle()
    const older = h.fake.take()
    const before = h.fake.clock
    handle.loadAfter()
    await settle()
    const newer = h.fake.take()
    h.fake.edit(CLIENT, clientKey(2), { name: "c25" })
    newer.answer()
    await settle()
    expect(cellOf(handle, 2)).toBe("c25")
    older.answer(before)
    await again
    await settle()
    // Відповідь застосовано: рядок 1 читала лише вона, і версії рядків ті самі.
    expect(older.log.response).toMatchObject({ cells: [{}, {}] })
    expect(handle.getSnapshot().status).toBe("ready")
    expect(cellOf(handle, 2)).toBe("c25")
  })

  it("the cells of another version epoch are not of the row, though its version is the same", async () => {
    const h = dealSetup()
    seed(h.fake, 2)
    const { handle } = await open(h, spec(2))
    const version = h.fake.row(DEAL, key(1))!.version
    h.fake.hold = isCellsRead
    h.fake.restore("b".repeat(64), DEAL, key(1), { client: clientKey(2) })
    const card = h.core.view({ kind: "card", object: DEAL, key: key(1) })
    watch(card)
    await settle()
    card.refresh()
    await settle()
    const [row] = handle.getSnapshot().rows
    expect(row).toMatchObject({ version, versionEpoch: "b".repeat(64) })
    expect(cellOf(handle, 1)).toBe("not read")
  })

  it("a replica without an epoch proves nothing after a switch: neither its row nor its cells are taken", async () => {
    const h = dealSetup()
    seed(h.fake, 2)
    const { handle } = await open(h, spec(2))
    h.fake.epoch = "b".repeat(64)
    await reread(h)
    expect(h.inspect.versionEpochs().previous).toBe(EPOCH)
    h.fake.epoch = null
    h.fake.edit(CLIENT, clientKey(1), { name: "c11" })
    await reread(h)
    expect(h.fake.log.at(-1)!.response).toMatchObject({ cells: [{}, {}] })
    expect(cellOf(handle, 1)).toBe("c10")
  })

  it("a row answered as unchanged brings a new cell, and the subscriber hears it", async () => {
    const h = dealSetup()
    seed(h.fake, 2)
    const { handle, seen } = await open(h, spec(2))
    const before = handle.getSnapshot()
    h.fake.edit(CLIENT, clientKey(2), { name: "c21" })
    await reread(h)
    const { response } = h.fake.log.filter(isPage).at(-1)!
    expect(response).toMatchObject({ rows: [0, 1] })
    expect(cellOf(handle, 2)).toBe("c21")
    expect(seen.at(-1)).toBe(handle.getSnapshot())
    expect(handle.getSnapshot().rows).toBe(before.rows)
  })

  it("an answer without changes leaves the same snapshot", async () => {
    const h = dealSetup()
    seed(h.fake, 2)
    const { handle } = await open(h, spec(2))
    const before = handle.getSnapshot()
    await reread(h)
    expect(handle.getSnapshot()).toBe(before)
  })

  it("the name of a reference on the path comes with the cell of that reference", async () => {
    const h = dealSetup()
    h.fake.insert(COUNTRY, { ref: key(901), name: "Country" })
    addClient(h.fake, 1, { country: key(901) })
    addClient(h.fake, 2, { country: null })
    addClient(h.fake, 3, { country: key(901), org: HIDDEN_ORG })
    for (const n of range(1, 3)) addDeal(h.fake, n, n)
    const view = spec(3, byClient("asc", "client.country.name"))
    const { handle } = await open(h, view)
    const before = handle.getSnapshot()
    const names = ["client.country.name", "client.country"]
    const cell = (...values: unknown[]) => ({
      values: Object.fromEntries(names.map((name, i) => [name, values[i]])),
    })
    expect([...before.cells!.values()]).toEqual([
      cell("Country", { id: key(901), name: "Country" }),
      cell(null, null),
      { ...cell(null, null), hidden: names },
    ])
    // Клітинка-посилання — об'єкт, новий у кожній відповіді: знімок той самий.
    await reread(h)
    expect(handle.getSnapshot()).toBe(before)
  })

  it("values by keys count as a read through references", () => {
    const query = {
      object: { kind: "Catalog" as const, name: "Deal" },
      ...{ keys: [key(1)], values: ["client.name"] },
    }
    expect(isForeignRead({ type: "query", query })).toBe(true)
  })
})

describe("a shown row never moves (spec §5.1, the table of stability)", () => {
  it("1: a row that comes again on a later page stays once, in its first place", async () => {
    const h = dealSetup()
    seed(h.fake, 5)
    const { handle } = await open(h, spec(2))
    h.fake.edit(CLIENT, clientKey(1), { name: "c35" })
    await scroll(handle)
    expect(keysIn(handle.getSnapshot())).toEqual(keys(1, 2, 3))
    expect(cellOf(handle, 1)).toBe("c35")
    expect(handle.getSnapshot().needsRefresh).toBe(true)
  })

  it("2: a row that entered the range already read is only «new rows» after a re-read", async () => {
    const h = dealSetup()
    seed(h.fake, 5)
    const { handle } = await open(h, spec(2))
    h.fake.edit(CLIENT, clientKey(5), { name: "c05" })
    await reread(h)
    expect(keysIn(handle.getSnapshot())).toEqual(keys(1, 2))
    expect(handle.getSnapshot()).toMatchObject({
      hasNewRows: true,
      needsRefresh: false,
    })
  })

  it.each([
    ["within its page", "c25", 5],
    // Сторінка цього рядка вже не несе: його читають за ключем.
    ["out of its page", "c99", 2],
  ])(
    "3: an order value changed %s: the row stands, «update» after a re-read",
    async (_, name, size) => {
      const h = dealSetup()
      seed(h.fake, 5)
      const { handle } = await open(h, spec(size))
      const shown = keysIn(handle.getSnapshot())
      h.fake.edit(CLIENT, clientKey(1), { name })
      await reread(h)
      expect(h.fake.log.some(isKeys)).toBe(size === 2)
      expect(keysIn(handle.getSnapshot())).toEqual(shown)
      expect(cellOf(handle, 1)).toBe(name)
      expect(handle.getSnapshot().needsRefresh).toBe(true)
      handle.refresh()
      await settle()
      expect(keysIn(handle.getSnapshot())[0]).toBe(key(2))
      expect(handle.getSnapshot().needsRefresh).toBe(false)
    }
  )

  it("an own change of the row: in place, its cell not read, then «update»", async () => {
    const h = dealSetup()
    seed(h.fake, 3)
    const { handle } = await open(h, spec(5))
    h.fake.hold = isCellsRead
    const own = h.core.update(
      DEAL,
      key(1),
      { client: clientKey(3) },
      { expectedVersion: h.fake.row(DEAL, key(1))!.version }
    )
    const shown = () => ({
      rows: keysIn(handle.getSnapshot()),
      cell: cellOf(handle, 1),
      update: handle.getSnapshot().needsRefresh,
    })
    const inPlace = { rows: keys(1, 2, 3), cell: "not read", update: false }
    expect(shown()).toEqual(inPlace)
    await settle()
    expect(await own.settled).toMatchObject({ ok: true })
    expect(shown()).toEqual(inPlace)
    await reread(h)
    expect(shown()).toEqual({ ...inPlace, cell: "c30", update: true })
  })
})

describe("an own record and the way back", () => {
  it("a record just created stands first; «update» comes with its cell", async () => {
    const h = dealSetup()
    seed(h.fake, 3)
    const { handle } = await open(h, spec(5))
    h.fake.hold = isCellsRead
    const own = h.core.create(DEAL, { org: S, title: "own", client: null })
    await settle()
    const result = await own.settled
    const created = result.ok ? result.key! : ""
    const shown = () => [
      keysIn(handle.getSnapshot()),
      handle.getSnapshot().cells!.has(created),
      handle.getSnapshot().needsRefresh,
    ]
    const order = [created, ...keys(1, 2, 3)]
    expect(shown()).toEqual([order, false, false])
    await reread(h)
    expect(shown()).toEqual([order, true, true])
  })

  it("reads the pages before the first one through the rows without access", async () => {
    const h = dealSetup()
    for (const n of range(1, 6)) {
      addClient(h.fake, n, n > 2 ? { org: HIDDEN_ORG } : {})
      addDeal(h.fake, n, n)
    }
    const { handle } = await open(h, spec(2))
    await scroll(handle)
    await scroll(handle)
    // Вікно, що почалося посеред порядку.
    const s = subsetOf(h, spec(2))
    const last = s.window!.pages.at(-1)!
    s.window = { ...s.window!, pages: [last], atStart: false }
    s.layout = [...last.keys]
    s.layoutSet = new Set(s.layout)
    for (const n of [1, 2, 3, 4]) s.cells.delete(key(n))
    s.targetState = derivedInputChanged(s.targetState, "affected")
    for (const from of [3, 1]) {
      handle.loadBefore()
      await settle()
      expect(keysIn(handle.getSnapshot())).toEqual(keys(...range(from, 6)))
    }
    await reread(h)
    expect(handle.getSnapshot()).toMatchObject({
      status: "ready",
      hasNewRows: false,
    })
  })
})

describe("a value this build does not know", () => {
  it("is not a cursor: the page is refused, the rows stay", async () => {
    const grade = byClient("asc", "client.grade")
    const h = dealSetup({
      adapter: (fake) => ({
        ...fake.adapter,
        // Сервер новіший за збірку: мітки `low` її каталог не має.
        read: async (...args) =>
          JSON.parse(
            JSON.stringify(await fake.adapter.read(...args)).replaceAll(
              '"low"',
              '"newer"'
            )
          ) as Awaited<ReturnType<typeof fake.adapter.read>>,
      }),
    })
    for (const n of [1, 2, 3]) {
      addClient(h.fake, n, { grade: n === 1 ? "High" : "Low" })
      addDeal(h.fake, n, n)
    }
    const { handle } = await open(h, spec(2, grade))
    const cells = handle.getSnapshot().cells!.get(key(2))!
    expect(Object.entries(cells.values)).toEqual([["client.grade", undefined]])
    await scroll(handle)
    expect(handle.getSnapshot()).toMatchObject({
      status: "error",
      error: { code: "command.stale-client" },
    })
    expect(keysIn(handle.getSnapshot())).toEqual(keys(1, 2))
  })
})

describe("the form of the view", () => {
  it("a full list has no such order: refused before a request, and the kind is chosen by the order", async () => {
    const h = dealSetup()
    const full: ViewSpec = { kind: "full", object: DEAL, orderBy: byClient() }
    expect(() => h.core.view(full)).toThrow(
      expect.objectContaining({ code: "data.full-foreign-order" })
    )
    await settle()
    expect(h.fake.log).toEqual([])
    expect(h.core.residencyOf(DEAL, byClient())).toBe("window")
  })

  it("counts the third state of its fields in the budget of the filter", async () => {
    const order = [NAME, "client.grade", "client.country.name", "title"].map(
      (attribute) => ({ attribute, direction: "asc" as const })
    )
    const where = (nodes: number) => ({
      and: Array.from({ length: nodes }, () => ({
        attribute: "title",
        op: "ne" as const,
        value: "x",
      })),
    })
    // Межа, якої ще вистачило б, якби «немає доступу» не рахувати.
    const fits = (nodes: number, foreign: (name: string) => boolean) =>
      filterFitsPages(where(nodes), order, "ref", foreign)
    const most = range(1, 64)
      .filter((n) => fits(n, () => false))
      .at(-1)!
    expect(fits(most, (name) => name.includes("."))).toBe(false)
    const { core } = dealSetup()
    const view = (nodes: number) =>
      core.view({
        kind: "window",
        object: DEAL,
        where: where(nodes),
        orderBy: order,
      })
    expect(() => view(most)).toThrow(
      expect.objectContaining({
        error: expect.objectContaining({ path: "where" }) as unknown,
      })
    )
    expect(() => view(1)).not.toThrow()
  })

  it.each([
    [
      "a path in the filter",
      { where: { attribute: NAME, op: "eq", value: "c" } },
    ],
    [
      "isHidden in the filter",
      { where: { attribute: "client", op: "isHidden" } },
    ],
    ["a path that leads nowhere", { orderBy: byClient("asc", "client.no") }],
    [
      "a path that ends with a reference",
      { orderBy: byClient("asc", "client.country") },
    ],
  ])("refuses %s", (_, over) => {
    const { core } = dealSetup()
    expect(() => core.view({ ...spec(2), ...over } as ViewSpec)).toThrow(
      expect.objectContaining({
        error: expect.objectContaining({ code: "command.invalid" }) as unknown,
      })
    )
  })

  it("knows the objects of its fields, the intermediate ones too", () => {
    const h = dealSetup()
    const { foreign } = coreInternals(h.core).registry.formOf(
      spec(2, byClient("asc", "client.country.name"))
    )
    expect(foreign.get("client.country.name")!.targets).toHaveLength(2)
  })
})

describe("the cells leave with their rows", () => {
  it("a new chain and a released view keep none of the old", async () => {
    const h = dealSetup()
    seed(h.fake, 4)
    const { handle } = await open(h, spec(2))
    const s = subsetOf(h, spec(2))
    expect([...s.cells.keys()]).toEqual(keys(1, 2))
    h.fake.edit(CLIENT, clientKey(1), { name: "c99" })
    handle.refresh()
    await settle()
    expect([...s.cells.keys()].sort()).toEqual(keys(2, 3))
    h.core.close("disposed")
    expect(s.cells.size).toBe(0)
  })
})

describe("the server snapshot", () => {
  const through = (h: Stand, snapshot = h.core.dehydrate()) => {
    const next = dealSetup()
    next.core.hydrate(JSON.parse(JSON.stringify(snapshot)) as CoreSnapshot)
    return next
  }
  /** Three deals, the second and the third of clients the person does not see. */
  const hiddenTail = (fake: Fake) => {
    addClient(fake, 1)
    for (const n of [2, 3]) addClient(fake, n, { org: HIDDEN_ORG })
    for (const n of [1, 2, 3, 4]) addDeal(fake, n, Math.min(n, 3))
  }

  it("carries the cells, and the client reads on from a row without access", async () => {
    const h = dealSetup()
    hiddenTail(h.fake)
    await open(h, spec(2))
    const next = through(h)
    hiddenTail(next.fake)
    const handle = next.core.view(spec(2))
    expect(keysIn(handle.getSnapshot())).toEqual(keys(1, 2))
    expect([1, 2].map((n) => cellOf(handle, n))).toEqual(["c1", "no access"])
    expect(handle.getSnapshot().needsRefresh).toBe(false)
    watch(handle)
    handle.loadAfter()
    await settle()
    expect(keysIn(handle.getSnapshot())).toEqual(keys(1, 2, 3, 4))
  })

  it("carries a cursor of no access: the page after it is read again from there", async () => {
    const h = dealSetup()
    hiddenTail(h.fake)
    const { handle } = await open(h, spec(2))
    await scroll(handle)
    const snapshot = h.core.dehydrate()
    expect(snapshot.subsets[0]!.window!.pages[1]!.lower).toEqual({
      kind: "after",
      cursor: { key: key(2), values: { [NAME]: null }, hidden: [NAME] },
    })
    const next = through(h, snapshot)
    hiddenTail(next.fake)
    watch(next.core.view(spec(2)))
    await reread(next)
    const view = next.core.view(spec(2)).getSnapshot()
    expect(keysIn(view)).toEqual(keys(1, 2, 3, 4))
    expect(view).toMatchObject({ status: "ready", hasNewRows: false })
  })

  it.each<[string, string, object]>([
    [
      "of a client the person sees",
      S,
      {
        values: {
          "client.country.name": "Country",
          "client.country": { id: key(901), name: "Country" },
        },
      },
    ],
    [
      "without access",
      HIDDEN_ORG,
      {
        values: { "client.country.name": null, "client.country": null },
        hidden: ["client.country.name", "client.country"],
      },
    ],
  ])(
    "carries the cell of a reference the order adds: %s",
    async (_, org, cell) => {
      const h = dealSetup()
      h.fake.insert(COUNTRY, { ref: key(901), name: "Country" })
      addClient(h.fake, 1, { country: key(901), org })
      addDeal(h.fake, 1, 1)
      const view = spec(2, byClient("asc", "client.country.name"))
      await open(h, view)
      const { cells } = through(h).core.view(view).getSnapshot()
      expect([...cells!.values()]).toEqual([cell])
    }
  )

  it("a cell not read goes as such, without its old value", async () => {
    const h = dealSetup()
    seed(h.fake, 2)
    await open(h, spec(2))
    await touch(h, 1)
    const snapshot = h.core.dehydrate()
    expect(JSON.stringify(snapshot)).not.toContain("c10")
    const handle = through(h, snapshot).core.view(spec(2))
    expect([1, 2].map((n) => cellOf(handle, n))).toEqual(["not read", "c20"])
  })

  it("a cursor with a value the person sees no more keeps the view out of the HTML", async () => {
    const h = dealSetup()
    seed(h.fake, 4)
    const { handle } = await open(h, spec(2))
    await scroll(handle)
    expect(h.core.dehydrate().subsets).toHaveLength(1)
    // Клієнта другої угоди сховано: курсор другої сторінки ще несе його назву.
    h.fake.edit(CLIENT, clientKey(2), { org: HIDDEN_ORG })
    await reread(h)
    expect(cellOf(handle, 2)).toBe("no access")
    expect(JSON.stringify(h.core.dehydrate())).not.toContain("c20")
  })

  it.each<[string, (cells: unknown[]) => unknown]>([
    ["fewer cells than rows", (cells) => cells.slice(1)],
    ["no cells", () => undefined],
    ["a cell without its field", ([, two]) => [{ values: {} }, two]],
    [
      "a value of a field without access",
      ([, two]) => [{ values: { [NAME]: "c10" }, hidden: [NAME] }, two],
    ],
  ])("refuses %s", async (_, change) => {
    const h = dealSetup()
    seed(h.fake, 2)
    await open(h, spec(2))
    const snapshot = h.core.dehydrate()
    const [view] = snapshot.subsets
    const broken = {
      ...snapshot,
      subsets: [{ ...view!, cells: change([...view!.cells!]) }],
    } as CoreSnapshot
    expect(() => through(h, broken)).toThrow(
      expect.objectContaining({ code: "data.snapshot-invalid" })
    )
  })
})
