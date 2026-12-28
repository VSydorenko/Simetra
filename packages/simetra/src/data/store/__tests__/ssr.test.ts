import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  coreInternals,
  createCore,
  inspectCore,
  type CoreSession,
} from "../core"
import type { ServerFunctionAdapter } from "../../adapter"
import { sectionConfirmed } from "../section-store"
import { createCoreSource, createReadLimiter } from "../source"
import type { FakeSource } from "../testing/fake-source"
import {
  DEFAULT_CORE_LIMITS,
  type CoreLimits,
  type CoreSnapshot,
  type ViewSpec,
  type Writer,
} from "../types"
import type { CatalogEntry, RightsRow, RightsSnapshot } from "simetra/model"
import {
  SCOPE_KIND_ID,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import {
  bigTask,
  ORG,
  S,
  TASK,
  isCard,
  isPage,
  key,
  seed,
  settle,
  setup,
  task,
  org,
  taskValues,
  watch,
  isValued,
} from "./core-support"
import { collectCore } from "./oracles"

/*
 * SSR-знімок ядра (`docs/architecture/client-data.md` «SSR-гідратація»). Знімок — довірча
 * межа: те, що в ньому, йде в HTML, тож сентинели значень шукаємо в самому
 * JSON, а не в структурі, яку знає лише цей код.
 */

const T = "00000000-0000-4000-8000-0000000000b2"
const RELEASE = DEFAULT_CORE_LIMITS.releaseDelayMs

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const write = (core: CoreSession, fn: (w: Writer) => void) =>
  core.commit(fn, core.token())

const keysView = (...ns: number[]): ViewSpec => ({
  kind: "keys",
  object: TASK,
  keys: ns.map(key),
})
const card = (n: number): ViewSpec => ({
  kind: "card",
  object: TASK,
  key: key(n),
})
const section = (n: number): ViewSpec => ({
  kind: "section",
  object: TASK,
  owner: key(n),
  section: "lines",
})
const win: ViewSpec = {
  kind: "window",
  object: TASK,
  orderBy: [{ attribute: "title", direction: "asc" }],
}
const full: ViewSpec = {
  kind: "full",
  object: TASK,
  orderBy: [{ attribute: "title", direction: "asc" }],
}
const lines = (qty: number) => [{ ref: key(900 + qty), qty, lineNumber: 1 }]

/** Titles that sort as the numbers do, so the order of `win` is the key order. */
const seedOrdered = (fake: FakeSource, to: number) => {
  for (let n = 1; n <= to; n++)
    fake.insert(
      TASK,
      taskValues(n, { title: `r${String(n).padStart(3, "0")}` })
    )
}

const jsonBytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), "utf8")

/** Знімок, яким його бачить клієнт: пройшов через JSON, як через HTML. */
const through = (snapshot: CoreSnapshot): CoreSnapshot =>
  JSON.parse(JSON.stringify(snapshot)) as CoreSnapshot

/** A second core over the same fake server, counting its `version` requests. */
function coreOver(
  fake: FakeSource,
  limits: Partial<CoreLimits> = {},
  rightsSnapshot = false
) {
  const versions = { calls: 0 }
  const merged = { ...DEFAULT_CORE_LIMITS, ...limits }
  // Той самий `read` в адаптері й порту: версія йде в запиті частин об'єктів.
  const read: ServerFunctionAdapter["read"] = (items) => {
    versions.calls += items.filter((item) => item.type === "version").length
    return fake.adapter.read(items)
  }
  const adapter: ServerFunctionAdapter = {
    capabilities: fake.adapter.capabilities,
    read,
  }
  const source = createCoreSource(
    () => adapter,
    fake.index,
    createReadLimiter(merged.readParallel),
    { run: fake.server.run, read }
  )
  const core = createCore({
    subject: "u1",
    sortLanguage: "en-US",
    timezone: "UTC",
    source,
    index: fake.index,
    limits,
    ...(rightsSnapshot ? { rightsSnapshot: true } : {}),
  })
  collectCore(core, fake)
  return { core, inspect: inspectCore(core), versions }
}

/**
 * Every view of the old core must show in the new one what it showed. A hidden
 * row carries no facts of the row on either side, so
 * the whole snapshot compares.
 */
const expectSameViews = (
  from: CoreSession,
  to: CoreSession,
  specs: readonly ViewSpec[]
) => {
  for (const spec of specs)
    expect(to.view(spec).getSnapshot()).toEqual(from.view(spec).getSnapshot())
}

const heldSpecs = (core: CoreSession) =>
  [...coreInternals(core).registry.subsets()].map((s) => s.form.spec)

