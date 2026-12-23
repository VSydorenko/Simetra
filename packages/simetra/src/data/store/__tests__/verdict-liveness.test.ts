import fc from "fast-check"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { AttemptEvent } from "../attempts"
import { coreInternals, inspectCore } from "../core"
import { visibleRow, type RowEntry } from "../object-store"
import type { ViewSpec } from "../types"
import { RIGHTS_BUDGET_MS } from "./core-model"
import {
  TASK,
  interruptWithin,
  isKeys,
  key,
  modelRun,
  seededRandom,
  settle,
  settleRuns,
  taskValues,
  watch,
  type FakeRead,
} from "./core-support"
import { stateOf } from "./mark-journal"
import { T, TARGET_OBJECTS, scopes } from "./rights-support"
import { S } from "./store-support"
import { openWorld } from "./verdict-world"
import {
  budgetFor,
  propertyRun,
  searching,
} from "../../../../test/property-run"

/*
 * Мала модель живучості (спека вердикту §6.1): справжнє ядро, один вигляд і
 * сервер, чиї відповіді віддає модель. Відкинута відповідь не лишає вигляду без
 * рядка, який сервер віддає, і не змушує читати його по колу.
 *
 * Осі — по представнику на клас наслідку: `hide` лишає запис, доказ відсутності
 * з іншого читання — слот чи надгробок. Поза моделлю обмеження §8: purge
 * закриває картку (#1197), втрата права, відстала версія рядка. Епоху вимоги
 * (рядок 42 звіту) судить `apply-oracle.ts`, тут — лише число читань.
 */

const K = key(5)
const list = { object: TASK, include: ["parent"] } as const
const PLACES = {
  full: { kind: "full", ...list },
  /** The same list, whose other row refers to the row. */
  linked: { kind: "full", ...list },
  /** The row is on the second page, or on the first one with the other. */
  window: { kind: "window", ...list },
  whole: { kind: "window", ...list },
  keys: { kind: "keys", object: TASK, keys: [K] },
  card: { kind: "card", object: TASK, key: K },
  section: { kind: "section", object: TASK, owner: K, section: "lines" },
} as const satisfies Record<string, ViewSpec>
type PlaceName = keyof typeof PLACES

/**
 * `load` — the next page of a window, else the whole view by its user. The last
 * lines — the oldest or newest request ends; which of its parts lack the row.
 */
const ACTS = [
  ...["load", "reread", "hide", "absence"],
  ...["old none", "old all", "old pages"],
  ...["new none", "new all", "new pages"],
]
// Застосування доводить відсутність рядка й тут же дістає його ціллю іншого
// рядка (Р16): випадково це рідкість.
const OWN = ["reread", "new pages", "new all"]
const STEP = fc.constantFrom(...ACTS).map((s) => [s])
const GROUP = fc.oneof({ weight: 9, arbitrary: STEP }, fc.constant(OWN))
const STEPS = fc.array(GROUP, { maxLength: 14, size: "max" })

// Рядок 38 звіту: випадково він трапляється раз на тисячі прогонів.
const EXAMPLES: [PlaceName, string[][]][] = [
  ["card", [["new none", "load", "absence", "new none"]]],
  ["card", [["old all", "reread", "absence", "old none"]]],
]

/** Випадки, без яких властивості порожні. */
const counts = {
  /** Answers rejected by a mark of another read, of their own apply. */
  ...{ rejected: 0, ownRejected: 0 },
  /** Reads a mark asked for: of the page alone, of the whole view. */
  ...{ pageRepeats: 0, viewRereads: 0 },
  /** A section read proved its own header absent. */
  ownHeaders: 0,
  /** Unseen rows the core brought back itself; a later read did, only hints or
   * leaves it to the next page of a window. */
  ...{ healed: 0, shown: 0, hinted: 0, nextPage: 0 },
}

/** What a demand reads again, if the attempt has one. */
function demanded(e: AttemptEvent & { phase: "started" }) {
  if (e.site === "P3") return "page"
  const why = e.reason === "requirement" ? e.requirement : e.site
  if (["composition-unconfirmed", "M7", "R18"].includes(why)) return "view"
  return undefined
}

