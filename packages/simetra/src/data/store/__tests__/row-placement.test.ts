import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import { coreInternals, createCore, type CoreSession } from "../core"
import { createCoreSource, createReadLimiter } from "../source"
import { derivedInputChanged } from "../sync/target-state"
import { createFakeSource, type FakeSource } from "../testing/fake-source"
import {
  DEFAULT_CORE_LIMITS,
  type Key,
  type ViewHandle,
  type ViewSpec,
} from "../types"
import {
  OBJECTS,
  S,
  TASK,
  isCard,
  isKeys,
  isPage,
  isValued,
  key,
  keysIn,
  mutationOf,
  org,
  seed,
  settle,
  setup,
  task,
  taskValues,
  watch,
} from "./core-support"
import { collectCore } from "./oracles"
import { EPOCH, OTHER_EPOCH, harness } from "./overlay-harness"
import { T, grant, readRow, snapshotOf, taskR } from "./rights-support"

/*
 * Розміщення рядка (`docs/superpowers/specs/2026-12-14-row-placement-design.md`
 * §5.3): ключ складу `full`/`window` на своєму місці, коли відомі значення, за
 * якими його поставлено, порядок не відрізняє від них видимих, а фільтр не
 * перестав їх приймати. Номери рядків у назвах — §5.6 спеки. Кожен сценарій
 * спершу доводить, що щойно поставлений вигляд ознаки не має.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const orderBy = [{ attribute: "title", direction: "asc" as const }]
const FULL: ViewSpec = { kind: "full", object: TASK, orderBy }
const WINDOW: ViewSpec = { kind: "window", object: TASK, orderBy }
const cardSpec = (n: number): ViewSpec => ({
  kind: "card",
  object: TASK,
  key: key(n),
})
/** Rows other than `gone`, in the key order: only the filter decides. */
const kept = (kind: "full" | "window"): ViewSpec => ({
  kind,
  object: TASK,
  where: { attribute: "title", op: "ne", value: "gone" },
})

/** Three places that take the values of a read; the fourth is an own `create`. */
const PLACES = [
  ["full", FULL, {}],
  ["window", WINDOW, { windowPage: 10 }],
  // Понад межу `full` тримає сторінку вікна.
  ["full over the limit", FULL, { fullLimit: 2, windowPage: 10 }],
] as const

type Core = ReturnType<typeof setup>

const flag = (view: ViewHandle) => view.getSnapshot().needsRefresh
const open = async (core: CoreSession, spec: ViewSpec) => {
  const view = core.view(spec)
  watch(view)
  await settle()
  expect(view.getSnapshot().status).toBe("ready")
  return view
}
/** The current server row reaches the store by a card read, past the list. */
const readCard = async ({ core }: Pick<Core, "core">, n: number) => {
  const card = core.view(cardSpec(n))
  watch(card)
  await settle()
  card.refresh()
  await settle()
}
const subsetOf = (core: CoreSession, spec: ViewSpec) =>
  coreInternals(core).registry.find(spec)!
/** The placement values of a view, as text: a leak is a value, whatever its field. */
const placementOf = (s: ReturnType<typeof subsetOf>) =>
  JSON.stringify([...s.placement])
const titles = (view: ViewHandle) =>
  view
    .getSnapshot()
    .rows.map((row) => (isValued(row) ? row.values.title : row.state))