describe("what the snapshot carries", () => {
  it("a view with a bigint operand: its spec carries the integer text", async () => {
    const { core } = setup({ objects: [bigTask] })
    watch(
      core.view({
        kind: "full",
        object: TASK,
        where: { attribute: "big", op: "eq", value: 9007199254740993n },
      })
    )
    await settle()
    expect(through(core.dehydrate()).subsets).toMatchObject([
      { spec: { where: { value: "9007199254740993" } } },
    ])
  })

  it("a window of several pages: the rows of its own pages, the cursors and the edges", async () => {
    const { core, fake } = setup({ limits: { windowPage: 10 } })
    seedOrdered(fake, 45)
    const handle = core.view(win)
    watch(handle)
    await settle()
    handle.loadAfter()
    await settle()
    handle.loadAfter()
    await settle()
    const snapshot = through(core.dehydrate())
    expect(snapshot.format).toBe(1)
    const [sub] = snapshot.subsets
    expect(sub!.window!.pages.map((p) => p.size)).toEqual([10, 10, 10])
    expect(sub!.window!.pages.map((p) => p.lower.kind)).toEqual([
      "start",
      "after",
      "after",
    ])
    const lower = sub!.window!.pages[1]!.lower
    expect(lower.kind === "start" ? undefined : lower.cursor.key).toBe(key(10))
    expect(sub!.window!.atStart).toBe(true)
    expect(sub!.atEnd).toBe(false)
    // Рядки 31–45 ядро не читало: у знімку їх нема.
    expect(snapshot.objects[TASK]!.slots).toHaveLength(30)

    const next = coreOver(fake, { windowPage: 10 })
    next.core.hydrate(snapshot)
    expectSameViews(core, next.core, [win])
    expect(next.inspect.violations()).toEqual([])
  })

  it("a full view, a keys view and a card with a lazy field show the same after hydrate", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 4)
    const specs = [full, keysView(2, 3), card(1)]
    for (const spec of specs) watch(core.view(spec))
    await settle()
    const snapshot = through(core.dehydrate())
    // Ліниве поле картки йде з версією, з якою його прочитано.
    const cardRow = snapshot.objects[TASK]!.slots.find(
      (slot) => Array.isArray(slot) && slot[1]?.lazy !== undefined
    )
    expect(cardRow).toBeDefined()
    expect(core.view(card(1)).getSnapshot().rows[0]).toMatchObject({
      values: { notes: "body 1" },
    })

    const before = fake.log.length
    const next = coreOver(fake)
    next.core.hydrate(snapshot)
    expectSameViews(core, next.core, specs)
    expect(next.core.view(card(1)).getSnapshot().rows[0]).toMatchObject({
      values: { notes: "body 1" },
      staleFields: [],
    })
    expect(fake.log.length).toBe(before)
    expect(next.inspect.violations()).toEqual([])
  })

  it("a tabular section with its lines and completeness", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines(5))
    const specs = [keysView(1), section(1)]
    for (const spec of specs) watch(core.view(spec))
    await settle()
    const snapshot = through(core.dehydrate())
    expect(snapshot.sections[TASK]).toMatchObject([
      { owner: key(1), section: "lines", complete: true },
    ])
    const next = coreOver(fake)
    next.core.hydrate(snapshot)
    expectSameViews(core, next.core, specs)
    expect(
      next.core.view(section(1)).getSnapshot().section?.lines
    ).toHaveLength(1)
    expect(next.inspect.violations()).toEqual([])
  })

  it("a removed row is a slot without values and keeps its place", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 3)
    const spec = keysView(1, 2, 3)
    watch(core.view(spec))
    await settle()
    fake.remove(TASK, key(2))
    void core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(core.view(spec).getSnapshot().rows[1]).toMatchObject({
      key: key(2),
      state: "removed",
    })
    const snapshot = through(core.dehydrate())
    expect(snapshot.objects[TASK]!.slots).toContainEqual({
      key: key(2),
      state: "removed",
      scope: expect.any(String),
    })
    const next = coreOver(fake)
    next.core.hydrate(snapshot)
    expectSameViews(core, next.core, [spec])
  })

  it("a stale row is served with the stale flag, and the first read after hydrate clears it", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 2)
    const spec = keysView(1, 2)
    watch(core.view(spec))
    await settle()
    write(core, (w) => w.markStale(TASK, [key(1)], 99))
    expect(core.view(spec).getSnapshot().rows[0]).toMatchObject({
      state: "stale",
      stale: true,
    })
    const snapshot = through(core.dehydrate())
    const next = coreOver(fake)
    next.core.hydrate(snapshot)
    expectSameViews(core, next.core, [spec])
    expect(next.core.view(spec).getSnapshot().rows[1]).toMatchObject({
      stale: false,
    })
    // Позначка «не доведено з гідратації» знімається звіркою після неї.
    const handle = next.core.view(spec)
    watch(handle)
    next.core.endHydration()
    await settle()
    expect(handle.getSnapshot().rows[0]).toMatchObject({ state: "synced" })
    expect(handle.getSnapshot().rows[0]).toMatchObject({ stale: false })
  })

  it("an include target is held with the view and shows in refs", async () => {
    const { core, fake } = setup()
    const org = key(10_001)
    fake.insert(ORG, { ref: org })
    fake.insert(TASK, taskValues(1, { org }))
    const spec: ViewSpec = { kind: "full", object: TASK, include: ["org"] }
    watch(core.view(spec))
    await settle()
    const snapshot = through(core.dehydrate())
    expect(snapshot.objects[ORG]!.slots).toHaveLength(1)
    const next = coreOver(fake)
    next.core.hydrate(snapshot)
    expectSameViews(core, next.core, [spec])
    expect(next.inspect.violations()).toEqual([])
  })
})

describe("what the snapshot never carries", () => {
  it("rows of a released view and of a view that is reading again, whose rows stay in the store", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 3)
    for (const n of [1, 2, 3]) fake.edit(TASK, key(n), { title: `SECRET-${n}` })
    const gone = watch(core.view(keysView(1)))
    watch(core.view(keysView(2)))
    const again = core.view(keysView(3))
    watch(again)
    await settle()
    gone.unsubscribe()
    vi.advanceTimersByTime(RELEASE)
    // Вигляд 3 читає наново: його рядки ще в сховищі, але він не `ready`.
    fake.hold = () => true
    again.refresh()
    await settle()
    expect(again.getSnapshot().status).toBe("refreshing")
    expect(
      coreInternals(core).objects.get(TASK)!.rows.get(key(3))
    ).toBeDefined()
    const text = JSON.stringify(core.dehydrate())
    expect(text).toContain("SECRET-2")
    expect(text).not.toContain("SECRET-1")
    expect(text).not.toContain("SECRET-3")
    expect(coreInternals(core).objects.get(TASK)!.rows.get(key(1))).toBe(
      undefined
    )
  })

  it("the values of a hidden key, and the lines of its tabular section", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 2)
    fake.edit(TASK, key(1), { title: "SECRET-HIDDEN", notes: "SECRET-NOTES" })
    fake.edit(TASK, key(2), { title: "OPEN-ROW" })
    fake.setLines(TASK, key(1), "lines", lines(7_777_777))
    const specs = [keysView(1, 2), card(1), section(1)]
    for (const spec of specs) watch(core.view(spec))
    await settle()
    // Позитивний контроль: до позначки ті самі значення в знімку є.
    const open = JSON.stringify(core.dehydrate())
    for (const sentinel of ["SECRET-HIDDEN", "SECRET-NOTES", "7777777"])
      expect(open).toContain(sentinel)

    // Ключ зі старою позначкою `stale` теж іде слотом без фактів рядка.
    write(core, (w) => w.markStale(TASK, [key(1)], 99))
    fake.hold = () => true
    write(core, (w) => w.hide(TASK, [key(1)]))
    const snapshot = core.dehydrate()
    const text = JSON.stringify(snapshot)
    for (const sentinel of ["SECRET-HIDDEN", "SECRET-NOTES", "7777777"])
      expect(text).not.toContain(sentinel)
    expect(text).toContain("OPEN-ROW")
    expect(snapshot.objects[TASK]!.slots).toContainEqual({
      key: key(1),
      state: "hidden",
      scope: expect.any(String),
    })

    const next = coreOver(fake)
    next.core.hydrate(through(snapshot))
    expectSameViews(core, next.core, specs)
    // Слот `hidden` дає варіант `hidden`: лише ключ і стан.
    expect(next.core.view(keysView(1, 2)).getSnapshot().rows[0]).toEqual({
      key: key(1),
      state: "hidden",
    })
  })

  it("the lines of an owner hidden by the horizon, which stay in the store", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines(8_888_888))
    for (const spec of [keysView(1), section(1)]) watch(core.view(spec))
    await settle()
    expect(JSON.stringify(core.dehydrate())).toContain("8888888")
    // Горизонт ставить ту саму позначку, що й `hide`, але рядки ТЧ не стирає.
    coreInternals(core).objects.get(TASK)!.rows.get(key(1))!.stale.hidden = {
      epoch: 1_000_000,
    }
    expect(
      coreInternals(core).objects.get(TASK)!.sections.get(key(1), "lines")
    ).toBeDefined()
    const snapshot = core.dehydrate()
    expect(JSON.stringify(snapshot)).not.toContain("8888888")
    expect(snapshot.sections[TASK] ?? []).toEqual([])

    const next = coreOver(fake)
    next.core.hydrate(through(snapshot))
    expect(next.core.view(section(1)).getSnapshot().section).toMatchObject({
      ownerVersion: undefined,
      complete: false,
      lines: [],
    })
  })

  it("the sort values of a cursor whose row is hidden: the window is left out", async () => {
    const { core, fake } = setup({ limits: { windowPage: 10 } })
    for (let n = 1; n <= 25; n++)
      fake.insert(
        TASK,
        taskValues(n, {
          title:
            n === 10 ? "r10-CURSOR-SECRET" : `r${String(n).padStart(2, "0")}`,
        })
      )
    const handle = core.view(win)
    watch(handle)
    await settle()
    handle.loadAfter()
    await settle()
    // Позитивний контроль: курсор другої сторінки несе значення ключа 10.
    expect(JSON.stringify(core.dehydrate().subsets[0]!.window)).toContain(
      "CURSOR-SECRET"
    )
    fake.hold = () => true
    write(core, (w) => w.hide(TASK, [key(10)]))
    const snapshot = core.dehydrate()
    expect(JSON.stringify(snapshot)).not.toContain("CURSOR-SECRET")
    expect(snapshot.subsets).toEqual([])
  })
})