/** An unseen row, and the last answer with it as its `put` met the entry. */
interface Unseen {
  at: number
  before: ReturnType<typeof stateOf>
  result: string
  /** The attempt that put it, `first` — the first load; none — the tail. */
  kind?: string
}

/** The row of Appendix Б that `main` breaks here, by its exact predicate. */
function classOf(place: PlaceName, left: Unseen | undefined, e?: RowEntry) {
  const now = stateOf(e)
  const { before, result, kind } = left ?? {}
  if (result === "rejected" && before === now) {
    // Р15: надгробок відкинув системне перечитування картки без вимоги.
    if (now === "none" && place === "card" && kind === "reread") return 38
  }
  return `unseen: ${place} ${kind} ${result} over ${before}, now ${now}`
}

async function model(place: PlaceName, page = place === "window" ? 1 : 2) {
  const w = await openWorld(scopes(S, T), [...TARGET_OBJECTS], {
    windowPage: page,
  })
  const { core, fake, epochs, rows, sections } = w
  const { registry } = coreInternals(core)
  const found: (number | string)[] = []
  const view = core.view(PLACES[place])
  const subset = () =>
    [...registry.subsets()].find((s) => s.form.object.name === TASK)
  const composed = () => subset()?.owned.has(K) === true
  /** The view shows the row, of its composition or as a target. */
  const shown = () => {
    const e = rows.get(K)
    const target = subset()?.included.get(TASK)?.has(K)
    const whole = place !== "section" || sections.get(K, "lines") !== undefined
    return whole && (composed() || target) && e && !!visibleRow(e)
  }

  let puts: Unseen[] = []
  // Епохи доказів відсутності рядка: журнал видимості слота не пише.
  const marks: number[] = []
  const { put, remove } = rows
  rows.put = (scope, row, at, lazy) => {
    const before = stateOf(rows.get(row.key))
    const result = put(scope, row, at, lazy)
    if (row.key === K) puts.push({ at, before, result: result.result })
    return result
  }
  rows.remove = (scope, k, at) => {
    remove(scope, k, at)
    if (k !== K) return
    const e = rows.get(K)
    const mark = e === undefined ? epochs.now() : e.removed?.epoch
    if (mark !== undefined && !marks.includes(mark)) marks.push(mark)
    // Доказ, старший за рядок, рядка не забирає: розбіжність судить хвіст.
    const divergent = e?.removed?.divergent === true
    if (divergent) puts.push({ at, before: "removed", result: "divergent" })
  }

  /** The last `commit`: what it `put` and the marks it placed itself. */
  let commit = { puts, from: 0, to: 0 }
  let unseen: Unseen | undefined
  const { afterCommit } = registry
  registry.afterCommit = (closing) => {
    commit = { puts, from: commit.to, to: marks.length }
    puts = []
    const last = commit.puts.at(-1)
    // Доказ відсутності, новіший за відповідь: чекати рядка нема чого.
    const absent = commit.to > commit.from && last?.result !== "divergent"
    unseen = shown() || absent ? undefined : (last ?? unseen)
    return afterCommit(closing)
  }

  const started = new Map<number, { at: number; kind: string }>()
  const demands: (keyof typeof owed)[] = []
  /** The newest mark that rejected an answer, and that was read for. */
  const owed = { page: 0, view: 0 }
  const charged = { page: 0, view: 0 }
  let lacks = false
  inspectCore(core).watchAttempts((e) => {
    if (e.phase === "started") {
      const kind = subset()?.loaded ? e.kind : "first"
      started.set(e.attempt, { at: epochs.now(), kind })
      const asks = demanded(e)
      if (asks) demands.push(asks)
    }
    if (e.phase !== "settled" || e.outcome !== "applied") return
    // Подія осідання йде одразу за `commit` свого читання.
    const { puts, from, to } = commit
    const { at, kind } = started.get(e.attempt)!
    if (puts.length === 0 && lacks) unseen = undefined
    else if (unseen && unseen === puts.at(-1)) unseen = { ...unseen, kind }
    if (place === "section" && to > from) counts.ownHeaders++
    if (!puts.some((p) => p.result === "rejected")) return
    // Позначка самого застосування повтору не просить (#897, Р16).
    const foreign = marks.slice(0, from).filter((mark) => mark > at)
    if (foreign.length > 0) counts.rejected++
    else if (to > from) counts.ownRejected++
    owed.view = Math.max(owed.view, ...foreign)
    if (kind === "page") owed.page = Math.max(owed.page, ...foreign)
  })

  /** What the core did since: every demanded read has a mark of its own. */
  async function settled() {
    await settle()
    for (const kind of demands.splice(0)) {
      counts[kind === "page" ? "pageRepeats" : "viewRereads"]++
      if (owed[kind] <= charged[kind]) found.push(`${kind}: read for no mark`)
      charged[kind] = owed[kind]
    }
  }
  let lacking = 0 // репліка, що рядка не бачить
  async function answer({ log }: FakeRead, lack = "none") {
    lacks = lack !== "none"
    const parts = fake.pending.filter((r) => r.log.request === log.request)
    for (const part of parts) {
      const lost = isKeys(part) ? lack === "all" : lacks
      fake.take((r) => r === part).answer(lost ? lacking : undefined)
    }
    await settled()
    lacks = false
  }
  async function drain() {
    for (let n = 0; fake.pending.length > 0; n++) {
      if (n > 30) return void found.push("the reads do not end")
      await answer(fake.pending[0]!)
    }
  }
  async function step(s: string) {
    const [age, lack] = s.split(" ")
    const read = lack && fake.pending.at(age === "new" ? -1 : 0)
    if (lack) return read ? answer(read, lack) : undefined
    if (s === "reread") void core.revalidate(TASK, { visibleOnly: true })
    else if (s === "hide") w.commit((c) => c.hide(TASK, [K]))
    // Доказ іншого читання — шляхом ядра: сам `rows.remove` не рушив би
    // ревізії, а за нею шапку власника перечитує вигляд ТЧ.
    else if (s === "absence") {
      const at = w.start()
      w.commit((c) => c.apply(TASK, { rows: [], absent: [K] }, at, null))
    } else if (s === "load" && subset()?.window && !subset()?.atEnd)
      view.loadAfter()
    else view.refresh()
    await settled()
  }

  const inFull = () => shown() === true && composed()
  // Показаний список рядка без запису сам не вставляє, лише показує банер
  // (ADR-0080); перше завантаження і наявний запис він не рятує.
  const outside = () =>
    unseen?.kind !== "first" && !composed() && rows.get(K) === undefined
  const hinted = () => {
    const { hasNewRows, needsRefresh } = view.getSnapshot()
    return outside() && (hasNewRows || needsRefresh)
  }
  /** The next page: `atEnd` already says that the window goes on. */
  const past = () => {
    const { window, atEnd, layout } = subset()!
    return outside() && !!window && !atEnd && layout.every((key) => key < K)
  }
  /** Both properties at the end: with no new event, then with later reads. */
  async function end() {
    const before = unseen
    await drain()
    const e = rows.get(K)
    const waits = unseen !== undefined || stateOf(e) === "hidden"
    if (waits && !shown() && !hinted() && !past())
      found.push(classOf(place, unseen, e))
    else if (before && shown()) counts.healed++
    await step("reread").then(drain)
    if (shown()) counts.shown++
    else if (hinted()) counts.hinted++
    else if (past()) counts.nextPage++
    else found.push(`re-read: now ${stateOf(rows.get(K))}`)
    if (!inFull() && !past()) await step("refresh").then(drain)
    if (!inFull() && past()) await step("load").then(drain)
    if (!inFull()) found.push("unseen after `refresh()` or `loadAfter()`")
  }
  const look = () => [unseen?.result, inFull()]
  const banners = () => {
    const { hasNewRows, needsRefresh } = view.getSnapshot()
    return { entry: stateOf(rows.get(K)), hasNewRows, needsRefresh }
  }

  // Деінде ціль маскувала б рядок складу: вимогу ставлять обидва.
  const target = place === "linked" ? K : null
  fake.insert(TASK, taskValues(1, { org: S, parent: target }))
  fake.insert(TASK, taskValues(5, { org: T, parent: K }))
  fake.insert(TASK, taskValues(7, { org: S }))
  watch(view)
  await settle()
  lacking = fake.setObjectScopes(TASK, [S])
  fake.setObjectScopes(TASK, undefined)
  const atEnd = () => view.getSnapshot().atEnd
  return { step, drain, look, banners, atEnd, end, found, close: w.close }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
})
afterEach(async () => {
  await settleRuns()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// `atEnd: false` замінює банер, лише доки `loadAfter()` приносить рядок.
it.each<[PlaceName, string[], boolean]>([
  ["whole", ["new all", "refresh", "absence", "old none"], false],
  // Сторінка з одного рядка: курсор уже за ним, і вертає його лише її повтор.
  ["window", ["old none", "load", "absence", "old none", "old none"], true],
])("%s: `loadAfter()` shows a rejected row", async (place, steps, repeated) => {
  const m = await model(place)
  for (const s of steps) await m.step(s)
  expect(m.look()).toEqual(["rejected", false])
  await m.drain()
  expect(m.look()[1]).toBe(repeated)
  // За краю крок `load` кличе `refresh()`, і кейс доводив би не сторінку.
  expect(m.atEnd()).toBe(false)
  await m.step("load").then(m.drain)
  expect([m.look(), m.found]).toEqual([[undefined, true], []])
  m.close()
})

// Вимогу шапки читає сам вигляд ТЧ, а не хвіст (`core.ts::headerReadBySections`),
// тож відмова над слотом, який інше читання щойно поновило, не сміє лишити його
// без читача.
it("a section whose tail met a slot renewed by another read", async () => {
  const m = await model("section")
  for (const s of ["hide", "new none", "new pages", "absence"]) await m.step(s)
  await m.end()
  expect(m.found).toEqual([])
  m.close()
})

// Модель приймає обидва банери, тож `needsRefresh` маскував би втрату цього.
it("a window read whole hints at a row inside it by `hasNewRows`", async () => {
  const m = await model("whole", 3)
  await m.step("new all")
  const none = { entry: "none", hasNewRows: false, needsRefresh: false }
  expect(m.banners()).toEqual(none)
  await m.step("reread").then(m.drain)
  expect(m.banners()).toEqual({ ...none, hasNewRows: true })
  await m.step("refresh").then(m.drain)
  expect([m.look(), m.found]).toEqual([[undefined, true], []])
  m.close()
})

const RUNS = 2000
const PROPERTY_BUDGET_MS = budgetFor(RIGHTS_BUDGET_MS, RUNS)

it(
  "no read by a circle and no row unseen for good, but the rows of the report",
  async () => {
    const params = propertyRun("verdict-liveness", { seed: 1, runs: RUNS })
    const random = vi.spyOn(Math, "random")
    random.mockImplementation(seededRandom())
    const fired = new Set<number | string>()
    // Кейси вище теж лічать: передумови мусить дати сама модель.
    for (const what of Object.keys(counts) as (keyof typeof counts)[])
      counts[what] = 0
    const run = async (place: PlaceName, groups: string[][]) => {
      // Знахідка пошуку повторюється сама, без прогонів до неї. Закріплений
      // потік лишається наскрізним: від нього залежать лічильники нижче.
      if (searching) random.mockImplementation(seededRandom(params.seed))
      const m = await model(place)
      try {
        for (const s of groups.flat()) await m.step(s)
        await m.end()
        for (const what of m.found) fired.add(what)
        expect(m.found.filter((what) => typeof what === "string")).toEqual([])
      } finally {
        m.close()
        vi.clearAllTimers()
      }
    }
    const names = Object.keys(PLACES) as PlaceName[]
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...names), STEPS, (...args) =>
        modelRun(run(...args))
      ),
      {
        ...params,
        examples: EXAMPLES,
        ...interruptWithin(PROPERTY_BUDGET_MS),
      }
    )
    if (searching) return
    expect([...fired]).toEqual([38])
    for (const [what, count] of Object.entries(counts))
      expect(count, what).toBeGreaterThan(0)
  },
  PROPERTY_BUDGET_MS
)