describe("the place a read decides (rows 4, 5, 10)", () => {
  it.each(PLACES)(
    "%s: no flag once placed; a foreign sort value from a card read sets it, the value back lifts it",
    async (_, spec, limits) => {
      const h = setup({ epoch: EPOCH, limits })
      seed(h.fake, 1, 3)
      const view = await open(h.core, spec)
      expect(flag(view)).toBe(false)
      h.fake.edit(TASK, key(1), { title: "t1a" })
      await readCard(h, 1)
      // Сусіди ті самі: порядок списку зміна не порушила, а значення інше.
      expect(titles(view)).toEqual(["t1a", "t2", "t3"])
      expect(flag(view)).toBe(true)
      h.fake.edit(TASK, key(1), { title: "t1" })
      await readCard(h, 1)
      expect(flag(view)).toBe(false)
    }
  )

  it.each(PLACES)(
    "%s: `refresh` places the changed row anew and the flag goes",
    async (_, spec, limits) => {
      const h = setup({ epoch: EPOCH, limits })
      seed(h.fake, 1, 3)
      const view = await open(h.core, spec)
      h.fake.edit(TASK, key(1), { title: "zzz" })
      await readCard(h, 1)
      expect(flag(view)).toBe(true)
      view.refresh()
      await settle()
      expect(titles(view)).toEqual(["t2", "t3", "zzz"])
      expect(flag(view)).toBe(false)
    }
  )

  it.each(PLACES)(
    "%s: the system re-read sets the flag with the neighbours the same, and lifts it when the value returns",
    async (_, spec, limits) => {
      const { core, fake } = setup({ epoch: EPOCH, limits })
      seed(fake, 1, 3)
      const view = await open(core, spec)
      fake.edit(TASK, key(1), { title: "t1a" })
      await core.revalidate(TASK, { visibleOnly: false })
      expect(titles(view)).toEqual(["t1a", "t2", "t3"])
      expect(flag(view)).toBe(true)
      fake.edit(TASK, key(1), { title: "t1" })
      await core.revalidate(TASK, { visibleOnly: false })
      expect(titles(view)).toEqual(["t1", "t2", "t3"])
      expect(flag(view)).toBe(false)
    }
  )

  // Ключ випав з відповіді й знайшовся за ключем: значення ті самі, змінився
  // список довкола нього.
  it.each([
    ["window (row 7)", WINDOW, { windowPage: 2 }],
    [
      "full over the limit (row 6)",
      FULL,
      { fullLimit: 2, windowPage: 2, fullPageSize: 2 },
    ],
  ] as const)(
    "%s: a key pushed out by new rows with its values the same is only `hasNewRows`",
    async (_, spec, limits) => {
      const { core, fake } = setup({ epoch: EPOCH, limits })
      seed(fake, 1, 3)
      const view = await open(core, spec)
      expect(titles(view)).toEqual(["t1", "t2"])
      for (const n of [11, 12, 13])
        fake.insert(TASK, taskValues(n, { title: `a${n}` }))
      const from = fake.log.length
      await core.revalidate(TASK, { visibleOnly: false })
      // Передумова: ключ складу справді дочитано за ключем.
      expect(fake.log.slice(from).filter(isKeys)).toHaveLength(1)
      expect(titles(view)).toEqual(["t1", "t2"])
      expect(view.getSnapshot()).toMatchObject({
        hasNewRows: true,
        needsRefresh: false,
      })
    }
  )

  // Читання іншого вигляду того самого об'єкта — той самий шлях запису.
  it("the load of another view of the object sets the flag too", async () => {
    const { core, fake } = setup({ epoch: EPOCH })
    seed(fake, 1, 3)
    const view = await open(core, FULL)
    fake.edit(TASK, key(1), { title: "zzz" })
    await open(core, kept("window"))
    expect(flag(view)).toBe(true)
  })

  it("a view without `orderBy` and filter never sets it for a changed value", async () => {
    const h = setup({ epoch: EPOCH })
    seed(h.fake, 1, 2)
    const view = await open(h.core, { kind: "full", object: TASK })
    h.fake.edit(TASK, key(1), { title: "zzz" })
    await readCard(h, 1)
    expect(titles(view)).toEqual(["zzz", "t2"])
    expect(flag(view)).toBe(false)
  })
})

describe("a key that arrives again keeps the values of its place (row 7)", () => {
  // Дві сторінки по два рядки: рядок першої змінює поле сортування й приходить
  // знову — догортанням чи перечитуванням, — а місця не міняє.
  async function pages() {
    const h = setup({ epoch: EPOCH, limits: { windowPage: 2 } })
    seed(h.fake, 1, 6)
    const view = await open(h.core, WINDOW)
    expect(flag(view)).toBe(false)
    return { ...h, view }
  }

  it("a page of `loadAfter` brings the row of the first page with another sort value", async () => {
    const { fake, view } = await pages()
    fake.edit(TASK, key(1), { title: "t2a" })
    view.loadAfter()
    await settle()
    expect(titles(view)).toEqual(["t2a", "t2", "t3"])
    expect(flag(view)).toBe(true)
  })

  it("the system re-read returns the row in its page with another sort value", async () => {
    const { core, fake, view } = await pages()
    fake.edit(TASK, key(1), { title: "t1a" })
    await core.revalidate(TASK, { visibleOnly: false })
    expect(titles(view)).toEqual(["t1a", "t2"])
    expect(flag(view)).toBe(true)
  })

  it("a page added by `loadAfter` is in its place, and its rows are judged by their own page", async () => {
    const h = await pages()
    h.view.loadAfter()
    await settle()
    expect(titles(h.view)).toEqual(["t1", "t2", "t3", "t4"])
    expect(flag(h.view)).toBe(false)
    h.fake.edit(TASK, key(3), { title: "t3a" })
    await readCard(h, 3)
    expect(flag(h.view)).toBe(true)
  })
})