describe("an owner header held by a view that is not ready", () => {
  it("the section view shows the same owner state without the header row in the snapshot", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    fake.edit(TASK, key(1), { title: "SECRET-HEADER" })
    fake.setLines(TASK, key(1), "lines", lines(3))
    const header = core.view(keysView(1))
    watch(header)
    watch(core.view(section(1)))
    await settle()
    fake.hold = () => true
    header.refresh()
    await settle()
    expect(core.view(section(1)).getSnapshot().section?.ownerState).toBe(
      "synced"
    )
    const snapshot = through(core.dehydrate())
    expect(JSON.stringify(snapshot)).not.toContain("SECRET-HEADER")
    const next = coreOver(fake)
    next.core.hydrate(snapshot)
    expectSameViews(core, next.core, [section(1)])
  })
})

// `complete` судить одне правило над тим, що клієнт має сам. Без шапки у знімку
// чи без відомої поточної епохи версій клієнт каже `false` там, де сервер сказав
// `true`; навпаки — ніколи: масив зі старих рядків стер би чужі зміни.
describe("complete of a section view over a hydration", () => {
  const EPOCH = "e".repeat(64)
  const OTHER = "f".repeat(64)
  type Harness = ReturnType<typeof setup>
  const isLines = (read: { query?: unknown }) =>
    typeof read.query === "object" &&
    read.query !== null &&
    "tabularSection" in read.query
  const completeOf = (core: CoreSession) =>
    core.view(section(1)).getSnapshot().section?.complete
  const headerOf = (core: CoreSession) =>
    coreInternals(core).objects.get(TASK)!.rows.get(key(1))

  /** A core over seeded tasks with lines after `act`, and a core hydrated from it. */
  async function pages(act: (h: Harness) => Promise<void>) {
    const h = setup({ epoch: EPOCH })
    seed(h.fake, 1, 2)
    h.fake.setLines(TASK, key(1), "lines", lines(3))
    await act(h)
    const next = coreOver(h.fake)
    next.core.hydrate(through(h.core.dehydrate()))
    return { ...h, next }
  }
  const sectionAlone = async ({ core }: Harness) => {
    watch(core.view(section(1)))
    await settle()
  }

  /** The view as it shows, without the one fact each side judges by itself. */
  const besidesComplete = (core: CoreSession) => {
    const { section: shown, ...rest } = core.view(section(1)).getSnapshot()
    return { ...rest, section: { ...shown, complete: undefined } }
  }
  /** `true` over lines the held header does not confirm: what must never show. */
  const falselyComplete = (core: CoreSession) => {
    const header = headerOf(core)
    const held = coreInternals(core)
      .objects.get(TASK)!
      .sections.get(key(1), "lines")
    return (
      completeOf(core) === true &&
      !sectionConfirmed(header, held, header?.versionEpoch ?? null)
    )
  }
  const cardAndSection = async ({ core }: Harness) => {
    watch(core.view(card(1)))
    watch(core.view(section(1)))
    await settle()
  }

  const cases: [string, boolean, boolean, (h: Harness) => Promise<void>][] = [
    ["the card and the section are ready", true, true, cardAndSection],
    ["the section alone", true, false, sectionAlone],
    [
      "the card is being re-read",
      true,
      false,
      async ({ core, fake }) => {
        const header = core.view(card(1))
        watch(header)
        watch(core.view(section(1)))
        await settle()
        fake.hold = () => true
        header.refresh()
        await settle()
      },
    ],
    [
      "the snapshot holds rows of two version epochs",
      true,
      false,
      async ({ core, fake }) => {
        fake.epoch = OTHER
        await core.preload(keysView(2), { ttlMs: 600_000 })
        fake.epoch = EPOCH
        const header = core.view(card(1))
        watch(header)
        const mounted = core.view(section(1))
        watch(mounted)
        await settle()
        // Відповідь, що перемкнула епоху, сама лишає рядки під сумнівом.
        header.refresh()
        mounted.refresh()
        await settle()
        const json = JSON.stringify(core.dehydrate())
        expect(json).toContain(OTHER)
        expect(json).toContain(EPOCH)
      },
    ],
    [
      "every row is of an older epoch than the lines, their header is absent",
      true,
      false,
      async ({ core, fake }) => {
        fake.epoch = OTHER
        await core.preload(keysView(2), { ttlMs: 600_000 })
        fake.epoch = EPOCH
        const mounted = core.view(section(1))
        watch(mounted)
        await settle()
        mounted.refresh()
        await settle()
        const { objects, sections } = core.dehydrate()
        expect(JSON.stringify(objects)).not.toContain(EPOCH)
        expect(JSON.stringify(sections)).toContain(EPOCH)
      },
    ],
    [
      "the lines were read without a version epoch",
      true,
      false,
      async ({ core, fake }) => {
        fake.epoch = null
        watch(core.view(section(1)))
        await settle()
        fake.epoch = EPOCH
        const header = core.view(card(1))
        watch(header)
        await core.preload(keysView(2), { ttlMs: 600_000 })
        await settle()
        // Епоху дістає лише шапка: рядки ТЧ лишаються прочитаними без неї.
        header.refresh()
        await settle()
        // Шапка перечитується: знімок її не несе.
        fake.hold = () => true
        header.refresh()
        await settle()
        const { objects, sections } = core.dehydrate()
        expect(objects[TASK]!.slots).toHaveLength(1)
        expect(sections[TASK]).toMatchObject([{ epoch: null }])
      },
    ],
    [
      "the lines are older than the header",
      false,
      false,
      async ({ core, fake }) => {
        const header = core.view(card(1))
        watch(header)
        // ТЧ без підписника шапки не наздоганяє, тож лишається готовою.
        await core.preload(section(1), { ttlMs: 600_000 })
        await settle()
        fake.edit(TASK, key(1), { title: "newer" })
        header.refresh()
        await settle()
        fake.hold = () => true
        header.refresh()
        await settle()
      },
    ],
    // Шапка підтверджена, тож `false` тримає лише позначка самих рядків.
    [
      "the header is confirmed, the lines are marked by an epoch switch",
      false,
      false,
      async ({ core, fake }) => {
        fake.epoch = OTHER
        await core.preload(section(1), { ttlMs: 600_000 })
        fake.epoch = EPOCH
        const header = core.view(card(1))
        watch(header)
        await settle()
        header.refresh()
        core.view(section(1)).refresh()
        await settle()
        fake.epoch = null
        core.view(section(1)).refresh()
        await settle()
        fake.epoch = EPOCH
        header.refresh()
        await settle()
        const { objects, sections } = core.dehydrate()
        expect(objects[TASK]!.slots).toHaveLength(1)
        expect(sections[TASK]).toMatchObject([{ stale: true }])
      },
    ],
  ]

  it.each(cases)(
    "the client judges the lines by what it holds: %s",
    async (_, server, client, act) => {
      const { core, next } = await pages(act)
      expect(completeOf(core)).toBe(server)
      expect(completeOf(next.core)).toBe(client)
      expect(falselyComplete(next.core)).toBe(false)
      expect(besidesComplete(next.core)).toEqual(besidesComplete(core))
    }
  )

  it.each(cases)(
    "the re-read after the hydration makes it true by itself: %s",
    async (_, _server, _client, act) => {
      const { fake, next } = await pages(act)
      fake.hold = undefined
      watch(next.core.view(section(1)))
      next.core.endHydration()
      await settle()
      expect(completeOf(next.core)).toBe(true)
      expect(falselyComplete(next.core)).toBe(false)
    }
  )

  // Першу епоху сесії приносить чужа відповідь: записів сховища вона не чіпає.
  it.each(cases)(
    "an unrelated answer before the re-read does not leave it false: %s",
    async (_, _server, _client, act) => {
      const { fake, next } = await pages(act)
      fake.hold = undefined
      watch(next.core.view(card(1)))
      watch(next.core.view(section(1)))
      watch(next.core.view(keysView(2)))
      await settle()
      expect(falselyComplete(next.core)).toBe(false)
      next.core.endHydration()
      await settle()
      expect(completeOf(next.core)).toBe(true)
    }
  )

  it("a newer header makes it false until the lines are read again", async () => {
    const { fake, next } = await pages(cardAndSection)
    expect(completeOf(next.core)).toBe(true)
    fake.edit(TASK, key(1), { title: "newer" })
    fake.hold = isLines
    const header = next.core.view(card(1))
    watch(header)
    watch(next.core.view(section(1)))
    header.refresh()
    await settle()
    expect(completeOf(next.core)).toBe(false)
    fake.hold = undefined
    while (fake.pending.length > 0) fake.take().answer()
    next.core.endHydration()
    await settle()
    expect(completeOf(next.core)).toBe(true)
  })

  // Версії шапки, якої сховище не тримає, вигляд ТЧ не бачить, тож
  // без шапки `true` стояло б над рядками, старішими за неї.
  it.each<[string, (h: Pick<Harness, "core" | "fake">) => Promise<void>]>([
    [
      "an own update of the owner",
      async ({ core, fake }) => {
        const m = core.update(
          TASK,
          key(1),
          { title: "mine" },
          { expectedVersion: fake.row(TASK, key(1))!.version }
        )
        await settle()
        expect((await m.settled).ok).toBe(true)
      },
    ],
    [
      "a known newer version of the owner",
      async ({ core, fake }) => {
        const v = fake.edit(TASK, key(1), { title: "theirs" })
        core.commit((w) => w.markStale(TASK, [key(1)], v), core.token())
        await settle()
      },
    ],
  ])("without the header it stays false after %s", async (_, raise) => {
    const { fake, next } = await pages(sectionAlone)
    watch(next.core.view(section(1)))
    fake.hold = (read) => typeof read.query === "object"
    expect(completeOf(next.core)).toBe(false)
    next.core.endHydration()
    expect(completeOf(next.core)).toBe(false)
    await raise({ ...next, fake })
    expect(headerOf(next.core)).toBeUndefined()
    expect(completeOf(next.core)).toBe(false)
  })

  it("an answer of another version epoch makes it false until the lines are read again", async () => {
    const { fake, next } = await pages(cardAndSection)
    expect(completeOf(next.core)).toBe(true)
    fake.epoch = OTHER
    fake.hold = isLines
    watch(next.core.view(keysView(2)))
    await settle()
    expect(completeOf(next.core)).toBe(false)
    fake.hold = undefined
    while (fake.pending.length > 0) fake.take().answer()
    watch(next.core.view(section(1)))
    next.core.endHydration()
    await settle()
    expect(completeOf(next.core)).toBe(true)
  })
})

