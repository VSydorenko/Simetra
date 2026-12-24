import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { RightsSnapshot } from "simetra/model"
import { coreInternals } from "../core"
import { pairId } from "../epoch"
import { DISCARD_PAUSE_MS } from "../session"
import { derivedInputChanged } from "../sync/target-state"
import {
  DEFAULT_CORE_LIMITS,
  type CoreLimits,
  type ViewHandle,
  type ViewSpec,
} from "../types"
import {
  ORG,
  S,
  TASK,
  isKeys,
  isPage,
  isValued,
  key,
  org,
  readsOf,
  settle,
  setup,
  taskValues,
  watch,
} from "./core-support"
import { T, grant, readRow, snapshotOf, taskR } from "./rights-support"

/*
 * Кінець і край списку рахує лише застосована цілою відповідь: рядок, якого
 * сховище не прийняло, не доводить ні `atEnd`, ні `truncated`, ні курсора, а
 * звуження прав скасовує сторінку й перезапускає завантаження, як `purge`
 * (`docs/architecture/client-data.md` «Сховища, власність рядка й версія»).
 */

const WINDOW: ViewSpec = { kind: "window", object: TASK }
const FULL: ViewSpec = { kind: "full", object: TASK }

const BOTH = () => snapshotOf([readRow(S), readRow(T)])
const ONLY_S = () => snapshotOf([readRow(S)])
const NONE = () => snapshotOf([])
/** Факти прав задачі змінено, а жодна пара не заборонена: звуження без purge. */
const OWN_S = () => snapshotOf([readRow(S, { extent: "own" }), readRow(T)])

function open(limits: Partial<CoreLimits> = {}, snapshot = BOTH()) {
  const h = setup({
    rightsSnapshot: true,
    objects: [taskR, { ...org, rights: taskR.rights! }],
    limits: { windowPage: 2, ...limits },
  })
  grant(h.fake, snapshot)
  return h
}
type H = ReturnType<typeof open>
type Read = H["fake"]["pending"][number]

const add = (h: H, n: number, scope = S) =>
  h.fake.insert(TASK, taskValues(n, { org: scope }))
const keysShown = (v: ViewHandle) =>
  v
    .getSnapshot()
    .rows.filter(isValued)
    .map((r) => r.key)
const keys = (...of: number[]) => of.map((n) => key(n))

/** Читання сторінки за краєм: умова курсора — єдина в цих виглядів. */
const isMore = (read: Pick<Read, "query">) =>
  read.query !== undefined &&
  isPage(read) &&
  "where" in read.query &&
  read.query.where !== undefined
const pagesOf = (h: H) => h.fake.log.filter(isMore).length
const readsSent = (h: H) => h.fake.log.filter(isPage).length

/**
 * Перезапущені завантаження (M6). Окремо від системних перечитувань за вимогою:
 * їх звуження шле, як і раніше, і лічбою запитів одне від одного не відрізнити.
 */
function restarts(h: H) {
  let count = 0
  h.inspect.watchReads((read) => {
    if (read.site === "M6" && read.target.kind === "view") count += 1
  })
  return () => count
}

const windowState = (h: H) =>
  h.inspect
    .sync()
    .find((x) => x.target.kind === "view" && x.target.spec.kind === "window")!

/** Читання всіх виглядів, що ще летять чи чекають. */
const flightsOf = (h: H) =>
  h.inspect.sync().flatMap((x) => [...x.flights, ...x.queued])

/** Застосовує знімок прав; сервер відповідає вже за новою видимістю. */
async function narrow(h: H, next: RightsSnapshot, visible?: string[]) {
  grant(h.fake, next)
  if (visible !== undefined) h.fake.setVisibleScopes(visible)
  h.core.requestRights()
  await settle()
  expect(h.core.rights()?.rightsVersion).toBe(h.fake.rightsVersion)
}