// Край завантаженого діапазону: останній ключ складу, який сервер ще має на
// місці, де ключ поставлено. Рядки перечитування перед ним — нові, після — ні.
describe("the edge of the loaded range decides `hasNewRows`", () => {
  const LIMITS = { fullLimit: 3, fullPageSize: 2 }
  const LISTS = [
    ["window", WINDOW],
    ["full over the limit", FULL],
  ] as const
  const banners = (view: ViewHandle) => {
    const { hasNewRows, needsRefresh } = view.getSnapshot()
    return { hasNewRows, needsRefresh }
  }
  /** `t1`…`t6` on the server, the first `page` of them loaded. */
  async function loaded(spec: ViewSpec, page: number) {
    const h = harness({ ...LIMITS, windowPage: page })
    seed(h.fake, 1, 6)
    const view = await open(h.core, spec)
    expect(view.getSnapshot().rows).toHaveLength(page)
    expect(view.getSnapshot().atEnd).toBe(false)
    expect(banners(view)).toEqual({ hasNewRows: false, needsRefresh: false })
    return { ...h, view }
  }
  /** `count` rows between `t1` and `t2`. */
  const between = (fake: FakeSource, count: number) => {
    for (let n = 0; n < count; n++)
      fake.insert(TASK, taskValues(20 + n, { title: `t1${n}` }))
  }
  const reread = async (core: CoreSession) => {
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
  }

  it.each(LISTS)(
    "%s: rows inserted between the loaded ones push the last key out: new rows, its place is its own",
    async (_, spec) => {
      const { core, fake, view } = await loaded(spec, 2)
      between(fake, 4)
      await reread(core)
      expect(titles(view)).toEqual(["t1", "t2"])
      expect(banners(view)).toEqual({ hasNewRows: true, needsRefresh: false })
    }
  )

  it.each(LISTS)(
    "%s: the last key is gone from the server and the one before it is pushed out: new rows",
    async (_, spec) => {
      const { core, fake, view } = await loaded(spec, 3)
      fake.remove(TASK, key(3))
      between(fake, 4)
      await reread(core)
      expect(titles(view)).toEqual(["t1", "t2", "removed"])
      expect(banners(view)).toEqual({ hasNewRows: true, needsRefresh: false })
    }
  )

  it.each(LISTS)(
    "%s: an own create first out of order is not the edge: rows past the range are not new",
    async (_, spec) => {
      const { core, fake, view } = await loaded(spec, 2)
      const from = fake.log.length
      const own = await core.create(TASK, { org: S, title: "zz" }).settled
      expect(own.ok).toBe(true)
      await reread(core)
      // Передумова: створення випало зі сторінок і знайшлось за ключем.
      expect(fake.log.slice(from).filter(isKeys)).toHaveLength(1)
      expect(titles(view)).toEqual(["zz", "t1", "t2"])
      expect(banners(view)).toEqual({ hasNewRows: false, needsRefresh: false })
    }
  )

  it("window: the first key of a page read backwards is not the edge: nothing changed, nothing is new", async () => {
    const { core, fake, view } = await loaded(WINDOW, 2)
    view.loadAfter()
    await settle()
    const s = subsetOf(core, WINDOW)
    // Вікно, що почалося посеред порядку (так його ставитиме `goTo`).
    const w = s.window!
    s.window = { ...w, pages: [w.pages[1]!], atStart: false }
    s.layout = [...w.pages[1]!.keys]
    s.layoutSet = new Set(s.layout)
    s.targetState = derivedInputChanged(s.targetState, "affected")
    view.loadBefore()
    await settle()
    // Останньою лишається сторінка `from`: рядки після неї вигляд не тримає.
    core.commit((c) => c.purge(TASK, { keys: [key(3), key(4)] }), core.token())
    await settle()
    expect(s.window!.pages).toHaveLength(1)
    expect(s.window!.pages[0]!.lower.kind).toBe("from")
    expect(titles(view)).toEqual(["t1", "t2"])
    const from = fake.log.length
    await reread(core)
    expect(fake.log.slice(from).filter(isKeys)).toHaveLength(1)
    expect(banners(view)).toEqual({ hasNewRows: false, needsRefresh: false })
  })

  it("full over the limit: no loaded key in its place, so there is no edge: the flag, no new rows", async () => {
    const { core, fake, view } = await loaded(FULL, 2)
    fake.edit(TASK, key(1), { title: "zz1" })
    fake.edit(TASK, key(2), { title: "zz2" })
    await reread(core)
    expect(titles(view)).toEqual(["zz1", "zz2"])
    expect(banners(view)).toEqual({ hasNewRows: false, needsRefresh: true })
  })

  it("window: the last key placed while hidden has no known place and is not the edge: rows past the range are not new", async () => {
    const { core, fake, view } = await loaded(WINDOW, 2)
    fake.hold = () => true
    view.refresh()
    await settle()
    core.commit((w) => w.hide(TASK, [key(2)]), core.token())
    await settle()
    fake.take(isPage).answer()
    await settle()
    fake.take((r) => isKeys(r) || isCard(r)).answer()
    await settle()
    fake.hold = undefined
    fake.deliverAll()
    await settle()
    // Передумова: ключ показано знову, а значень розміщення в нього немає.
    expect(titles(view)).toEqual(["t1", "t2"])
    expect(subsetOf(core, WINDOW).placement.has(key(2))).toBe(false)
    expect(banners(view)).toEqual({ hasNewRows: false, needsRefresh: true })
    fake.edit(TASK, key(2), { title: "zzz" })
    await reread(core)
    expect(banners(view)).toEqual({ hasNewRows: false, needsRefresh: true })
  })

  it.each(LISTS)(
    "%s: a page shortened by a purge reads past the range: those rows are not new",
    async (_, spec) => {
      const { core, view } = await loaded(spec, 3)
      core.commit((w) => w.purge(TASK, { keys: [key(3)] }), core.token())
      await settle()
      expect(titles(view)).toEqual(["t1", "t2"])
      await reread(core)
      expect(banners(view)).toEqual({ hasNewRows: false, needsRefresh: false })
    }
  )

  it.each(LISTS)(
    "%s: the last key a card already showed moved past the range is not the edge: the flag, no new rows",
    async (_, spec) => {
      const h = await loaded(spec, 2)
      h.fake.edit(TASK, key(2), { title: "zzz" })
      await readCard(h, 2)
      expect(titles(h.view)).toEqual(["t1", "zzz"])
      await reread(h.core)
      expect(banners(h.view)).toEqual({ hasNewRows: false, needsRefresh: true })
    }
  )
})