describe("hydrate", () => {
  // Сховище бере копію знімка: значення, якого не прочитати, до нього не
  // доходить, а ядро лишається порожнім і читає рядок із сервера.
  it("a snapshot value that cannot be read: the snapshot is invalid, the core reads the row itself", async () => {
    const objects = [
      {
        ...task,
        attributes: task.attributes.map((a) =>
          a.name === "title" ? { ...a, type: "Json" as const } : a
        ),
      },
    ]
    const { core, fake } = setup({ objects })
    fake.insert(TASK, taskValues(1, { title: { a: 1 } }))
    watch(core.view(card(1)))
    await settle()
    const snapshot = through(core.dehydrate())
    let reads = 0
    const title = Object.defineProperty({}, "a", {
      enumerable: true,
      get: () => {
        reads++
        throw new Error("getter")
      },
    })
    const [values] = snapshot.objects[TASK]!.slots[0] as [
      Record<string, unknown>,
    ]
    values.title = title
    const next = coreOver(fake)
    expect(() => next.core.hydrate(snapshot)).toThrow(
      expect.objectContaining({ code: "data.snapshot-invalid" })
    )
    const view = next.core.view(card(1))
    watch(view)
    await settle()
    expect(reads).toBeGreaterThan(0)
    expect(view.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ values: { title: { a: 1 } } }],
    })
  })

  it("a card whose target the server did not return starts no read on mount", async () => {
    const { core, fake } = setup()
    fake.insert(TASK, taskValues(1, { org: key(10_001) }))
    const spec: ViewSpec = {
      kind: "card",
      object: TASK,
      key: key(1),
      include: ["org"],
    }
    watch(core.view(spec))
    await settle()
    const snapshot = through(core.dehydrate())
    const before = fake.log.length
    const next = coreOver(fake)
    next.core.hydrate(snapshot)
    const view = next.core.view(spec)
    watch(view)
    await settle()
    expect(view.getSnapshot().rows).toMatchObject([{ refs: { org: null } }])
    expect(fake.log.length).toBe(before)
  })

  it("makes the views ready and loaded: a subscription starts no read, a re-read takes them", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 5)
    const specs = [full, card(1), keysView(2)]
    for (const spec of specs) watch(core.view(spec))
    await settle()
    const snapshot = through(core.dehydrate())

    const before = fake.log.length
    const next = coreOver(fake)
    const timers = vi.getTimerCount()
    next.core.hydrate(snapshot)
    expect(vi.getTimerCount()).toBe(timers)
    for (const spec of specs) {
      const subset = coreInternals(next.core).registry.find(spec)!
      expect(subset).toMatchObject({ loaded: true, status: "ready" })
      watch(next.core.view(spec))
    }
    await settle()
    expect(fake.log.length).toBe(before)

    void next.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    // Склад і картка перечитуються: це доводить, що `revalidate` їх бере.
    expect(fake.log.length).toBeGreaterThan(before)
    expect(fake.log.slice(before).filter(isPage)).toHaveLength(1)
  })

  it("the snapshot holds a view until its first subscription; endHydration releases the rest after the delay, once", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 3)
    const specs = [keysView(1), keysView(2)]
    for (const spec of specs) watch(core.view(spec))
    await settle()
    const snapshot = through(core.dehydrate())

    const next = coreOver(fake)
    next.core.hydrate(snapshot)
    watch(next.core.view(specs[0]!))
    next.core.endHydration()
    await settle()
    const before = fake.log.length
    const timers = vi.getTimerCount()
    expect(heldSpecs(next.core)).toHaveLength(2)
    vi.advanceTimersByTime(RELEASE)
    // Невзята підмножина звільнилась, взята тримається.
    expect(heldSpecs(next.core)).toEqual([specs[0]])
    expect(next.inspect.violations()).toEqual([])

    next.core.endHydration()
    expect(fake.log.length).toBe(before)
    expect(vi.getTimerCount()).toBeLessThanOrEqual(timers)
    expect(next.versions.calls).toBe(1)
  })

  it("endHydration asks for the version and re-reads the visible views of every object, synchronously", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 3)
    fake.insert(ORG, { ref: key(10_001) })
    const specs = [
      keysView(1),
      keysView(2),
      { kind: "keys", object: ORG, keys: [key(10_001)] } as const,
    ]
    for (const spec of specs) watch(core.view(spec))
    await settle()
    const snapshot = through(core.dehydrate())

    const next = coreOver(fake)
    next.core.hydrate(snapshot)
    for (const spec of specs) watch(next.core.view(spec))
    const before = fake.log.length
    const requests = fake.requests.length
    next.core.endHydration()
    // Запити поставлено до першої мікрозадачі: між об'єктами `await` нема, тож
    // збирач віддає їх разом із `version` одним запитом.
    await Promise.resolve()
    expect(fake.log.length).toBeGreaterThan(before)
    expect(fake.requests.length).toBe(requests + 1)
    await settle()
    expect(fake.requests.length).toBe(requests + 1)
    expect(next.versions.calls).toBe(1)
    const objects = new Set(
      fake.log
        .slice(before)
        .map((r) => `${r.query!.object.kind}.${r.query!.object.name}`)
    )
    expect(objects).toEqual(new Set([TASK, ORG]))
  })

  it.each([
    ["another format", (s: CoreSnapshot) => ({ ...s, format: 2 })],
    [
      "an unknown object",
      (s: CoreSnapshot) => ({
        ...s,
        objects: { "Catalog.Nope": { epoch: null, slots: [] } },
      }),
    ],
    [
      "a view of an unknown kind",
      (s: CoreSnapshot) => ({
        ...s,
        subsets: s.subsets.map((sub) => ({
          ...sub,
          spec: { ...sub.spec, kind: "nope" },
        })),
      }),
    ],
    [
      "a layout out of the slots",
      (s: CoreSnapshot) => ({
        ...s,
        subsets: s.subsets.map((sub) => ({ ...sub, layout: [0, 99] })),
      }),
    ],
    [
      "lines nobody holds",
      (s: CoreSnapshot) => ({
        ...s,
        sections: {
          [TASK]: [
            {
              owner: key(1),
              section: "lines",
              lines: [],
              ownerVersion: 1,
              epoch: null,
              complete: true,
              scope: null,
            },
          ],
        },
      }),
    ],
  ])(
    "refuses %s with data.snapshot-invalid and writes nothing",
    async (_, break_) => {
      const { core, fake } = setup()
      seed(fake, 1, 2)
      watch(core.view(keysView(1, 2)))
      await settle()
      const snapshot = through(core.dehydrate())
      const next = coreOver(fake)
      expect(() => next.core.hydrate(break_(snapshot) as CoreSnapshot)).toThrow(
        expect.objectContaining({ code: "data.snapshot-invalid" })
      )
      expect(next.inspect.rowCount()).toBe(0)
      expect(heldSpecs(next.core)).toEqual([])
      // Отказ не витрачає гідратацію: правильний знімок ще береться.
      next.core.hydrate(snapshot)
      expect(heldSpecs(next.core)).toHaveLength(1)
    }
  )

  it("names the part of the snapshot, never its strings", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 2)
    watch(core.view(keysView(1, 2)))
    await settle()
    const snapshot = through(core.dehydrate())
    const next = coreOver(fake)
    let error: unknown
    try {
      next.core.hydrate({
        ...snapshot,
        objects: { "Catalog.NAME-FROM-SNAPSHOT": { epoch: null, slots: [] } },
      })
    } catch (caught) {
      error = caught
    }
    expect(error).toMatchObject({ code: "data.snapshot-invalid" })
    expect((error as Error).message).not.toContain("NAME-FROM-SNAPSHOT")
  })

  it("is taken once, and only into a core without views", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 2)
    watch(core.view(keysView(1)))
    await settle()
    const snapshot = through(core.dehydrate())

    const hydrated = coreOver(fake)
    hydrated.core.hydrate(snapshot)
    expect(() => hydrated.core.hydrate(snapshot)).toThrow(
      expect.objectContaining({ code: "data.hydrate-not-fresh" })
    )

    const busy = coreOver(fake)
    watch(busy.core.view(keysView(2)))
    expect(() => busy.core.hydrate(snapshot)).toThrow(
      expect.objectContaining({ code: "data.hydrate-not-fresh" })
    )
    expect(busy.inspect.rowCount()).toBe(0)
  })

  it("does nothing after close, and a closed core gives no snapshot", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 2)
    watch(core.view(keysView(1)))
    await settle()
    const snapshot = through(core.dehydrate())
    const next = coreOver(fake)
    next.core.close("disposed")
    const before = fake.log.length
    next.core.hydrate(snapshot)
    next.core.endHydration()
    await settle()
    expect(fake.log.length).toBe(before)
    expect(next.inspect.rowCount()).toBe(0)
    expect(() => next.core.dehydrate()).toThrow(
      expect.objectContaining({ code: "data.dehydrate-closed" })
    )
  })
})

