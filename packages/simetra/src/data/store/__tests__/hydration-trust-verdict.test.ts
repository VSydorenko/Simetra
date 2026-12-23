import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { pairId } from "../epoch"
import type { ReadEvent } from "../source"
import type { ObjectName, ViewSpec } from "../types"
import {
  ORG,
  S,
  TASK,
  isValued,
  key,
  settle,
  setup,
  taskValues,
  watch,
  writeInto,
  type CoreHarness,
} from "./core-support"
import { coreInternals } from "../core"
import {
  PROJECT,
  T,
  TARGET_OBJECTS,
  grant,
  readRow,
  snapshotOf,
} from "./rights-support"

/*
 * Довіра після гідратації (`docs/architecture/client-data.md` «SSR-гідратація»)
 * і рядок, який вердикт сховав, не записавши (спека вердикту, А.2, рядок
 * «переїзд»): епоха прийнятих значень лишається старшою за гідратацію, і
 * вимога `hydration-trust` не мусить ні стояти, ні перечитувати вигляд.
 * Запити лічить фейковий сервер.
 */

const INTERVAL = 60_000
const P = key(50)
const EPOCH = "e".repeat(64)

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0.5)
})
const opened: CoreHarness[] = []
afterEach(() => {
  for (const { core } of opened.splice(0)) core.close("disposed")
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const keysView = (...ns: number[]): ViewSpec => ({
  kind: "keys",
  object: TASK,
  keys: ns.map(key),
})
const card: ViewSpec = { kind: "card", object: TASK, key: key(1) }
const withProject: ViewSpec = {
  kind: "full",
  object: TASK,
  include: ["project"],
}

const grants = (...of: string[]) =>
  snapshotOf(
    of.flatMap((scope) =>
      ["task", "project", "organization"].map((object) =>
        readRow(scope, { object })
      )
    ),
    of
  )

function world(rights: ReturnType<typeof snapshotOf>, version?: string) {
  const h = setup({
    objects: TARGET_OBJECTS,
    rightsSnapshot: true,
    epoch: EPOCH,
    now: () => Date.now(),
    limits: { revalidateIntervalMs: INTERVAL, tombstonesMax: 8 },
  })
  opened.push(h)
  grant(h.fake, rights)
  // Та сама версія прав: інша дала б прохід звуження, який сам ховає рядки.
  if (version !== undefined) h.fake.rightsVersion = version
  h.fake.insert(ORG, { ref: S })
  h.fake.insert(PROJECT, { ref: P, org: S, title: "p" })
  for (const n of [1, 2]) h.fake.insert(TASK, taskValues(n, { project: P }))
  return h
}

type Mark = "denied" | "buried" | "horizon" | "none"
interface Case {
  readonly spec: ViewSpec
  /** The row that the server moved to the pair T; default the task 1. */
  readonly target?: "own" | "include"
  /** The mark of the pair T; `none` — the row stays, only its title changes. */
  readonly mark: Mark
  /** The server answers in another version epoch: its versions prove a move. */
  readonly switched?: true
  /** The tail of the move is not answered: it waits. */
  readonly held?: true
}

/** The view after its first read since the hydration and every tail of it. */
async function shownOnce(input: Case) {
  const { spec, target = "own", mark, switched, held } = input
  const [object, k]: [ObjectName, string] =
    target === "own" ? [TASK, key(1)] : [PROJECT, P]
  const rights = mark === "denied" ? grants(S) : grants(S, T)
  const from = world(rights)
  watch(from.core.view(spec))
  await settle()
  const h = world(rights, from.fake.rightsVersion)
  h.core.hydrate(from.core.dehydrate())
  watch(h.core.view(spec))
  const { objects, epochs } = coreInternals(h.core)
  const entry = () => objects.get(object)!.rows.get(k)!
  const trust = () =>
    h.inspect
      .sync()
      .flatMap((s) => s.requirements)
      .filter((r) => r.kind === "hydration-trust").length

  // Стан досягнуто: рядок живий, видимий і записаний лише гідратацією.
  const before = { ...entry() }
  expect(before.scope).toBe(S)
  expect(before.stale.hidden).toBeUndefined()
  expect(isValued(h.core.view(spec).getSnapshot().rows[0])).toBe(true)
  expect(trust()).toBe(1)

  h.fake.edit(object, k, {
    title: "moved",
    ...(mark === "none" ? {} : { org: T }),
  })
  if (switched) h.fake.epoch = "f".repeat(64)
  const events: ReadEvent[] = []
  h.inspect.watchReads((e) => events.push(e))
  const requests = () => h.fake.requests.length
  h.fake.hold = () => true
  h.core.endHydration()
  await settle()
  expect(h.fake.pending.length).toBeGreaterThan(0)
  const pair = pairId(object, T)
  expect(epochs.denied(pair)).toBe(mark === "denied")
  if (mark === "buried" || mark === "horizon")
    // Сама позначка пари: `purge` письменника ще й перезапускає читання вигляду.
    h.core.commit(() => epochs.buryPair(object, T), h.core.token())
  if (mark === "horizon") {
    const since = epochs.now() - 1
    for (let n = 0; n < 8; n++) epochs.bury(`Catalog.Other\u0000${n}`)
    expect(epochs.tombstoneAt(pair)).toBeUndefined()
    expect(epochs.evictedSince(pair, since)).toBe(true)
  }
  // Відповіді самого читання; частину цілі `include` воно просить після рядків.
  const isTail = () => events.some((e) => e.site === "K3")
  for (let n = 0; h.fake.pending.length > 0 && !isTail(); n++) {
    if (n > 10) throw new Error("the reads do not end")
    // По одній: `deliverAll` віддав би й хвіст, якого стан ще не чекає.
    h.fake.take(0).answer()
    await settle()
  }
  const e = entry()
  if (mark === "none") {
    expect(e.stale.hidden).toBeUndefined()
    expect(e.version).toBeGreaterThan(before.version)
    expect(e.writtenEpoch).toBeGreaterThan(before.writtenEpoch)
  } else {
    expect(e.stale.hidden).toBeDefined()
    expect(e.scope).toBe(S)
    expect(e.row?.values).toEqual(before.row?.values)
    expect(e.writtenEpoch).toBe(before.writtenEpoch)
  }
  if (!held) {
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
  }
  const tails = events.filter((e) => e.site === "K3").length
  /** The requests of `run`, with the sites that asked for them. */
  const count = async (run: () => unknown) => {
    const [from, seen] = [requests(), events.length]
    await run()
    await settle()
    const sites = events.slice(seen).map((x) => x.site)
    return { requests: requests() - from, sites }
  }
  const intervals = async () => {
    const out: number[] = []
    for (let n = 0; n < 2; n++)
      out.push(
        (await count(() => vi.advanceTimersByTimeAsync(INTERVAL))).requests
      )
    return out
  }
  const { core, fake } = h
  return { core, fake, object, spec, entry, trust, tails, count, intervals }
}

const CASES: [string, Pick<Case, "spec" | "target">][] = [
  ["a row of a view with another row", { spec: keysView(1, 2) }],
  ["the only row of the view", { spec: keysView(1) }],
  ["a card of the row", { spec: card }],
  ["an include target", { spec: withProject, target: "include" }],
]
const MARKS = ["denied", "buried"] as const

describe.each(CASES)("%s, moved after the hydration", (_name, at) => {
  it.each(MARKS)("%s: two intervals ask as without the move", async (mark) => {
    const still = await shownOnce({ ...at, mark: "none" })
    const t = await shownOnce({ ...at, mark })
    // Один хвіст на сховання: повторна заборона нового не ставить.
    expect([still.tails, t.tails]).toEqual([0, 1])
    const plain = await still.intervals()
    expect(plain).toEqual([1, 1])
    expect(await t.intervals()).toEqual(plain)
  })

  it.each(MARKS)("%s: no hydration-trust requirement is left", async (mark) => {
    const t = await shownOnce({ ...at, mark })
    expect(t.trust()).toBe(0)
    await t.intervals()
    expect(t.trust()).toBe(0)
  })

  it.each(MARKS)(
    "%s: hide and show, and a new subscription, ask nothing",
    async (mark) => {
      const t = await shownOnce({ ...at, mark })
      const show = () => {
        t.core.setVisible(t.spec, false)
        t.core.setVisible(t.spec, true)
      }
      const nothing = { requests: 0, sites: [] }
      for (let n = 0; n < 3; n++) expect(await t.count(show)).toEqual(nothing)
      const subscribe = () => watch(t.core.view(t.spec))
      expect(await t.count(subscribe)).toEqual(nothing)
    }
  )
})

it("a card mounted over a row hidden in a denied pair asks nothing", async () => {
  const t = await shownOnce({ spec: keysView(1, 2), mark: "denied" })
  const mount = () => watch(t.core.view(card))
  expect(await t.count(mount)).toEqual({ requests: 0, sites: [] })
  expect(t.trust()).toBe(0)
})

it("a purge of the pair restarts the read in flight: its answer hides nothing", async () => {
  const from = world(grants(S, T))
  const spec = keysView(1, 2)
  watch(from.core.view(spec))
  await settle()
  const h = world(grants(S, T), from.fake.rightsVersion)
  h.core.hydrate(from.core.dehydrate())
  watch(h.core.view(spec))
  h.fake.edit(TASK, key(1), { org: T })
  h.fake.hold = () => true
  const sites: string[] = []
  h.inspect.watchReads((e) => sites.push(e.site))
  h.core.endHydration()
  await settle()
  h.core.commit((w) => w.purge(TASK, { scope: T }), h.core.token())
  h.fake.take(0).answer()
  await settle()
  const entry = () => coreInternals(h.core).objects.get(TASK)!.rows.get(key(1))
  expect(entry()).toMatchObject({ scope: S, stale: {} })
  expect(sites.filter((site) => site === "R16")).toHaveLength(1)
  h.fake.deliverAll()
  await settle()
  expect(entry()).toMatchObject({ scope: T, stale: {} })
  expect(sites).not.toContain("K3")
  expect(h.inspect.sync().flatMap((s) => s.requirements)).toEqual([])
})

/** What the first row of the view shows on every notification from now on. */
function titles(t: Awaited<ReturnType<typeof shownOnce>>) {
  const { seen } = watch(t.core.view(t.spec))
  const title = ({ rows: [row] }: (typeof seen)[number]) =>
    isValued(row) ? row.values.title : row?.state
  return () => [...new Set(seen.map(title))]
}

describe("other marks and epochs of the move", () => {
  it.each<[string, Omit<Case, "spec">]>([
    ["a horizon on the pair", { mark: "horizon" }],
    [
      "a denied pair, the versions are not ordered",
      { mark: "denied", switched: true },
    ],
  ])("%s: no requirement, the intervals ask as without it", async (_, more) => {
    const spec = keysView(1, 2)
    const still = await shownOnce({ spec, ...more, mark: "none" })
    const t = await shownOnce({ spec, ...more })
    expect([t.tails, t.trust()]).toEqual([1, 0])
    expect(await t.intervals()).toEqual(await still.intervals())
    expect(t.trust()).toBe(0)
  })
})

// Умова довіри дивиться лише на сховання: щойно його знято, рядок довірений за
// епохою прийнятого читання, а воно новіше за гідратацію.
it("the right to the pair comes back: the new value, no requirement, never the hydrated one", async () => {
  const t = await shownOnce({ spec: keysView(1, 2), mark: "denied" })
  const shown = titles(t)
  expect(t.entry().stale.hidden).toBeDefined()
  grant(t.fake, grants(S, T))
  t.core.requestRights()
  await settle()
  expect(t.entry()).toMatchObject({ scope: T, stale: {} })
  expect(t.trust()).toBe(0)
  expect(shown()).toEqual(["hidden", "moved"])
})

// Права ховають рядок уже після гідратації: довіра його не судить, тож читача
// мусить дати саме сховання (хвіст і перечитування тримачів, R10).
it("a `hide` after the hydration: its own reads bring the row, no requirement is left", async () => {
  const spec = keysView(1, 2)
  const h = world(grants(S))
  const from = world(grants(S))
  watch(from.core.view(spec))
  await settle()
  h.core.hydrate(from.core.dehydrate())
  watch(h.core.view(spec))
  const sites: string[] = []
  h.inspect.watchReads((e) => sites.push(e.site))
  const entry = () => coreInternals(h.core).objects.get(TASK)!.rows.get(key(1))!
  const trust = () =>
    h.inspect
      .sync()
      .flatMap((s) => s.requirements)
      .filter((r) => r.kind === "hydration-trust").length
  h.fake.hold = () => true
  h.core.endHydration()
  await settle()
  h.core.commit((w) => w.hide(TASK, [key(1), key(2)]), h.core.token())
  await settle()
  expect(entry().stale.hidden).toBeDefined()
  // Рядок поза довірою, але не без читача.
  expect(trust()).toBe(0)
  expect(sites).toEqual(expect.arrayContaining(["K3", "R10"]))
  h.fake.hold = undefined
  h.fake.deliverAll()
  await settle()
  expect(entry().stale).toEqual({})
  expect(trust()).toBe(0)
})

// Схований ще сервером: значення в знімку немає, тож читач — сама вимога.
it("a row the snapshot itself holds hidden: the requirement stands until its read", async () => {
  const spec = keysView(1)
  const from = world(grants(S))
  watch(from.core.view(spec))
  await settle()
  from.fake.hold = () => true
  from.core.commit((w) => w.hide(TASK, [key(1)]), from.core.token())
  const h = world(grants(S), from.fake.rightsVersion)
  h.core.hydrate(from.core.dehydrate())
  watch(h.core.view(spec))
  const entry = () => coreInternals(h.core).objects.get(TASK)!.rows.get(key(1))!
  expect(entry().stale.hidden).toBeDefined()
  const trust = () =>
    h.inspect
      .sync()
      .flatMap((s) => s.requirements)
      .filter((r) => r.kind === "hydration-trust").length
  h.fake.hold = () => true
  h.core.endHydration()
  await settle()
  expect(trust()).toBe(1)
  h.fake.hold = undefined
  h.fake.deliverAll()
  await settle()
  expect([entry().stale, trust()]).toEqual([{}, 0])
})

// Сховання вставки несе епоху мітки, а вона буває старшою за гідратацію. Читання
// вигляду після гідратації новіші за мітку, тож такий рядок у вигляді складаємо
// прямо: відповідь, старша за обидві, і власність вигляду.
it("a `hide` before the hydration, the row inserted under it after: one read lifts the requirement, no circle", async () => {
  // Інших рядків у вигляді немає, тож вимогу дає саме цей.
  const spec = keysView(2)
  const from = world(grants(S))
  from.fake.setVisibleScopes([S])
  from.fake.edit(TASK, key(2), { org: T })
  watch(from.core.view(spec))
  await settle()
  const h = world(grants(S), from.fake.rightsVersion)
  const { objects, epochs, registry } = coreInternals(h.core)
  const { rows } = objects.get(TASK)!
  const early = epochs.now()
  h.core.commit((w) => w.hide(TASK, [key(2)]), h.core.token())
  const at = epochs.now()
  expect(at).toBeGreaterThan(early)
  h.core.hydrate(from.core.dehydrate())
  watch(h.core.view(spec))
  expect(rows.get(key(2))).toBeUndefined()
  h.fake.hold = () => true
  const [subset] = [...registry.subsets()]
  writeInto(h.core)((s) => {
    const row = { ...h.fake.row(TASK, key(2))!, versionEpoch: EPOCH }
    expect(rows.put(s, row, early, false).result).toBe("hidden")
    rows.own(s, key(2))
    subset!.owned = new Set([...subset!.owned, key(2)])
  })
  const entry = () => rows.get(key(2))!
  expect(entry().stale.hidden).toEqual({ epoch: at })
  h.fake.edit(TASK, key(2), { title: "new" })
  const trust = () =>
    h.inspect
      .sync()
      .flatMap((s) => s.requirements)
      .filter((r) => r.kind === "hydration-trust")
  h.core.endHydration()
  await settle()
  expect(trust()).toHaveLength(1)
  const [requirement] = trust()
  expect(requirement!.epoch).toBeGreaterThan(at)
  h.fake.hold = undefined
  h.fake.deliverAll()
  await settle()
  expect([entry().stale, trust()]).toEqual([{}, []])
  expect(entry().row?.values.title).toBe("new")
  const total = () => h.fake.requests.length
  // Перше число — усе, що дала сама гідратація; далі один запит на такт.
  const counts = [total()]
  for (let n = 0; n < 2; n++) {
    const before = total()
    await vi.advanceTimersByTimeAsync(INTERVAL)
    await settle()
    counts.push(total() - before)
  }
  expect(counts).toEqual([1, 1, 1])
})

// Незастосований хвіст лишає вимогу тримачам ключа (#1253): без неї рядок поза
// довірою чекав би інтервалу.
it("the tail of the move failed: the view reads the row at once, and again with the right", async () => {
  const t = await shownOnce({
    spec: keysView(1, 2),
    mark: "denied",
    held: true,
  })
  expect(t.tails).toBe(1)
  const [tail, ...more] = t.fake.pending
  expect(more).toEqual([])
  t.fake.hold = undefined
  const failed = await t.count(async () => {
    t.fake.take((read) => read === tail).fail("command.unavailable")
    await settle()
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(failed).toEqual({ requests: 1, sites: ["R13"] })
  expect([t.entry().stale.hidden !== undefined, t.trust()]).toEqual([true, 0])
  const shown = titles(t)
  grant(t.fake, grants(S, T))
  t.core.requestRights()
  await settle()
  expect(shown()).toEqual(["hidden", "moved"])
})

// ТЧ міряється епохою свого читання, а не записом шапки: відкинуті рядки її
// теж рухають, тож вимога не стоїть.
it("a section and a list over a header that moved into a denied pair: no requirement, no extra reads", async () => {
  const spec: ViewSpec = {
    ...{ kind: "section", object: TASK, owner: key(1), section: "lines" },
  }
  const lines = [{ ref: key(1), qty: 1, lineNumber: 1 }]
  const from = world(grants(S))
  from.fake.setLines(TASK, key(1), "lines", lines)
  // Шапку в знімку тримає список: сама ТЧ її не гідратує.
  watch(from.core.view(keysView(1)))
  watch(from.core.view(spec))
  await settle()
  const h = world(grants(S), from.fake.rightsVersion)
  h.core.hydrate(from.core.dehydrate())
  watch(h.core.view(keysView(1)))
  const view = h.core.view(spec)
  watch(view)
  const trust = () =>
    h.inspect
      .sync()
      .flatMap((s) => s.requirements)
      .filter((r) => r.kind === "hydration-trust").length
  expect(view.getSnapshot().section?.lines).toHaveLength(1)
  expect(trust()).toBe(2)
  h.fake.edit(TASK, key(1), { org: T })
  h.fake.setLines(TASK, key(1), "lines", lines)
  h.core.endHydration()
  await settle()
  await vi.advanceTimersByTimeAsync(5_000)
  const header = coreInternals(h.core).objects.get(TASK)!.rows.get(key(1))
  expect(header).toMatchObject({ scope: S, stale: { hidden: {} } })
  expect(view.getSnapshot().section?.lines ?? []).toEqual([])
  expect(trust()).toBe(0)
  const before = h.fake.requests.length
  for (let n = 0; n < 3; n++) {
    h.core.setVisible(spec, false)
    h.core.setVisible(spec, true)
    await settle()
  }
  expect(h.fake.requests.length).toBe(before)
})