describe("the filter compares, the journal decides an own exit (rows 7, 8)", () => {
  it.each(["full", "window"] as const)(
    "%s: a foreign exit from the filter sets the flag, the return lifts it",
    async (kind) => {
      const h = setup({ epoch: EPOCH })
      seed(h.fake, 1, 2)
      const view = await open(h.core, kept(kind))
      expect(flag(view)).toBe(false)
      h.fake.edit(TASK, key(1), { title: "gone" })
      await readCard(h, 1)
      expect(keysIn(view.getSnapshot())).toEqual([key(1), key(2)])
      expect(flag(view)).toBe(true)
      h.fake.edit(TASK, key(1), { title: "back" })
      await readCard(h, 1)
      expect(flag(view)).toBe(false)
    }
  )

  // Мова бази й мова рантайму розходяться: сервер дає рядок, якого локальний
  // фільтр не приймає. Банер після `refresh` не мав би чим зникнути.
  it("a row the server gives and the local filter refuses has no flag, neither after `refresh` nor after a change that stays outside", async () => {
    const fake = createFakeSource({
      objects: OBJECTS,
      epoch: EPOCH,
      sortLanguage: "sv",
    })
    const core = createCore({
      subject: "u1",
      sortLanguage: "en-US",
      timezone: "UTC",
      source: createCoreSource(
        () => fake.adapter,
        fake.index,
        createReadLimiter(DEFAULT_CORE_LIMITS.readParallel),
        fake.server
      ),
      index: fake.index,
      log: () => {},
    })
    collectCore(core, fake)
    fake.insert(TASK, taskValues(1, { title: "å" }))
    const spec: ViewSpec = {
      kind: "window",
      object: TASK,
      where: { attribute: "title", op: "gte", value: "z" },
    }
    const view = await open(core, spec)
    const { form } = subsetOf(core, spec)
    // Передумова: рядок у складі, а локально фільтр його не приймає.
    expect(titles(view)).toEqual(["å"])
    expect(form.test({ title: "å" })).toBe(false)
    expect(form.test({ title: "ä" })).toBe(false)
    expect(flag(view)).toBe(false)
    view.refresh()
    await settle()
    expect(flag(view)).toBe(false)
    fake.edit(TASK, key(1), { title: "ä" })
    await readCard({ core }, 1)
    expect(titles(view)).toEqual(["ä"])
    expect(flag(view)).toBe(false)
  })

  it("an own exit from the filter with a refused successor in the queue: a system re-read sets no flag while the journal decides", async () => {
    const h = harness()
    seed(h.fake, 1, 2)
    const view = await open(h.core, kept("full"))
    const row = view.getSnapshot().rows[0]!
    if (!isValued(row)) throw new Error("no row")
    h.port.hold = true
    const first = h.core.update(
      TASK,
      key(1),
      { title: "gone" },
      { expectedVersion: row.version, baseValues: { title: "t1" } }
    )
    await settle()
    const next = h.core.update(
      TASK,
      key(1),
      { notes: "mine" },
      { expectedVersion: row.version, baseValues: { notes: "body 1" } }
    )
    await settle()
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.hold = false
    h.port.refuse = { code: "command.forbidden", fate: "not_applied" }
    h.port.release()
    expect((await next.settled).ok).toBe(false)
    await settle()
    await h.core.revalidate(TASK, { visibleOnly: false })
    // Передумова: рядок поза фільтром, а черга ключа ще не розв'язана.
    expect(titles(view)).toEqual(["gone", "t2"])
    expect(h.inspect.ownPending(TASK, key(1))).toBe(true)
    expect(flag(view)).toBe(false)
    mutationOf(view.getSnapshot().rows[0]!)!.cancel!()
    await settle()
    expect(titles(view)).toEqual(["t2"])
    expect(flag(view)).toBe(false)
  })

  it("a foreign exit from the filter under an own refused write waits for the journal: `cancel` sets the flag without a change of the values", async () => {
    const h = harness()
    seed(h.fake, 1, 2)
    const view = await open(h.core, kept("full"))
    const row = view.getSnapshot().rows[0]!
    if (!isValued(row)) throw new Error("no row")
    h.port.refuse = { code: "command.forbidden", fate: "not_applied" }
    const own = h.core.update(
      TASK,
      key(1),
      { notes: "mine" },
      { expectedVersion: row.version }
    )
    expect((await own.settled).ok).toBe(false)
    await settle()
    h.fake.edit(TASK, key(1), { title: "gone" })
    await readCard(h, 1)
    // Передумова: відмова ще в черзі, а рядок уже поза фільтром.
    expect(h.inspect.ownPending(TASK, key(1))).toBe(true)
    expect(titles(view)).toEqual(["gone", "t2"])
    expect(flag(view)).toBe(false)
    mutationOf(view.getSnapshot().rows[0]!)!.cancel!()
    await settle()
    expect(h.inspect.ownPending(TASK, key(1))).toBe(false)
    expect(titles(view)).toEqual(["gone", "t2"])
    expect(flag(view)).toBe(true)
  })
})