// Місце рядка після гідратації (`docs/superpowers/specs/2026-12-14-row-placement-design.md`
// §5.3, рядки 15 і 18 §5.6): знімок несе індекси ключів не на своєму місці, а
// значень, за якими їх поставлено, не несе.
describe("the place of a row after hydrate (row-placement spec §5.3)", () => {
  const listed = [
    ["full", full],
    ["window", win],
  ] as const
  const flag = (core: CoreSession, spec: ViewSpec) =>
    core.view(spec).getSnapshot().needsRefresh

  it.each(listed)(
    "%s: a row the donor showed out of its place keeps the flag at once, until `refresh`; its old sort value stays on the server",
    async (_, spec) => {
      const { core, fake } = setup()
      fake.insert(TASK, taskValues(1, { title: "a-OLD-PLACE" }))
      for (const n of [2, 3]) fake.insert(TASK, taskValues(n))
      watch(core.view(spec))
      await settle()
      expect(core.dehydrate().subsets[0]).not.toHaveProperty("misplaced")
      fake.edit(TASK, key(1), { title: "zzz" })
      // Читання картки, після якого картку відпущено: знімок лише зі списком.
      watch(core.view(card(1)))
      core.view(card(1)).refresh()
      await settle()
      expect(flag(core, spec)).toBe(true)
      const snapshot = core.dehydrate()
      expect(JSON.stringify(snapshot)).not.toContain("OLD-PLACE")
      expect(
        snapshot.subsets.find((s) => s.spec.kind === spec.kind)
      ).toMatchObject({ misplaced: [0, 1] })

      const next = coreOver(fake)
      next.core.hydrate(through(snapshot))
      expectSameViews(core, next.core, [spec])
      expect(flag(next.core, spec)).toBe(true)
      watch(next.core.view(spec))
      next.core.view(spec).refresh()
      await settle()
      expect(
        next.core
          .view(spec)
          .getSnapshot()
          .rows.map((r) => r.key)
      ).toEqual([key(2), key(3), key(1)])
      expect(flag(next.core, spec)).toBe(false)
    }
  )

  it.each(listed)(
    "%s: rows in their place have no flag after hydrate; a later foreign sort value sets it",
    async (_, spec) => {
      const { core, fake } = setup()
      seed(fake, 1, 3)
      watch(core.view(spec))
      await settle()
      const next = coreOver(fake)
      next.core.hydrate(through(core.dehydrate()))
      expect(flag(next.core, spec)).toBe(false)
      watch(next.core.view(spec))
      fake.edit(TASK, key(1), { title: "zzz" })
      await next.core.revalidate(TASK, { visibleOnly: false })
      expect(flag(next.core, spec)).toBe(true)
    }
  )

  it.each(listed)(
    "%s: a hidden slot is placed without values: once shown it has the flag until `refresh`",
    async (_, spec) => {
      const { core, fake } = setup()
      seed(fake, 1, 2)
      watch(core.view(spec))
      await settle()
      fake.hold = () => true
      write(core, (w) => w.hide(TASK, [key(1)]))
      const snapshot = core.dehydrate()
      fake.hold = undefined
      const next = coreOver(fake)
      next.core.hydrate(through(snapshot))
      const view = next.core.view(spec)
      expect(view.getSnapshot().rows[0]).toMatchObject({ state: "hidden" })
      expect(flag(next.core, spec)).toBe(false)
      watch(view)
      await next.core.revalidate(TASK, { visibleOnly: false })
      expect(isValued(view.getSnapshot().rows[0])).toBe(true)
      expect(flag(next.core, spec)).toBe(true)
      view.refresh()
      await settle()
      expect(flag(next.core, spec)).toBe(false)
    }
  )

  it.each([
    ["out of the slots", full, [0, 99]],
    ["of a row the list does not show", full, [2, 1]],
    ["of a view without an order", keysView(1, 2), [0, 1]],
  ] as const)(
    "refuses a misplaced list %s with data.snapshot-invalid",
    async (_, of, misplaced) => {
      const { core, fake } = setup()
      seed(fake, 1, 3)
      fake.edit(TASK, key(3), { title: "other" })
      const spec: ViewSpec =
        of.kind === "full"
          ? { ...of, where: { attribute: "title", op: "ne", value: "other" } }
          : of
      watch(core.view(spec))
      watch(core.view(keysView(1, 2, 3)))
      await settle()
      const snapshot = through(core.dehydrate())
      const next = coreOver(fake)
      // Передумова: сам знімок ядро приймає, відмову дає лише перелік.
      expect(snapshot.objects[TASK]!.slots).toHaveLength(3)
      const broken = {
        ...snapshot,
        subsets: snapshot.subsets.map((sub, i) =>
          i === 0 ? { ...sub, misplaced } : sub
        ),
      }
      expect(() => next.core.hydrate(broken)).toThrow(
        expect.objectContaining({ code: "data.snapshot-invalid" })
      )
      next.core.hydrate(snapshot)
      expect(heldSpecs(next.core)).toHaveLength(2)
    }
  )
})