/** Відповідає на все, що тримається, станом сервера на мить запиту. */
async function late(h: H) {
  h.fake.hold = undefined
  while (h.fake.pending.length > 0) {
    const read = h.fake.take(0)
    read.answer(read.issuedAt)
  }
  await settle()
}

/** Вигляд, що встиг завантажитись, і його знімки. */
async function shown(h: H, spec: ViewSpec) {
  const view = h.core.view(spec)
  const { seen } = watch(view)
  await settle()
  expect(view.getSnapshot().status).toBe("ready")
  return { view, seen }
}

const marksOf = (v: ViewHandle) => {
  const { atEnd, truncated } = v.getSnapshot()
  return { atEnd, truncated }
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("a narrowing of rights cancels a window page in flight", () => {
  it("the old page does not end the list: the allowed row after it is still reached", async () => {
    const h = open()
    for (const n of [1, 2, 6]) add(h, n)
    add(h, 5, T)
    const { view } = await shown(h, WINDOW)
    h.fake.hold = isMore
    view.loadAfter()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    await narrow(h, ONLY_S(), [S])
    await late(h)
    view.loadAfter()
    await settle()
    expect(keysShown(view)).toEqual(keys(1, 2, 6))
    expect(view.getSnapshot().atEnd).toBe(true)
  })

  it("the page waits for nothing: the direction is free, atEnd stays false, the next loadAfter sends one request and brings the allowed row", async () => {
    const h = open()
    for (const n of [1, 2, 6, 7]) add(h, n)
    add(h, 5, T)
    const { view } = await shown(h, WINDOW)
    expect(keysShown(view)).toEqual(keys(1, 2))
    h.fake.hold = isMore
    view.loadAfter()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    expect(windowState(h).flights).toContainEqual({ kind: "page" })
    const cancelled = h.fake.take(0)
    const settled: string[] = []
    h.inspect.watchAttempts((e) => {
      if (e.kind === "page" && e.phase === "settled") settled.push(e.outcome)
    })
    const sent = pagesOf(h)
    await narrow(h, ONLY_S(), [S])
    // Стара сторінка ще летить, а напрямок уже вільний.
    expect(settled).toEqual(["after-purge"])
    expect(windowState(h).flights).not.toContainEqual({ kind: "page" })
    expect(view.getSnapshot().atEnd).toBe(false)
    expect(pagesOf(h)).toBe(sent)
    view.loadAfter()
    await settle()
    expect(pagesOf(h)).toBe(sent + 1)
    // Пізня відповідь скасованої сторінки ні вікна, ні напрямку не чіпає.
    cancelled.answer(cancelled.issuedAt)
    await settle()
    expect(settled).toEqual(["after-purge"])
    expect(keysShown(view)).toEqual(keys(1, 2))
    expect(view.getSnapshot().atEnd).toBe(false)
    expect(windowState(h).flights).toContainEqual({ kind: "page" })
    await late(h)
    expect(keysShown(view)).toEqual(keys(1, 2, 6, 7))
    view.loadAfter()
    await settle()
    expect(keysShown(view)).toEqual(keys(1, 2, 6, 7))
    expect(view.getSnapshot().atEnd).toBe(true)
  })

  // Подія скасування — лише діагностика: хто її слухає, ядра не міняє.
  it("it settles once at the narrowing, and a listener changes no read, requirement or row", async () => {
    const run = async (listen: boolean) => {
      const h = open()
      for (const n of [1, 2, 6, 7]) add(h, n)
      add(h, 5, T)
      const { view, seen } = await shown(h, WINDOW)
      h.fake.hold = isMore
      view.loadAfter()
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      const events: string[] = []
      if (listen)
        h.inspect.watchAttempts((e) => {
          if (e.kind === "page")
            events.push(e.phase === "settled" ? e.outcome : e.phase)
        })
      const states: unknown[] = []
      const note = () => {
        const { requirements, flights, queued } = windowState(h)
        states.push({ requirements, flights, queued, rows: keysShown(view) })
      }
      await narrow(h, ONLY_S(), [S])
      note()
      const atNarrowing = [...events]
      await late(h)
      note()
      return {
        events,
        atNarrowing,
        core: {
          states,
          shown: seen.map(({ rows, status }) => ({ rows, status })),
          reads: h.fake.log.map(({ query, request }) => ({ query, request })),
        },
      }
    }
    const heard = await run(true)
    const silent = await run(false)
    expect(heard.atNarrowing).toEqual(["after-purge"])
    expect(heard.events).toEqual(["after-purge"])
    expect(heard.core).toEqual(silent.core)
  })

  it("its row held by another view: the page gives the list no place in any snapshot", async () => {
    const h = open()
    for (const n of [1, 2, 6]) add(h, n)
    watch(h.core.view({ kind: "keys", object: TASK, keys: [key(6)] }))
    const { view, seen } = await shown(h, WINDOW)
    h.fake.hold = () => true
    view.loadAfter()
    await settle()
    expect(h.fake.pending.filter(isMore)).toHaveLength(1)
    h.fake.hold = (read) => read.query !== undefined
    await narrow(h, OWN_S(), [T])
    await late(h)
    for (const snap of [...seen, view.getSnapshot()])
      expect(snap.rows.map((r) => r.key)).not.toContain(key(6))
  })
})

describe("a page in the pause of a discarded answer", () => {
  // Відповіді в польоті немає, а повтор стартує вже за новими правами.
  it("a narrowing does not cancel it: the repeat joins without a new loadAfter", async () => {
    const [EA, EB] = ["a", "b"].map((x) => x.repeat(8) + key(1).slice(8))
    const h = open()
    for (const n of [1, 2, 3, 4]) add(h, n)
    h.fake.epoch = EA
    const { view } = await shown(h, WINDOW)
    vi.spyOn(Math, "random").mockReturnValue(0.99)
    h.fake.epoch = EB
    view.refresh()
    await settle()
    h.fake.epoch = EA
    h.fake.hold = isMore
    view.loadAfter()
    await settle()
    h.fake.take(isMore).answer()
    await settle()
    expect(h.inspect.versionEpochs().discards).toBe(1)
    expect(h.fake.pending).toHaveLength(0)
    h.fake.epoch = EB
    await narrow(h, OWN_S())
    expect(windowState(h).flights).toContainEqual({ kind: "page" })
    vi.advanceTimersByTime(DISCARD_PAUSE_MS)
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    await late(h)
    expect(keysShown(view)).toEqual(keys(1, 2, 3, 4))
  })
})

describe("a narrowing of rights restarts a load of a shown view", () => {
  const FORMS = [
    ["full", { fullLimit: 2 }, FULL],
    ["window", {}, WINDOW],
  ] as [string, Partial<CoreLimits>, ViewSpec][]

  // Контроль: заборонену пару прибирає `purge`, і завантаження перезапускав
  // ще він.
  it.each(FORMS)(
    "%s: every right revoked while refresh() flies: no mark of the old answer",
    async (_, limits, spec) => {
      const h = open(limits)
      add(h, 1)
      const { view } = await shown(h, spec)
      const before = marksOf(view)
      for (const n of [2, 3, 4]) add(h, n)
      h.fake.hold = isPage
      view.refresh()
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      await narrow(h, NONE(), [])
      await late(h)
      expect(marksOf(view)).toEqual(before)
    }
  )

  it.each(FORMS)(
    "%s: any -> own while refresh() flies: exactly one new load, no mark of the old answer in any snapshot",
    async (_, limits, spec) => {
      const h = open(limits)
      add(h, 1)
      const { view, seen } = await shown(h, spec)
      const before = marksOf(view)
      for (const n of [2, 3, 4]) add(h, n)
      h.fake.hold = isPage
      view.refresh()
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      const loads = restarts(h)
      const from = seen.length
      await narrow(h, OWN_S(), [T])
      await late(h)
      for (const snap of [...seen.slice(from), view.getSnapshot()]) {
        expect({ atEnd: snap.atEnd, truncated: snap.truncated }).toEqual(before)
        for (const n of [2, 3, 4])
          expect(snap.rows.map((r) => r.key)).not.toContain(key(n))
      }
      expect(loads()).toBe(1)
      expect(view.getSnapshot().status).toBe("ready")
      expect(flightsOf(h)).toEqual([])
    }
  )

  // Дозволених рядків рівно межа, понад неї — лише рядок забороненої пари.
  // Без звуження та сама відповідь список обрізає: контроль, що межу перейдено.
  it.each([
    ["the pair revoked", true, { atEnd: true, truncated: false }],
    ["no narrowing", false, { atEnd: false, truncated: true }],
  ])(
    "full at exactly fullLimit allowed rows, %s while refresh() flies",
    async (_, revoked, marks) => {
      const h = open({ fullLimit: 2 })
      for (const n of [1, 2]) add(h, n)
      const { view, seen } = await shown(h, FULL)
      add(h, 3, T)
      h.fake.hold = isPage
      view.refresh()
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      const from = seen.length
      if (revoked) await narrow(h, ONLY_S(), [S])
      await late(h)
      expect(marksOf(view)).toEqual(marks)
      expect(keysShown(view)).toEqual(keys(1, 2))
      if (revoked)
        for (const snap of seen.slice(from))
          expect({ atEnd: snap.atEnd, truncated: snap.truncated }).toEqual(
            marks
          )
    }
  )

  // Звуження приходить частіше, ніж відповідь: нове завантаження чекає, доки
  // осяде старе, тож усі звуження за цей час коштують одного.
  it.each([2, 3, 5])(
    "%i narrowings while one refresh() is not answered: one new load in all, then ready and silence",
    async (count) => {
      // Утримані перечитування займають місця паралельних читань: межа тут не
      // мусить стримати ні знімок прав, ні нове завантаження.
      const h = open({ fullLimit: 10, readParallel: 20 })
      for (const n of [1, 2]) add(h, n)
      const { view } = await shown(h, FULL)
      h.fake.hold = isPage
      view.refresh()
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      const loads = restarts(h)
      for (let i = 1; i <= count; i++)
        await narrow(h, i % 2 === 1 ? OWN_S() : BOTH())
      expect(loads()).toBe(0)
      await late(h)
      expect(loads()).toBe(1)
      expect(view.getSnapshot().status).toBe("ready")
      expect(keysShown(view)).toEqual(keys(1, 2))
      expect(flightsOf(h)).toEqual([])
      const sent = readsSent(h)
      await vi.advanceTimersByTimeAsync(DEFAULT_CORE_LIMITS.releaseDelayMs)
      await settle()
      expect(readsSent(h)).toBe(sent)
    }
  )

  // Кожне звуження застає в польоті завантаження, яке почало попереднє.
  it.each([2, 3, 5])(
    "%i narrowings, each while the load of the previous one flies: one new load each, then ready and silence",
    async (count) => {
      const h = open({ fullLimit: 10, readParallel: 20 })
      for (const n of [1, 2]) add(h, n)
      const { view } = await shown(h, FULL)
      const loads = restarts(h)
      h.fake.hold = isPage
      view.refresh()
      await settle()
      for (let i = 1; i <= count; i++) {
        // Останнім у черзі стоїть завантаження: перечитування пішли раніше.
        const older = h.fake.take(h.fake.pending.length - 1)
        await narrow(h, i % 2 === 1 ? OWN_S() : BOTH())
        expect(loads()).toBe(i - 1)
        older.answer(older.issuedAt)
        await settle()
        expect(loads()).toBe(i)
        expect(view.getSnapshot().status).toBe("refreshing")
      }
      await late(h)
      expect(loads()).toBe(count)
      expect(view.getSnapshot().status).toBe("ready")
      expect(keysShown(view)).toEqual(keys(1, 2))
      expect(flightsOf(h)).toEqual([])
      const sent = readsSent(h)
      await vi.advanceTimersByTimeAsync(DEFAULT_CORE_LIMITS.releaseDelayMs)
      await settle()
      expect(readsSent(h)).toBe(sent)
    }
  )

  it("revalidate() over refresh() waits through two narrowings and resolves once, after the last load", async () => {
    const h = open({ fullLimit: 10, readParallel: 20 })
    add(h, 1)
    const { view } = await shown(h, FULL)
    h.fake.hold = isPage
    view.refresh()
    await settle()
    const loads = restarts(h)
    let resolved = 0
    void h.core
      .revalidate(TASK, { visibleOnly: false })
      .then(() => (resolved += 1))
    await settle()
    await narrow(h, OWN_S())
    await narrow(h, BOTH())
    // Старі відповіді приходять першими: очікування вони не завершують.
    while (loads() === 0) {
      const older = h.fake.take(0)
      older.answer(older.issuedAt)
      await settle()
      expect(resolved).toBe(0)
    }
    await late(h)
    expect(loads()).toBe(1)
    expect(resolved).toBe(1)
    expect(view.getSnapshot().status).toBe("ready")
  })

  describe("only the views of the narrowed object", () => {
    const withOrg = (extent: "any" | "own") =>
      snapshotOf([
        readRow(S),
        readRow(T),
        readRow(S, { object: "organization", extent }),
        readRow(T, { object: "organization" }),
      ])

    it.each([
      ["without include: the load is not restarted", FULL, 0],
      [
        "with include on it: the load is restarted once",
        { ...FULL, include: ["org"] } as ViewSpec,
        1,
      ],
    ])("another object narrowed, a view %s", async (_, spec, more) => {
      const h = open({ fullLimit: 10 }, withOrg("any"))
      h.fake.insert(ORG, { ref: S, name: "A" })
      add(h, 1)
      const { view } = await shown(h, spec)
      h.fake.hold = (read) => read.object === TASK
      view.refresh()
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      const loads = restarts(h)
      const sent = readsOf(h.fake, TASK).length
      await narrow(h, withOrg("own"))
      await late(h)
      expect(loads()).toBe(more)
      // Без `include` вигляд не коштує взагалі жодного запиту.
      if (more === 0) expect(readsOf(h.fake, TASK)).toHaveLength(sent)
      expect(view.getSnapshot().status).toBe("ready")
      expect(keysShown(view)).toEqual(keys(1))
    })
  })
})

describe("a window page with a row rejected by a newer absence does not enter the window", () => {
  /**
   * Сторінка в польоті, рядок `n` якої сховище відкине: інший вигляд дістав
   * новіше «рядка немає», а на сервері рядок знову видно.
   */
  async function rejectedPage(
    h: H,
    view: ViewHandle,
    n: number,
    more: "loadAfter" | "loadBefore" = "loadAfter"
  ) {
    h.fake.hold = () => true
    view[more]()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    const page = h.fake.take(0)
    watch(h.core.view({ kind: "keys", object: TASK, keys: [key(n)] }))
    await settle()
    h.fake.setVisibleScopes([])
    while (h.fake.pending.length > 0) h.fake.take(0).answer()
    await settle()
    h.fake.setVisibleScopes(undefined)
    return page
  }

  it("the last page, its repeat held and then failed: no atEnd, no request until loadAfter, then one with the row in its place", async () => {
    const h = open()
    for (const n of [1, 2, 3]) add(h, n)
    const { view, seen } = await shown(h, WINDOW)
    expect(view.getSnapshot().atEnd).toBe(false)
    const page = await rejectedPage(h, view, 3)
    const sent = pagesOf(h)
    h.fake.hold = isMore
    page.answer(page.issuedAt)
    await settle()
    // Одна відкинута відповідь — один повтор, з того самого місця.
    expect(pagesOf(h)).toBe(sent + 1)
    expect(view.getSnapshot().atEnd).toBe(false)
    const repeat = h.fake.take(isMore)
    expect(repeat.query).toEqual(page.query)
    repeat.fail("command.unavailable")
    await settle()
    // Довше за будь-яку паузу збою: сам напрямок більше нічого не читає.
    await vi.advanceTimersByTimeAsync(120_000)
    await settle()
    expect(view.getSnapshot().atEnd).toBe(false)
    expect(windowState(h).flights).not.toContainEqual({ kind: "page" })
    expect(pagesOf(h)).toBe(sent + 1)
    for (const snap of seen) expect(snap.atEnd).toBe(false)
    h.fake.hold = undefined
    view.loadAfter()
    await settle()
    expect(pagesOf(h)).toBe(sent + 2)
    expect(keysShown(view)).toEqual(keys(1, 2, 3))
    expect(view.getSnapshot().atEnd).toBe(true)
  })

  it("a page in the middle, its repeat failed: the next loadAfter reads the same place, no row is skipped", async () => {
    const h = open()
    for (const n of [1, 2, 3, 4, 5]) add(h, n)
    const { view } = await shown(h, WINDOW)
    const page = await rejectedPage(h, view, 4)
    h.fake.hold = isMore
    page.answer(page.issuedAt)
    await settle()
    // Сторінка входить цілою: прийнятий рядок 3 чекає повтору.
    expect(view.getSnapshot().rows.map((r) => r.key)).toEqual(keys(1, 2))
    // Прийнятий рядок без власника сховище не тримає.
    const rows = coreInternals(h.core).objects.get(TASK)!.rows
    expect(rows.get(key(3))).toBeUndefined()
    expect(rows.get(key(2))).toBeDefined()
    h.fake.take(isMore).fail("command.unavailable")
    await settle()
    h.fake.hold = undefined
    view.loadAfter()
    await settle()
    expect(view.getSnapshot().rows.map((r) => r.key)).toEqual(keys(1, 2, 3, 4))
    view.loadAfter()
    await settle()
    expect(view.getSnapshot().rows.map((r) => r.key)).toEqual(
      keys(1, 2, 3, 4, 5)
    )
    expect(view.getSnapshot().atEnd).toBe(true)
  })

  // Відкинуто рядок біля вікна: увійди решта сторінки сама, повтор поставив би
  // його з іншого боку від неї.
  it.each(["loadAfter", "loadBefore"] as const)(
    "%s: after the repeat every row stands once, in server order",
    async (more) => {
      const h = open()
      for (const n of [1, 2, 3, 4, 5, 6]) add(h, n)
      const { view } = await shown(h, WINDOW)
      view.loadAfter()
      await settle()
      if (more === "loadBefore") {
        // Вікно посеред порядку: перша сторінка пішла з purge.
        h.core.commit(
          (w) => w.purge(TASK, { keys: keys(1, 2) }),
          h.core.token()
        )
        const s = [...coreInternals(h.core).registry.subsets()].find(
          (sub) => sub.form.spec.kind === "window"
        )!
        s.window = { ...s.window!, atStart: false }
        s.targetState = derivedInputChanged(s.targetState, "affected")
        expect(keysShown(view)).toEqual(keys(3, 4))
      }
      const page = await rejectedPage(
        h,
        view,
        more === "loadBefore" ? 2 : 5,
        more
      )
      h.fake.hold = undefined
      page.answer(page.issuedAt)
      await settle()
      expect(view.getSnapshot().rows.map((r) => r.key)).toEqual(
        more === "loadBefore" ? keys(1, 2, 3, 4) : keys(1, 2, 3, 4, 5, 6)
      )
    }
  )

  it("a rejected row of the page: the targets of its other rows are not left with the view", async () => {
    const h = open(
      {},
      snapshotOf(
        [S, T].flatMap((scope) => [
          readRow(scope),
          readRow(scope, { object: "organization" }),
        ])
      )
    )
    h.fake.insert(ORG, { ref: S })
    h.fake.insert(ORG, { ref: T })
    for (const n of [1, 2, 3]) add(h, n)
    add(h, 4, T)
    const { view } = await shown(h, { ...WINDOW, include: ["org"] })
    const page = await rejectedPage(h, view, 3)
    h.fake.hold = isMore
    page.answer(page.issuedAt)
    await settle()
    expect(keysShown(view)).toEqual(keys(1, 2))
    const orgs = coreInternals(h.core).objects.get(ORG)!.rows
    expect(orgs.get(S)).toBeDefined()
    expect(orgs.get(T)).toBeUndefined()
    await late(h)
    expect(orgs.get(T)).toBeDefined()
    expect(keysShown(view)).toEqual(keys(1, 2, 3, 4))
  })

  // Ціль `include` відкидає сторінку так само: якби рядки ввійшли без неї,
  // повтор дописав би за край рядок, що тим часом з'явився всередині сторінки.
  it("an include target of the page rejected by a newer absence: the page waits for the repeat, a row added meanwhile stands in server order", async () => {
    const h = open()
    for (const [ref, name] of [
      [S, "A"],
      [T, "B"],
    ])
      h.fake.insert(ORG, { ref, name })
    for (const n of [1, 2]) add(h, n)
    for (const n of [4, 6]) add(h, n, T)
    const { view } = await shown(h, { ...WINDOW, include: ["org"] })
    h.fake.hold = () => true
    view.loadAfter()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    const page = h.fake.take(0)
    watch(h.core.view({ kind: "keys", object: ORG, keys: [T] }))
    await settle()
    h.fake.setVisibleScopes([])
    while (h.fake.pending.length > 0) h.fake.take(0).answer()
    await settle()
    h.fake.setVisibleScopes(undefined)
    const sent = pagesOf(h)
    h.fake.hold = isMore
    page.answer(page.issuedAt)
    await settle()
    expect(pagesOf(h)).toBe(sent + 1)
    expect(keysShown(view)).toEqual(keys(1, 2))
    add(h, 3)
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(keysShown(view)).toEqual(keys(1, 2, 3, 4))
    view.loadAfter()
    await settle()
    expect(keysShown(view)).toEqual(keys(1, 2, 3, 4, 6))
  })
})

describe("a narrowing applied by a late answer judges a page by its start", () => {
  /** Читання `keys` старше за перший знімок прав і ще без відповіді. */
  async function olderRead(h: H) {
    h.fake.rightsError = { code: "command.unavailable" }
    // Відмова `rights` осідає окремим запитом: у запиті, що тримається, частина
    // `rights` летіла б разом із ним.
    watch(h.core.view({ kind: "keys", object: ORG, keys: [S] }))
    await settle()
    h.fake.hold = isKeys
    watch(h.core.view({ kind: "keys", object: TASK, keys: [key(9)] }))
    await settle()
    expect(h.core.rights()).toBeUndefined()
    expect(h.fake.pending).toHaveLength(1)
    h.fake.rightsError = undefined
    return h.fake.take(0)
  }

  it.each([
    ["the window loaded before the first snapshot", true],
    ["the window loaded with the first snapshot: the epochs are equal", false],
  ])("%s: a page started under the new rights joins", async (_, before) => {
    const h = open()
    for (const n of [1, 2, 3, 4]) add(h, n)
    const older = await olderRead(h)
    const view = h.core.view(WINDOW)
    if (before) {
      watch(view)
      await settle()
      expect(keysShown(view)).toEqual(keys(1, 2))
      h.core.requestRights()
      // Прихований прохід першого знімка перечитує вікно.
      h.fake.hold = undefined
    } else {
      h.core.requestRights()
      watch(view)
    }
    await settle()
    expect(h.core.rights()).toBeDefined()
    expect(keysShown(view)).toEqual(keys(1, 2))
    h.fake.hold = isMore
    view.loadAfter()
    await settle()
    const page = h.fake.take(isMore)
    const sent = pagesOf(h)
    older.answer(older.issuedAt)
    await settle()
    expect(windowState(h).flights).toContainEqual({ kind: "page" })
    page.answer(page.issuedAt)
    await late(h)
    expect(view.getSnapshot().rows.map((r) => r.key)).toEqual(keys(1, 2, 3, 4))
    expect(pagesOf(h)).toBe(sent)
  })
})

describe("a rejection no newer read can lift does not hold the page", () => {
  /**
   * Знімок забороняє пару T одного з об'єктів, а репліка, що відстає в правах,
   * рядок пари й далі віддає: відмова `denied` від повтору не минає.
   */
  const forbidding = (object: "task" | "organization") =>
    open(
      {},
      snapshotOf(
        [
          ...[S, T].map((scope) => readRow(scope)),
          ...[S, T].map((scope) => readRow(scope, { object: "organization" })),
        ].filter((r) => r.object !== object || r.scope !== T)
      )
    )
  const denied = (h: H, object: string) =>
    coreInternals(h.core).epochs.denied(pairId(object, T))

  /** Спроби читання сторінок за дією людини й повтори (P1–P3). */
  function pageAttempts(h: H) {
    const attempts = new Set<number | undefined>()
    h.inspect.watchReads((read) => {
      if (read.target.kind === "page") attempts.add(read.attempt)
    })
    return () => attempts.size
  }

  it.each([
    ["one row of the page", [3], keys(1, 2, 4, 5)],
    ["every row of the page", [3, 4], keys(1, 2, 5)],
  ] as [string, number[], string[]][])(
    "%s: the page joins without it, loadAfter goes on, one read per page",
    async (_, forbidden, expected) => {
      const h = forbidding("task")
      for (const n of [1, 2, 3, 4, 5]) add(h, n, forbidden.includes(n) ? T : S)
      const { view, seen } = await shown(h, WINDOW)
      expect([denied(h, TASK), denied(h, ORG)]).toEqual([true, false])
      const attempts = pageAttempts(h)
      view.loadAfter()
      await settle()
      expect(attempts()).toBe(1)
      expect(view.getSnapshot().atEnd).toBe(false)
      expect(windowState(h).flights).toEqual([])
      view.loadAfter()
      await settle()
      expect(attempts()).toBe(2)
      expect(view.getSnapshot().atEnd).toBe(true)
      expect(keysShown(view)).toEqual(expected)
      await vi.advanceTimersByTimeAsync(120_000)
      await settle()
      expect(attempts()).toBe(2)
      for (const snap of [...seen, view.getSnapshot()])
        for (const n of forbidden)
          expect(snap.rows.map((r) => r.key)).not.toContain(key(n))
    }
  )

  it("a target of include: the page joins without its value, loadAfter goes on, one read per page", async () => {
    const h = forbidding("organization")
    h.fake.insert(ORG, { ref: S })
    h.fake.insert(ORG, { ref: T })
    for (const n of [1, 2, 4, 5]) add(h, n)
    add(h, 3, T)
    const { view, seen } = await shown(h, { ...WINDOW, include: ["org"] })
    expect([denied(h, TASK), denied(h, ORG)]).toEqual([false, true])
    const attempts = pageAttempts(h)
    view.loadAfter()
    await settle()
    expect(attempts()).toBe(1)
    expect(keysShown(view)).toEqual(keys(1, 2, 3, 4))
    expect(view.getSnapshot().atEnd).toBe(false)
    view.loadAfter()
    await settle()
    expect(attempts()).toBe(2)
    expect(keysShown(view)).toEqual(keys(1, 2, 3, 4, 5))
    expect(view.getSnapshot().atEnd).toBe(true)
    await vi.advanceTimersByTimeAsync(120_000)
    await settle()
    expect(attempts()).toBe(2)
    const orgOf = (snap: ReturnType<ViewHandle["getSnapshot"]>, n: number) => {
      const row = snap.rows.find((r) => r.key === key(n))
      return isValued(row) ? row.refs?.org : undefined
    }
    expect(orgOf(view.getSnapshot(), 4)).toMatchObject({ state: "synced" })
    for (const snap of [...seen, view.getSnapshot()])
      expect(orgOf(snap, 3) ?? {}).not.toHaveProperty("values")
  })
})