describe("an own create is placed by its own row (row 11)", () => {
  it.each([
    ["full", FULL],
    ["window", WINDOW],
  ] as const)(
    "%s: the row first out of order has no flag; a foreign change of its sort field sets it",
    async (_, spec) => {
      const h = harness()
      seed(h.fake, 1, 2)
      const view = await open(h.core, spec)
      const result = await h.core.create(TASK, { org: S, title: "zz" }).settled
      await settle()
      const id = result.ok ? result.rows![0]!.key : ""
      expect(keysIn(view.getSnapshot())).toEqual([id, key(1), key(2)])
      expect(flag(view)).toBe(false)
      h.fake.edit(TASK, id, { title: "zz2" })
      await h.core.revalidate(TASK, { visibleOnly: false })
      expect(titles(view)).toEqual(["zz2", "t1", "t2"])
      expect(flag(view)).toBe(true)
    }
  )
})

describe("the row of the answer decides, not the stored one (rows 12, 17)", () => {
  // Сторінка читає сервер до чужої зміни, а осідає після неї: сховище вже
  // тримає новіший рядок і старіший відкидає.
  it.each([
    ["window", WINDOW, {}],
    ["full over the limit", FULL, { fullLimit: 2, windowPage: 10 }],
  ] as const)(
    "%s: an answer older than the stored row leaves the flag until the next `refresh`",
    async (_, spec, limits) => {
      const h = setup({ epoch: EPOCH, limits })
      seed(h.fake, 1, 3)
      const view = await open(h.core, spec)
      const before = h.fake.clock
      h.fake.hold = isPage
      view.refresh()
      await settle()
      h.fake.edit(TASK, key(1), { title: "zzz" })
      await readCard(h, 1)
      while (h.fake.pending.length > 0) {
        h.fake.take(isPage).answer(before)
        await settle()
      }
      h.fake.hold = undefined
      // Рядок сторінки відкинуто: видно новіший, а місце — за відповіддю.
      expect(titles(view)).toEqual(["zzz", "t2", "t3"])
      expect(flag(view)).toBe(true)
      view.refresh()
      await settle()
      expect(titles(view)).toEqual(["t2", "t3", "zzz"])
      expect(flag(view)).toBe(false)
    }
  )

  // Рядок переїхав між сторінками одного читання, і відповідь несе його двічі:
  // видно новіше значення, а стоїть ключ за першою появою.
  it("full over the limit: a key the answer carries twice is judged by its first row", async () => {
    const h = setup({
      epoch: EPOCH,
      mode: "manual",
      limits: { fullLimit: 3, fullPageSize: 2, windowPage: 10 },
    })
    seed(h.fake, 1, 4)
    const view = h.core.view(FULL)
    watch(view)
    await settle()
    h.fake.take(isPage).answer()
    await settle()
    h.fake.edit(TASK, key(1), { title: "t2a" })
    h.fake.take(isPage).answer()
    await settle()
    expect(view.getSnapshot()).toMatchObject({
      status: "ready",
      truncated: true,
    })
    expect(titles(view)[0]).toBe("t2a")
    expect(flag(view)).toBe(true)
  })

  it("an answer without an epoch after a switch of the epoch does not hide the difference", async () => {
    const h = setup({ epoch: EPOCH })
    seed(h.fake, 1, 2)
    const view = await open(h.core, WINDOW)
    h.fake.restore(OTHER_EPOCH, TASK, key(1), { title: "zzz" })
    await readCard(h, 1)
    expect(titles(view)).toEqual(["zzz", "t2"])
    // Репліка без епохи: її рядок із рядком поточної не впорядкований.
    h.fake.epoch = null
    h.fake.hold = isPage
    view.refresh()
    await settle()
    h.fake.edit(TASK, key(1), { title: "t1" })
    h.fake.take(isPage).answer()
    await settle()
    h.fake.hold = undefined
    expect(titles(view)).toEqual(["zzz", "t2"])
    expect(flag(view)).toBe(true)
  })
})