describe("a hydrated view first shown after the reconciliation", () => {
  /**
   * A snapshot of the views and a core hydrated from it, `endHydration` done:
   * the reconciliation read every view of the snapshot, subscribed or not.
   * `since` — the log length before `endHydration`.
   */
  async function hydrated(
    specs: readonly ViewSpec[],
    options: { preload?: boolean; keep?: readonly ViewSpec[] } = {}
  ) {
    const { core, fake } = setup()
    seed(fake, 1, 3)
    // Без ліниві полів: картка над такою організацією читається лише через
    // довіру до рядка, не через `notes`.
    for (const ref of [S, T]) fake.insert(ORG, { ref })
    fake.setLines(TASK, key(1), "lines", lines(5))
    for (const spec of specs) {
      if (options.preload === true) await core.preload(spec)
      else watch(core.view(spec))
    }
    await settle()
    const snapshot = through(core.dehydrate())
    const next = coreOver(fake)
    next.core.hydrate(snapshot)
    for (const spec of options.keep ?? []) watch(next.core.view(spec))
    const since = fake.log.length
    const sinceRequests = fake.requests.length
    next.core.endHydration()
    await settle()
    return {
      ...next,
      fake,
      since,
      sinceRequests,
      reads: () => fake.log.length,
    }
  }

  it("a view preloaded into the snapshot, first subscribed after endHydration, is read once", async () => {
    const t = await hydrated([keysView(1, 2)], { preload: true })
    watch(t.core.view(keysView(1, 2)))
    await settle()
    // Читання — звірки (вигляд знімка), підписка нового не додає.
    expect(t.reads() - t.since).toBe(1)
    expect(t.inspect.violations()).toEqual([])
  })

  it("a conditional mount within the release delay reads once", async () => {
    const t = await hydrated([keysView(1), keysView(2)])
    vi.advanceTimersByTime(RELEASE - 1)
    watch(t.core.view(keysView(2)))
    await settle()
    // По читанню на вигляд знімка, зроблених звіркою; пізня підписка нового не додає.
    expect(t.reads() - t.since).toBe(2)
  })

  it("a hydrated card subscribed late reads once", async () => {
    const t = await hydrated([card(1)])
    watch(t.core.view(card(1)))
    await settle()
    expect(t.reads() - t.since).toBe(1)
  })

  it("a hydrated tabular section subscribed late reads once", async () => {
    const t = await hydrated([section(1)])
    watch(t.core.view(section(1)))
    await settle()
    // Рядок 22: одне читання ТЧ — рядки й частина шапки; частин у журналі
    // дві, а обмін один.
    expect(t.reads() - t.since).toBe(2)
    expect(t.fake.requests.length - t.sinceRequests).toBe(1)
  })

  it("a hydrated view with visible false reads once on setVisible(true)", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 3)
    const spec = keysView(1, 2)
    watch(core.view(spec))
    await settle()
    const next = coreOver(fake)
    next.core.hydrate(through(core.dehydrate()))
    watch(next.core.view(spec))
    next.core.setVisible(spec, false)
    next.core.endHydration()
    await settle()
    // Невидимий вигляд звірка не читає.
    expect(next.versions.calls).toBe(1)
    const before = fake.log.length
    next.core.setVisible(spec, true)
    await settle()
    expect(fake.log.length - before).toBe(1)
    next.core.setVisible(spec, false)
    next.core.setVisible(spec, true)
    await settle()
    expect(fake.log.length - before).toBe(1)
  })

  it("a view the reconciliation already read is not read again on a new subscription", async () => {
    const spec = keysView(1, 2)
    const t = await hydrated([spec], { keep: [spec] })
    const before = t.reads()
    watch(t.core.view(spec))
    await settle()
    expect(t.reads() - before).toBe(0)
  })

  it("a card mounted after endHydration over a row held only by an invisible hydrated list adds no read: the reconciliation read the list", async () => {
    // Організація без лінивих полів: читання картки — лише від недовіри до
    // рядка, який записала гідратація.
    const orgs: ViewSpec = { kind: "keys", object: ORG, keys: [S, T] }
    const orgCard = (ref: string): ViewSpec => ({
      kind: "card",
      object: ORG,
      key: ref,
    })
    const t = await hydrated([orgs], { preload: true })
    // Список знімка звірка прочитала, тож рядки вже довірені: картки над
    // ними нового читання не дають.
    watch(t.core.view(orgCard(S)))
    watch(t.core.view(orgCard(T)))
    await settle()
    expect(t.reads() - t.since).toBe(1)
    expect(t.inspect.violations()).toEqual([])
  })

  it("a view over an include target written only by the hydration reads it", async () => {
    const withOrg: ViewSpec = {
      kind: "full",
      object: TASK,
      include: ["org"],
    }
    // Власні рядки (1–3) перечитує підписка до `endHydration`; ціль `include`
    // (ORG) — ні: її записала лише гідратація.
    const t = await hydrated([withOrg], {
      preload: true,
      keep: [keysView(1, 2, 3)],
    })
    watch(t.core.view(withOrg))
    await settle()
    expect(
      t.fake.log
        .slice(t.since)
        .some((l) => l.query?.object.name === "Organization")
    ).toBe(true)
  })

  it("two subscriptions to one view over hydration-only rows, while its read is in flight, read once", async () => {
    const t = await hydrated([keysView(1, 2)], { preload: true })
    const before = t.reads()
    watch(t.core.view(card(1)))
    watch(t.core.view(card(1)))
    await settle()
    expect(t.reads() - before).toBe(1)
  })

  it("a card over a row already re-read after the hydration is not read", async () => {
    const t = await hydrated([keysView(1, 2)], { preload: true })
    const first = watch(t.core.view(card(1)))
    await settle()
    // Картка прочитала рядок після гідратації: повторне монтування — без читання.
    first.unsubscribe()
    const before = t.reads()
    watch(t.core.view(card(1)))
    await settle()
    expect(t.reads() - before).toBe(0)
  })

  it.each([
    ["card", card(1)],
    ["keys view", keysView(1, 2)],
  ])(
    "a %s over a row the server deleted is not re-read on later subscriptions",
    async (_name, spec) => {
      const t = await hydrated([spec], { preload: true })
      t.fake.remove(TASK, key(1))
      const first = watch(t.core.view(spec))
      await settle()
      const before = t.reads()
      first.unsubscribe()
      for (let n = 0; n < 3; n++) {
        const w = watch(t.core.view(spec))
        await settle()
        if (n === 1) w.unsubscribe()
      }
      expect(t.reads() - before).toBe(0)
    }
  )

  it("a view over a removed slot of the snapshot is not re-read repeatedly", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 3)
    const spec = keysView(1, 2)
    watch(core.view(spec))
    await settle()
    fake.remove(TASK, key(2))
    void core.revalidate(TASK, { visibleOnly: false })
    await settle()
    const next = coreOver(fake)
    next.core.hydrate(through(core.dehydrate()))
    next.core.endHydration()
    await settle()
    const first = watch(next.core.view(spec))
    await settle()
    const before = fake.log.length
    first.unsubscribe()
    for (let n = 0; n < 3; n++) {
      watch(next.core.view(spec))
      await settle()
    }
    expect(fake.log.length - before).toBe(0)
  })

  it("a resubscription while the reconciliation read is in flight adds no read", async () => {
    const baseline = async (resubscribe: boolean) => {
      const { core, fake } = setup()
      seed(fake, 1, 3)
      const specs = [keysView(1), keysView(2)]
      for (const spec of specs) watch(core.view(spec))
      await settle()
      const next = coreOver(fake)
      next.core.hydrate(through(core.dehydrate()))
      const subs = specs.map((spec) => watch(next.core.view(spec)))
      const from = fake.log.length
      next.core.endHydration()
      if (resubscribe) {
        // StrictMode: отписка й нова підписка до відповіді звірки.
        for (const sub of subs) sub.unsubscribe()
        for (const spec of specs) watch(next.core.view(spec))
      }
      await settle()
      return fake.log.length - from
    }
    const once = await baseline(false)
    expect(once).toBeGreaterThan(0)
    expect(await baseline(true)).toBe(once)
  })

  it("a new view and loadBefore/loadAfter of a stale-client object send no request and carry the stale-client code", async () => {
    const { core, fake } = setup()
    seedOrdered(fake, 6)
    watch(core.view(win))
    await settle()
    core.staleClient(TASK)
    const before = fake.log.length
    core.view(win).loadAfter()
    core.view(win).loadBefore()
    const fresh = core.view(keysView(1, 2))
    watch(fresh)
    await settle()
    expect(fake.log.length - before).toBe(0)
    expect(core.view(win).getSnapshot()).toMatchObject({
      status: "ready",
      isStale: true,
    })
    expect(fresh.getSnapshot()).toMatchObject({
      isStale: true,
      error: { code: "command.stale-client" },
    })
  })

  it("a stale-client object is not read", async () => {
    const t = await hydrated([card(1)])
    t.core.staleClient(TASK)
    const before = t.reads()
    const handle = t.core.view(card(1))
    watch(handle)
    await settle()
    expect(t.reads() - before).toBe(0)
    expect(handle.getSnapshot().isStale).toBe(true)
  })
})