describe("a row without visible values (rows 13–16)", () => {
  it("hidden after it was placed: the values of its place stay, and the row shown again is judged by them", async () => {
    const h = setup({ epoch: EPOCH })
    seed(h.fake, 1, 2)
    const view = await open(h.core, FULL)
    h.fake.hold = () => true
    h.core.commit((w) => w.hide(TASK, [key(1)]), h.core.token())
    await settle()
    expect(titles(view)).toEqual(["hidden", "t2"])
    expect(flag(view)).toBe(false)
    // Сусіди ті самі: зміну видно лише проти значень місця.
    h.fake.edit(TASK, key(1), { title: "t1a" })
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(titles(view)).toEqual(["t1a", "t2"])
    expect(flag(view)).toBe(true)
  })

  it("hidden after it was placed and shown again with the same values: no flag", async () => {
    const h = setup({ epoch: EPOCH })
    seed(h.fake, 1, 2)
    const view = await open(h.core, FULL)
    h.fake.hold = () => true
    h.core.commit((w) => w.hide(TASK, [key(1)]), h.core.token())
    await settle()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(titles(view)).toEqual(["t1", "t2"])
    expect(flag(view)).toBe(false)
  })

  it.each([
    ["the same sort value", "t1", false],
    ["another sort value", "zzz", true],
  ] as const)(
    "removed and back with %s (%s): the flag is %s",
    async (_, title, expected) => {
      const h = setup({ epoch: EPOCH })
      seed(h.fake, 1, 2)
      const view = await open(h.core, FULL)
      const single = await open(h.core, cardSpec(1))
      h.fake.setVisibleScopes([])
      single.refresh()
      await settle()
      expect(titles(view)).toEqual(["removed", "t2"])
      h.fake.setVisibleScopes(undefined)
      h.fake.edit(TASK, key(1), { title })
      single.refresh()
      await settle()
      expect(titles(view)).toEqual([title, "t2"])
      expect(flag(view)).toBe(expected)
    }
  )

  it("a page that started before the key was hidden places it without values: shown again it has the flag until `refresh`", async () => {
    const h = setup({ epoch: EPOCH })
    seed(h.fake, 1, 2)
    const view = await open(h.core, WINDOW)
    h.fake.hold = () => true
    view.refresh()
    await settle()
    h.core.commit((w) => w.hide(TASK, [key(1)]), h.core.token())
    await settle()
    h.fake.take(isPage).answer()
    await settle()
    expect(titles(view)).toEqual(["hidden", "t2"])
    expect(flag(view)).toBe(false)
    h.fake.take((r) => isKeys(r) || isCard(r)).answer()
    await settle()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(titles(view)).toEqual(["t1", "t2"])
    expect(flag(view)).toBe(true)
    view.refresh()
    await settle()
    expect(flag(view)).toBe(false)
  })
})