describe("dehydrate after a write", () => {
  it("throws data.dehydrate-after-write while the journal of mutations is not empty and writes nothing", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    watch(core.view(keysView(1)))
    await settle()
    const rows = fake.log.length
    const version = fake.row(TASK, key(1))!.version
    const mutation = core.update(
      TASK,
      key(1),
      { title: "x" },
      { expectedVersion: version }
    )
    expect(() => core.dehydrate()).toThrow(
      expect.objectContaining({ code: "data.dehydrate-after-write" })
    )
    expect(fake.log.length).toBe(rows)
    await mutation.settled
    await settle()
  })
})

describe("size", () => {
  it("is within 10 % of the rows of its own pages plus 2 KiB (client quality spec §5.3)", async () => {
    const { core, fake } = setup({ limits: { windowPage: 25 } })
    seedOrdered(fake, 100)
    const handle = core.view(win)
    watch(handle)
    await settle()
    for (let i = 0; i < 3; i++) {
      handle.loadAfter()
      await settle()
    }
    const rows = handle.getSnapshot().rows
    expect(rows).toHaveLength(100)
    const own = rows.map((row) => (!isValued(row) ? {} : row.values))
    const snapshot = core.dehydrate()
    expect(jsonBytes(snapshot)).toBeLessThanOrEqual(1.1 * jsonBytes(own) + 2048)
  })
})

/*
 * Частина `rights` в SSR (`docs/architecture/client-data.md` «SSR-гідратація»): перший пакет сервера її
 * несе, знімок прав рендера їде лише в `CoreSnapshot.rights`, звірка гідратації застосовує загальне
 * правило заміни тим самим одним запитом.
 */
describe("the rights part of SSR", () => {
  const USER = "00000000-0000-4000-8000-0000000000a1"
  const taskR: CatalogEntry = { ...task, rights: catalogRights() }
  const readRow = (
    scope: string,
    over: Partial<RightsRow> = {}
  ): RightsRow => ({
    level: "scope",
    levelId: null,
    scope,
    container: null,
    object: "task",
    action: "read",
    extent: "any",
    dimensionId: null,
    ...over,
  })
  const snapshotOf = (rights: RightsRow[]): RightsSnapshot => ({
    userId: USER,
    scopeSets: [S, T].map((scope) => ({ scopeKind: SCOPE_KIND_ID, scope })),
    rights,
    members: [],
    heldContainers: [],
    dimensionValues: [],
  })
  let versions = 0
  const grant = (fake: FakeSource, snapshot: RightsSnapshot) => {
    fake.rightsSnapshot = snapshot
    fake.rightsVersion = (++versions).toString(16).padStart(64, "0")
  }

  /** Server core over a world with a scoped object: tasks 1, 2 in S, 3 in T. */
  async function serverSnapshot() {
    const h = setup({ rightsSnapshot: true, objects: [taskR, org] })
    grant(h.fake, snapshotOf([readRow(S), readRow(T)]))
    h.fake.epoch = "e".repeat(64)
    const plain = { status: null, subject: null }
    for (const n of [1, 2]) h.fake.insert(TASK, taskValues(n, plain))
    h.fake.insert(TASK, taskValues(3, { org: T, ...plain }))
    void h.core.preload(keysView(1, 2))
    void h.core.preload(keysView(3))
    void h.core.preload(card(1))
    void h.core.preload(card(3))
    await settle()
    return { ...h, snapshot: through(h.core.dehydrate()) }
  }

  /** Bytes of the answer of the request `from` the way the transport carries it. */
  const answerBytes = (fake: FakeSource, from: number) =>
    jsonBytes({ snapshotHash: fake.snapshotHash, objects: fake.kernelHashes }) +
    fake.rightsLog
      .filter((r) => r.request === from)
      .reduce((sum, r) => sum + jsonBytes(r.response), 0) +
    fake.log
      .filter((r) => r.request === from)
      .reduce((sum, r) => sum + jsonBytes(r.response), 0)

  it("the first packet of the server core carries rights without known; the snapshot carries them only under rights (client-data.md «SSR-гідратація»)", async () => {
    const { fake, snapshot } = await serverSnapshot()
    expect(fake.rightsReads).toEqual([undefined])
    // Частина `rights` і читання одного пакета.
    expect(fake.requests).toEqual([5])
    expect(snapshot.subsets.length).toBeGreaterThan(0)
    // Знімок, з яким сервер рендерив, — для `useCan` першого кадру
    // (`docs/architecture/client-data.md` «Кеш прав клієнта» «Обчислювач»).
    expect(snapshot.rights).toEqual({
      rightsVersion: fake.rightsVersion,
      snapshot: fake.rightsSnapshot,
    })
    const data = { ...snapshot, rights: undefined }
    const text = JSON.stringify(data)
    for (const sentinel of [
      USER,
      "scopeSets",
      "rightsVersion",
      fake.rightsVersion,
    ])
      expect(text).not.toContain(sentinel)
  })

  it("rights did not change: one request, version and rights with the known of the snapshot and the re-reads with known, within the SSR row of the client quality spec §5.3", async () => {
    const { fake, snapshot } = await serverSnapshot()
    const rendered = fake.rightsVersion
    const next = coreOver(fake, {}, true)
    next.core.hydrate(snapshot)
    const handles = [keysView(1, 2), keysView(3), card(1), card(3)].map(
      (spec) => next.core.view(spec)
    )
    for (const handle of handles) watch(handle)
    const from = fake.requests.length
    next.core.endHydration()
    await settle()
    expect(fake.requests).toHaveLength(from + 1)
    expect(fake.requests[from]).toBe(6)
    expect(next.versions.calls).toBe(1)
    expect(fake.rightsLog.filter((r) => r.request === from)).toMatchObject([
      { known: rendered },
    ])
    const reads = fake.log.filter((r) => r.request === from)
    expect(reads).toHaveLength(4)
    expect(reads.every((r) => r.known !== undefined)).toBe(true)
    expect(next.core.rights()).toBeDefined()
    expect(handles[0]!.getSnapshot()).toMatchObject({ status: "ready" })
    expect(handles[0]!.getSnapshot().rows).toHaveLength(2)
    expect(handles[1]!.getSnapshot()).toMatchObject({ status: "ready" })
    // 2 КіБ + 128 Б × об'єктів + знімок прав + маркери 8 Б на рядок.
    const rightsAnswer = jsonBytes(
      fake.rightsLog.find((r) => r.request === from)!.response
    )
    expect(answerBytes(fake, from)).toBeLessThanOrEqual(
      2048 + 128 * 2 + rightsAnswer + 8 * 6
    )
  })

  it("rights changed between render and reconcile: the lost pair is purged access-changed in that same request", async () => {
    const { fake, snapshot } = await serverSnapshot()
    const rendered = fake.rightsVersion
    grant(fake, snapshotOf([readRow(T)]))
    fake.setVisibleScopes([T])
    const next = coreOver(fake, {}, true)
    next.core.hydrate(snapshot)
    const lost = next.core.view(card(1))
    const kept = next.core.view(card(3))
    watch(lost)
    watch(kept)
    const from = fake.requests.length
    next.core.endHydration()
    await settle()
    // Втрата пари й причина — у відповіді того самого пакета: version,
    // rights з known знімка рендера й читання; другої частини `rights`
    // немає. Заміна знімка гідратації звужує задачі (`client-data.md` «Сховища, власність рядка й версія», «Втрата доступу»):
    // читання того самого пакета надгробок відкидає, тримачі пари, що
    // лишилась, перечитуються — названа ціна звуження. Позначку звуження знімає
    // читання списковою формою, тож ліниве поле скинуто, і картка дочитує його
    // в останньому пакеті.
    expect(fake.requests.slice(from)).toEqual([6, 3, 2])
    const last = fake.log.filter((r) => r.request === from + 2)
    expect(last.filter(isCard).map((r) => r.query)).toEqual([
      expect.objectContaining({ id: key(3) }),
    ])
    expect(fake.rightsReads).toEqual([undefined, rendered])
    expect(lost.getSnapshot()).toMatchObject({
      status: "purged",
      reason: "access-changed",
      rows: [],
    })
    expect(kept.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(3) }],
    })
  })

  it("an extent narrowed inside an allowed pair: the row goes removed from the re-read", async () => {
    const { fake, snapshot } = await serverSnapshot()
    grant(fake, snapshotOf([readRow(S, { extent: "own" }), readRow(T)]))
    fake.remove(TASK, key(2))
    const next = coreOver(fake, {}, true)
    next.core.hydrate(snapshot)
    const view = next.core.view(keysView(1, 2))
    watch(view)
    const from = fake.requests.length
    next.core.endHydration()
    await settle()
    // Звуження обсягу після рендера — та сама ціна, що й вище.
    expect(fake.requests.slice(from)).toEqual([6, 5, 1])
    const rows = view.getSnapshot().rows
    expect(view.getSnapshot().status).toBe("ready")
    expect(rows[0]).toMatchObject({ key: key(1), state: "synced" })
    expect(rows[1]).toMatchObject({ key: key(2), state: "removed" })
  })

  it("without the rightsSnapshot flag the reconciliation is the main one: no rights part", async () => {
    const { core, fake } = setup({ objects: [taskR, org] })
    seed(fake, 1, 2)
    watch(core.view(keysView(1, 2)))
    await settle()
    const snapshot = through(core.dehydrate())
    const next = coreOver(fake)
    next.core.hydrate(snapshot)
    watch(next.core.view(keysView(1, 2)))
    const from = fake.requests.length
    next.core.endHydration()
    await settle()
    expect(fake.requests.slice(from)).toEqual([2])
    expect(fake.rightsReads).toEqual([])
    expect(next.core.rights()).toBeUndefined()
  })
})