describe("a row that moved to another pair (row 19)", () => {
  it.each(PLACES)(
    "%s: a card read brings the row in another pair with the same fields: the flag, and no value of the old pair is kept",
    async (_, spec, limits) => {
      const h = setup({ epoch: EPOCH, limits })
      h.fake.insert(TASK, taskValues(1, { title: "OLD-PAIR" }))
      seed(h.fake, 2, 3)
      const view = await open(h.core, spec)
      const s = subsetOf(h.core, spec)
      expect(placementOf(s)).toContain("OLD-PAIR")
      expect(flag(view)).toBe(false)
      h.fake.edit(TASK, key(1), { org: T })
      await readCard(h, 1)
      expect(titles(view)).toEqual(["OLD-PAIR", "t2", "t3"])
      expect(placementOf(s)).not.toContain("OLD-PAIR")
      expect(flag(view)).toBe(true)
    }
  )

  // Переїзд принесло саме завантаження: значення старої пари стерто до того, як
  // воно поставило ключ, тож нові лишаються.
  it.each(PLACES)(
    "%s: the load that itself brings the row in another pair places it: no flag",
    async (_, spec, limits) => {
      const h = setup({ epoch: EPOCH, limits })
      seed(h.fake, 1, 3)
      const view = await open(h.core, spec)
      h.fake.edit(TASK, key(1), { org: T, title: "t1b" })
      view.refresh()
      await settle()
      expect(titles(view)).toEqual(["t1b", "t2", "t3"])
      expect(flag(view)).toBe(false)
      expect(placementOf(subsetOf(h.core, spec))).toContain("t1b")
    }
  )

  it("a page row of another pair than the stored one places the key without values", async () => {
    const h = setup({ epoch: EPOCH })
    seed(h.fake, 1, 2)
    const view = await open(h.core, WINDOW)
    const before = h.fake.clock
    h.fake.hold = isPage
    view.refresh()
    await settle()
    h.fake.edit(TASK, key(1), { org: T })
    await readCard(h, 1)
    h.fake.take(isPage).answer(before)
    await settle()
    h.fake.hold = undefined
    // Поля місця ті самі: ознаку дає лише пара відповіді.
    expect(titles(view)).toEqual(["t1", "t2"])
    expect(subsetOf(h.core, WINDOW).placement.has(key(1))).toBe(false)
    expect(flag(view)).toBe(true)
  })
})

describe("the placement values go with the access to the row", () => {
  const SECRET = "SECRET-PLACED"
  const secretRow = (fake: FakeSource) =>
    fake.insert(TASK, taskValues(1, { title: SECRET }))

  it.each([
    ["the key", { keys: [key(1)] as readonly Key[] }],
    ["the pair", { scope: S }],
  ] as const)("a purge of %s drops them in its commit", async (_, target) => {
    const h = setup({ epoch: EPOCH })
    secretRow(h.fake)
    h.fake.insert(TASK, taskValues(2, { org: T }))
    await open(h.core, FULL)
    const s = subsetOf(h.core, FULL)
    expect(placementOf(s)).toContain(SECRET)
    h.core.commit((w) => {
      w.purge(TASK, target)
      expect(placementOf(s)).not.toContain(SECRET)
    }, h.core.token())
    expect([...s.placement.keys()]).toEqual([key(2)])
  })

  it("the row moved, then its old pair is purged: nothing of the old pair stays", async () => {
    const h = setup({ epoch: EPOCH })
    secretRow(h.fake)
    await open(h.core, FULL)
    const s = subsetOf(h.core, FULL)
    expect(placementOf(s)).toContain(SECRET)
    h.fake.edit(TASK, key(1), { org: T, title: "moved" })
    await readCard(h, 1)
    h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token())
    expect(keysIn(h.core.view(FULL).getSnapshot())).toEqual([key(1)])
    expect(placementOf(s)).not.toContain(SECRET)
  })

  it("the row moved, then the rights deny its old pair with no other row in it: nothing of the old pair stays", async () => {
    const h = setup({
      epoch: EPOCH,
      rightsSnapshot: true,
      objects: [taskR, org],
    })
    grant(h.fake, snapshotOf([readRow(S), readRow(T)]))
    secretRow(h.fake)
    h.core.requestRights()
    await settle()
    expect(h.core.rights()).toBeDefined()
    await open(h.core, FULL)
    const s = subsetOf(h.core, FULL)
    expect(placementOf(s)).toContain(SECRET)
    h.fake.edit(TASK, key(1), { org: T, title: "moved" })
    await readCard(h, 1)
    grant(h.fake, snapshotOf([readRow(T)]))
    h.core.requestRights()
    await settle()
    // Передумова: заборону старої пари застосовано.
    expect(h.core.rights()?.rightsVersion).toBe(h.fake.rightsVersion)
    expect(placementOf(s)).not.toContain(SECRET)
  })

  it("an own write that takes the row out of the filter drops them", async () => {
    const h = harness()
    h.fake.insert(TASK, taskValues(1, { title: SECRET }))
    const view = await open(h.core, kept("full"))
    const s = subsetOf(h.core, kept("full"))
    expect(placementOf(s)).toContain(SECRET)
    const row = view.getSnapshot().rows[0]!
    if (!isValued(row)) throw new Error("no row")
    const own = h.core.update(
      TASK,
      key(1),
      { title: "gone" },
      { expectedVersion: row.version }
    )
    expect((await own.settled).ok).toBe(true)
    await settle()
    expect(titles(view)).toEqual([])
    expect(s.placement.size).toBe(0)
  })

  it("a released view keeps none, though its unsubscribe closure still holds it", async () => {
    const h = setup({ epoch: EPOCH, limits: { releaseDelayMs: 10 } })
    secretRow(h.fake)
    const view = h.core.view(FULL)
    const { unsubscribe } = watch(view)
    await settle()
    const s = subsetOf(h.core, FULL)
    expect(placementOf(s)).toContain(SECRET)
    unsubscribe()
    vi.advanceTimersByTime(10)
    expect(s.alive).toBe(false)
    expect(s.placement.size).toBe(0)
  })

  it("a closed core keeps none", async () => {
    const h = setup({ epoch: EPOCH })
    secretRow(h.fake)
    await open(h.core, FULL)
    const s = subsetOf(h.core, FULL)
    expect(placementOf(s)).toContain(SECRET)
    h.core.close("disposed")
    expect(s.placement.size).toBe(0)
  })

  it("the values of a hidden row never leave the view: its snapshot, `sync()`, the SSR snapshot, the write journal, the log", async () => {
    const h = setup({ epoch: EPOCH })
    secretRow(h.fake)
    seed(h.fake, 2, 2)
    const view = await open(h.core, FULL)
    const outputs = () => ({
      view: JSON.stringify(view.getSnapshot()),
      sync: JSON.stringify(h.inspect.sync()),
      ssr: JSON.stringify(h.core.dehydrate()),
    })
    // Позитивний контроль: видимий рядок свої значення показує.
    expect(outputs().view).toContain(SECRET)
    expect(outputs().ssr).toContain(SECRET)
    h.fake.hold = () => true
    h.core.commit((w) => w.hide(TASK, [key(1)]), h.core.token())
    await settle()
    // Передумова: рядок сховано, значення місця вигляд ще тримає.
    expect(titles(view)).toEqual(["hidden", "t2"])
    expect(placementOf(subsetOf(h.core, FULL))).toContain(SECRET)
    const hidden = outputs()
    expect(h.core.dehydrate().subsets).toHaveLength(1)
    expect(h.inspect.sync().length).toBeGreaterThan(0)
    for (const text of Object.values(hidden)) expect(text).not.toContain(SECRET)
    const own = h.core.update(
      TASK,
      key(1),
      { notes: "mine" },
      { expectedVersion: 1 }
    )
    const journal = h.inspect.mutations()
    expect(journal).toHaveLength(1)
    expect(JSON.stringify(journal)).not.toContain(SECRET)
    h.fake.hold = undefined
    h.fake.deliverAll()
    await own.settled
    await settle()
    h.core.commit((w) => w.hideByHorizon(TASK, [key(1)]), h.core.token())
    await settle()
    // Передумова: журнал ядра щось записав.
    expect(h.log.length).toBeGreaterThan(0)
    expect(JSON.stringify(h.log)).not.toContain(SECRET)
  })
})

describe("the comparison is by field, never by the version", () => {
  // Копія реквізиту носія змінюється без нової версії рядка.
  it("the same version with another copy in the order sets the flag", async () => {
    const copied = {
      ...task,
      attributes: [
        ...task.attributes,
        {
          ...catalogEntryAttribute({ name: "carrier", column: "carrier" }),
          copy: true as const,
        },
      ],
    }
    const h = setup({ epoch: EPOCH, objects: [copied, org] })
    for (const n of [1, 2])
      h.fake.insert(TASK, taskValues(n, { carrier: `c${n}` }))
    const view = await open(h.core, {
      kind: "full",
      object: TASK,
      orderBy: [{ attribute: "carrier", direction: "asc" }],
    })
    const versionOf = () => {
      const row = view.getSnapshot().rows[0]!
      return isValued(row) ? row.version : undefined
    }
    const version = versionOf()
    expect(flag(view)).toBe(false)
    h.fake.restore(EPOCH, TASK, key(1), { carrier: "c9" })
    await readCard(h, 1)
    expect(view.getSnapshot().rows[0]).toMatchObject({
      values: { carrier: "c9" },
    })
    expect(versionOf()).toBe(version)
    expect(flag(view)).toBe(true)
  })
})
