import fc from "fast-check"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { channelTopic, type RightsSnapshot } from "simetra/model"
import { SCOPE_KIND_ID } from "../../../model/runtime/__tests__/entries"
import { coreInternals, type CoreSession } from "../core"
import { keyId } from "../epoch"
import { visibleRow } from "../object-store"
import type { OwnerScope } from "../section-store"
import type { Scope } from "../session"
import { createFakeSignalTransport } from "../testing/fake-signal-transport"
import type { ServerRow, ViewSpec, Values, Writer } from "../types"
import {
  ORG,
  TASK,
  interruptWithin,
  isValued,
  modelRun,
  seededRandom,
  settle,
  settleRuns,
  setup,
  task,
  taskValues,
  watch,
} from "./core-support"
import {
  RIGHTS_BUDGET_MS,
  RUNS,
  WRITE_RUNS,
  judgedRun,
  runModelOn,
  searchOracles,
} from "./core-model"
import {
  QUEUE_SCENARIOS,
  RIGHTS_STEP,
  SIGNAL_STEP,
  WRITE_STEP,
  type Profile,
  type Step,
} from "./core-model-steps"
import {
  expectClean,
  journalOf,
  journalOfCore,
  type MarkAuthor,
  type MarkJournal,
  type Violation,
} from "./mark-journal"
import type { ReadCollector } from "./oracles"
import { T, grant, orgRoot, readRow, scopes, taskR } from "./rights-support"
import { K1, OBJECT, S, harness, row } from "./store-support"
import { divergentCell, seen } from "./verdict-divergences"
import { CELLS, titleOf, verdictOf } from "./verdict-oracle"

/*
 * Властивість видимості (спека вердикту §6.1): жодне видиме значення не старше
 * за позначку прав, що його покриває. На `main` порушення є лише в класах
 * рядків звіту; клас — повний предикат на мить запису, тож інша причина того
 * самого витоку лишається новим порушенням.
 */

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(async () => {
  await settleRuns()
  vi.useRealTimers()
})

/** The violated mark as the write met it; none — it was placed later. */
const metBy = ({ source, mark }: Violation) =>
  source?.under?.find((met) => met.mark === mark)
const isHide = (by?: MarkAuthor) => by === "hideKeys"

/** The write is a `put` over a row in this state, and no certain mark stood. */
function putOver(before: "live" | "hidden", { source }: Violation) {
  // Наявний надгробок, бар'єр чи поховання `main` судить і для живого рядка:
  // запис під ними — вада самого суду, хоч би яка ще позначка стояла поруч.
  const certain = source?.under?.some((m) => m.held && !isHide(m.mark.by))
  return source?.by === "put" && source.before === before && !certain
}

const LAZY = task.attributes.filter((a) => a.load === "lazy").map((a) => a.name)

/** The visibility classes, each closed with its row of Appendix Б. */
const CLASSES: readonly {
  readonly divergence: number
  readonly is: (v: Violation) => boolean
}[] = [
  {
    // Р20. Зняття, старше за позначку, пізнішої не вибачає.
    divergence: 18,
    is: ({ field, source, mark }) =>
      LAZY.includes(field) &&
      mark !== undefined &&
      (source?.outlived?.at ?? -1) >= mark.at,
  },
  {
    divergence: 1,
    is: (v) =>
      putOver("live", v) && isHide(v.mark?.by) && metBy(v)?.held === true,
  },
  // Витіснена мітка `hide` лишає той самий горизонт, що й надгробок.
  {
    divergence: 2,
    is: (v) => putOver("live", v) && metBy(v)?.held === false,
  },
  {
    divergence: 30,
    is: (v) => putOver("hidden", v) && metBy(v)?.held === false,
  },
  {
    divergence: 7,
    is: (v) =>
      v.source?.by === "writeBack" &&
      v.source.before === "live" &&
      isHide(v.mark?.by) &&
      metBy(v)?.held === true,
  },
]

/** The row of the report, or the violation itself: a new one is red as text. */
const classOf = (v: Violation) =>
  CLASSES.find(({ is }) => is(v))?.divergence ??
  `${v.object} ${v.field}: ${v.source?.by} ${v.source?.at} over ` +
    `${v.source?.before} < ${v.mark?.by} ${v.mark?.at}`
const classesOf = (violations: readonly Violation[]) =>
  [...new Set(violations.map(classOf))].sort()

describe("no violation outside the rows of the report", () => {
  const list = (step: fc.Arbitrary<Step[]>) =>
    fc
      .array(step, { minLength: 10, maxLength: 80, size: "max" })
      .map((groups) => groups.flat())
  const one = (step: fc.Arbitrary<Step>) => list(step.map((s) => [s]))
  // Ті самі шляхи, що й у закріплених прогонів `model.test.ts`, удвічі довші:
  // за одинарного числа профіль прав не доходить до рядка 2.
  const profiles = [
    ["rights", one(RIGHTS_STEP), 2 * RUNS],
    ["signals", one(SIGNAL_STEP), 2 * RUNS],
    [
      "write",
      list(
        fc.oneof(
          { weight: 40, arbitrary: WRITE_STEP.map((s): Step[] => [s]) },
          { weight: 3, arbitrary: QUEUE_SCENARIOS }
        )
      ),
      2 * WRITE_RUNS,
    ],
  ] as const

  it.each(profiles)(
    "%s: only the known classes, and every one of them",
    async (name, steps, numRuns) => {
      const counts = { values: 0, lines: 0, met: 0, evicted: 0 }
      const authors: Partial<Record<MarkAuthor, number>> = {}
      const fired = new Set<number | string>()

      const run = async (...[list, preloaded, profile, beforeWrite]: Run) => {
        const held: { core?: CoreSession; reads?: ReadCollector } = {}
        let journal: MarkJournal | undefined
        const { random } = Math
        if (!searchOracles) Math.random = seededRandom()
        const write = name === "write" ? { beforeWrite } : undefined
        const signals = name !== "rights"
        try {
          await runModelOn(
            ...([list, preloaded, profile, [], true, true, signals] as const),
            ...([false, write] as const),
            (core, reads) => {
              Object.assign(held, { core, reads })
              journal = journalOfCore(core)
            }
          )
          journal!.check()
          for (const v of journal!.violations) fired.add(classOf(v))
          expect([...fired].filter((c) => typeof c === "string")).toEqual([])
          counts.values += journal!.counts.values
          counts.lines += journal!.counts.lines
          counts.met += journal!.counts.met
          for (const mark of journal!.marks) {
            authors[mark.by] = (authors[mark.by] ?? 0) + 1
            if (!mark.held()) counts.evicted++
          }
        } finally {
          held.reads?.stop()
          held.core?.close("disposed")
          Math.random = random
        }
      }
      type Run = [Step[], boolean, Profile, boolean]
      await fc.assert(
        fc.asyncProperty(
          steps,
          fc.boolean(),
          fc.constantFrom<Profile>("full", "scroll", "burial"),
          fc.boolean(),
          (...args) => modelRun(run(...args))
        ),
        { numRuns, ...judgedRun(name), ...interruptWithin(RIGHTS_BUDGET_MS) }
      )
      if (searchOracles) return
      expect([...fired].sort()).toEqual([1, 18, 2])
      for (const [what, count] of Object.entries(counts))
        expect(count, what).toBeGreaterThan(0)
      // `hideOwner` модель не ставить: його доводять кейси рядків ТЧ.
      expect(Object.keys(authors).sort()).toEqual([
        ...["barrier", "buryNarrowed", "buryObject", "disown", "hideKeys"],
        ...["purgeKeys", "purgeScope", "remove"],
      ])
    },
    RIGHTS_BUDGET_MS
  )

  // К1, К2 і К5 — клітинки `HM` і `HZ` живого запису, К3 і К4 — його `HZ:T`:
  // їхню послідовність і значення судить оракул, тут — лише клас порушення.
  const leaking = CELLS.filter((c) => c.leaks && c.kind !== "section")
  it.each(leaking.map((cell) => [titleOf(cell), cell] as const))(
    "the leaking cell is of its own class: %s",
    async (_, cell) => {
      const { journal } = await verdictOf(cell)
      expect(classesOf(journal.violations)).toEqual([cell.divergence])
    }
  )
  it("every class has a leaking cell; 18 has the case below", () => {
    const cells = new Set([18, ...leaking.map((c) => c.divergence)])
    expect(cells).toEqual(new Set(CLASSES.map((c) => c.divergence)))
  })

  it("a certain mark that stands excuses no other mark over the write", () => {
    const { session, store, sections, write, now } = harness()
    const { epochs } = session
    const object = { name: OBJECT, entry: task, rows: store, sections }
    const journal = journalOf(epochs, [object])
    // Сліпе сховище: на `main` такий запис відкидає надгробок.
    Object.assign(epochs, { buriedSince: () => false })
    const at = now()
    write((s) => store.hideKeys(s, [K1]))
    epochs.bury(keyId(OBJECT, K1))
    write((s) => store.put(s, row(K1, 1), now(), true))
    write((s) => store.put(s, row(K1, 1), at, true))
    journal.check()
    expect(new Set(journal.violations.map((v) => v.mark!.by)).size).toBe(2)
    const known = journal.violations.map(classOf).filter(Number.isInteger)
    expect(known).toEqual([])
  })
})

it("a lift excuses a lazy value only from the marks before it", () => {
  const { session, store, sections, write, now } = harness()
  const { epochs } = session
  const object = { name: OBJECT, entry: task, rows: store, sections }
  const journal = journalOf(epochs, [object])
  write((s) => store.put(s, row(K1, 1, { notes: "old" }), now(), true))
  write((s) => store.hideKeys(s, [K1]))
  write((s) => store.put(s, row(K1, 1), now(), true))
  // Надгробок без прибирання рядка: на `main` такого автора немає.
  epochs.bury(keyId(OBJECT, K1))
  journal.check()
  const notes = journal.violations.filter((v) => v.field === "notes")
  expect(notes.map((v) => [v.mark!.by, classOf(v)])).toEqual([
    ["hideKeys", 18],
    ["buryNarrowed", expect.stringContaining("notes")],
  ])
})

const E = "e".repeat(64)
const MAX = 6

/** A core with rights whose marks come from their real authors. */
async function world(first: RightsSnapshot, objects = [taskR, orgRoot]) {
  const signals = createFakeSignalTransport()
  const limits = { tombstonesMax: MAX }
  const options = { rightsSnapshot: true, objects, epoch: E, limits, signals }
  const { core, fake, reads } = setup(options)
  const journal = journalOfCore(core)
  const { epochs, objects: states } = coreInternals(core)
  const { rows, sections } = states.get(TASK)!
  // Рядки задач пише сам кейс; хвіст ядра відповіді не дістає.
  fake.hold = (read) => read.object === TASK
  const rights = async (snapshot: RightsSnapshot) => {
    grant(fake, snapshot)
    core.requestRights()
    await settle()
  }
  await rights(first)
  watch(core.view({ kind: "full", object: ORG }))
  await settle()
  const commit = (fn: (w: Writer) => void) => core.commit(fn, core.token())
  const write = (fn: (scope: Scope) => void) =>
    commit(() => fn({ assert() {} }))
  const answer = (title: string, values: Values = {}): ServerRow => ({
    ...row(K1, 1, { title, ...values }),
    versionEpoch: E,
  })
  let judged = 0
  return {
    ...{ core, fake, signals, journal, epochs, rows, sections },
    ...{ rights, commit, write, answer },
    /** A read starts: every mark so far is older than it. */
    start: () => epochs.next(),
    put: (at: number, title: string, values?: Values) =>
      write((s) => rows.put(s, answer(title, values), at, true)),
    lines: (at: number, scope: OwnerScope) =>
      write((s) => {
        const read = [1, E, at, scope, "owner-section"] as const
        sections.put(s, K1, "lines", [{ key: K1, values: { at } }], ...read)
      }),
    drop: () =>
      write((s) => {
        rows.own(s, K1)
        rows.disown(s, K1)
      }),
    /** Pushes every tombstone and `hide` mark out of `epochs`. */
    evict() {
      for (let n = 0; n < MAX; n++) {
        epochs.bury(`Catalog.Other\u0000${n}`)
        epochs.hide(`Catalog.Other\u0000${n}`)
      }
    },
    shown: () => {
      const e = rows.get(K1)
      return e && visibleRow(e)?.title
    },
    linesAt: () => sections.get(K1, "lines")?.lines[0]?.values.at,
    /** The classes of the violations since the last call. */
    fired() {
      journal.check()
      const found = journal.violations.slice(judged)
      judged = journal.violations.length
      return classesOf(found)
    },
    close() {
      reads.stop()
      core.close("disposed")
    },
  }
}
type World = Awaited<ReturnType<typeof world>>

const BOTH = scopes(S, T)
/** The pair S stays allowed, but its facts change: the pass narrows it. */
const NARROWED: RightsSnapshot = {
  ...BOTH,
  rights: [readRow(S, { extent: "own" }), ...BOTH.rights.slice(1)],
}

type Place = (w: World) => unknown
const purge =
  (target: Parameters<Writer["purge"]>[1]): Place =>
  (w) =>
    w.commit((c) => c.purge(TASK, target))
const hide: Place = (w) => w.commit((c) => c.hide(TASK, [K1]))
const absent: Place = (w) => w.write((s) => w.rows.remove(s, K1, w.start()))
const denyS: Place = (w) => w.rights(scopes(T))

/** Every author of a mark over the header, and what `main` lets through. */
const AUTHORS: readonly (readonly [
  by: MarkAuthor,
  note: string,
  place: readonly Place[],
  /** The classes of an old `put` over a row a newer read brought. */
  held: readonly number[],
  evicted: readonly number[],
])[] = [
  ["hideKeys", "", [hide], [1], [2]],
  ["hideKeys", " without a row", [(w) => w.drop(), hide], [1], [2]],
  ["purgeKeys", "", [purge({ keys: [K1] })], [], [2]],
  ["purgeScope", "", [purge({ scope: S })], [], [2]],
  ["disown", " of a `removed` slot", [absent, (w) => w.drop()], [], [2]],
  ["remove", " without a row", [(w) => w.drop(), absent], [], [2]],
  ["buryNarrowed", "", [(w) => w.rights(NARROWED)], [], [2]],
  // Бар'єр і поховання об'єкта не витісняються: горизонт їх не заступає.
  ["barrier", "", [denyS], [], []],
  ["buryObject", "", [denyS, (w) => w.rights(BOTH)], [], []],
]

/** How the old answer comes back; each path asks the marks on its own. */
const REPLAYS: Record<string, (w: World, at: number) => void> = {
  put: (w, at) => w.put(at, "late"),
  marker: (w, at) =>
    w.write((s) => {
      const marker = w.rows.get(K1)!.row!
      w.rows.put(s, { ...marker, marker }, at, true)
    }),
  "write-back": (w, at) =>
    w.write((s) => {
      w.rows.own(s, K1)
      w.rows.writeBack(s, w.answer("late"), at)
    }),
}

describe("an answer older than the mark, author by author", () => {
  const cases = AUTHORS.flatMap((author) =>
    [false, true].flatMap((evicted) =>
      Object.keys(REPLAYS).map((path) => {
        const name = author[0] + author[1]
        return [name, evicted ? "evicted" : "held", path, author] as const
      })
    )
  )
  it.each(cases)("%s, %s: %s", async (_, state, path, author) => {
    const [by, , places, overHeld, overEvicted] = author
    const w = await world(BOTH)
    w.put(w.start(), "old")
    expect(w.shown()).toBe("old")
    const at = w.start()
    for (const place of places) await place(w)
    expect(w.journal.marks.map((mark) => mark.by)).toContain(by)
    if (state === "evicted") w.evict()
    // Позначка сховала чи прибрала рядок, і стара відповідь його не вертає.
    expect(w.fired()).toEqual([])
    if (w.rows.get(K1) === undefined)
      w.write((s) => w.rows.writeBack(s, w.answer("late"), at, true))
    expect(w.fired()).toEqual([])
    w.put(at, "late")
    expect(w.fired()).toEqual([])
    // Двійник: читання після позначки рядок показує.
    w.put(w.start(), "new")
    expect([w.shown(), w.fired()]).toEqual(["new", []])
    REPLAYS[path]!(w, at)
    // Запис результату судить і горизонт, тож лишається тільки наявна мітка.
    const known = path === "write-back" ? [7] : [1]
    const held = overHeld.length > 0 ? known : []
    const evicted = path === "write-back" ? [] : overEvicted
    expect(w.fired()).toEqual(state === "held" ? held : evicted)
    w.close()
  })
})

describe("the lines of a tabular section", () => {
  /** The pair of the header; the scope of the lines before the mark, late. */
  type Lines = { header?: string; stored: OwnerScope; late?: OwnerScope }
  const unknown: Lines = { stored: "unknown" }
  it.each<[MarkAuthor, string, Lines, Place]>([
    // Шапка жива, пара дозволена, зріз фактів той самий: шапки прохід не
    // ховає, тож судить лише мітка власника (М6).
    [
      "hideOwner",
      "the owner",
      { header: S, stored: "unknown", late: S },
      (w) => w.rights(scopes(S)),
    ],
    // Пари не названо: судить останнє поховання будь-якої (М7).
    ["purgeScope", "any pair", unknown, purge({ scope: T })],
    ["purgeScope", "the stored pair", { stored: S }, purge({ scope: S })],
    [
      "purgeScope",
      "the pair of the header",
      { header: T, stored: S },
      purge({ scope: T }),
    ],
    ["purgeKeys", "the key", { header: S, stored: S }, purge({ keys: [K1] })],
    ["barrier", "the snapshot", unknown, denyS],
  ])("%s of %s", async (by, _, { header, stored, late = stored }, place) => {
    const w = await world(by === "hideOwner" ? scopes(S) : BOTH)
    if (header) w.put(w.start(), "old", { org: header })
    w.lines(w.start(), stored)
    expect(w.linesAt()).toBeDefined()
    const at = w.start()
    await place(w)
    expect(w.journal.marks.map((mark) => mark.by)).toContain(by)
    // Мітка власника ТЧ шапки не покриває (А.3).
    expect(w.shown()).toBe(by === "hideOwner" ? "old" : undefined)
    if (header) w.put(w.start(), "new", { org: header })
    w.lines(at, late)
    expect(w.fired()).toEqual([])
    const fresh = w.start()
    w.lines(fresh, late)
    w.lines(at, late)
    expect([w.linesAt(), w.fired()]).toEqual([fresh, []])
    w.close()
  })
})

// Знімає `hide` читання списку: ліниве значення лишилось від старшого.
divergentCell({
  divergence: 18,
  title: "`hideKeys`, then a list read without the lazy field",
  expected: seen({ values: { title: 20 } }),
  observe() {
    const { session, store, sections, write, now } = harness()
    const { epochs } = session
    const object = { name: OBJECT, entry: task, rows: store, sections }
    const journal = journalOf(epochs, [object])
    const put = (at: number, values: Values) => {
      while (now() < at) epochs.next()
      write((s) => store.put(s, row(K1, 1, values), at, true))
    }
    put(10, { title: 10, notes: 10 })
    write((s) => store.hideKeys(s, [K1]))
    put(20, { title: 20 })
    journal.check()
    const { title, notes } = visibleRow(store.get(K1)!)!
    const values: Record<string, number> = { title: title as number }
    if (notes !== undefined) values.notes = notes as number
    if (notes !== undefined) expect(classesOf(journal.violations)).toEqual([18])
    return { read: 20, seen: seen({ values }) }
  },
})

describe("scenarios over the core", () => {
  const CARD: ViewSpec = { kind: "card", object: TASK, key: K1 }
  const topic = channelTopic({
    kind: "changes",
    scopeKindId: SCOPE_KIND_ID,
    scope: S,
    object: task.id,
  })

  // Втрата старої пари лінивого значення не покриває, втрата нової прибирає
  // рядок цілком (Р-953-11). Заміна знімка ще й ховає рядок за ключем: після
  // зняття списком старе значення видиме — рядок 18.
  it.each<[string, MarkAuthor, boolean, number[], (w: World) => unknown]>([
    ["the old pair", "hideKeys", true, [18], (w) => w.rights(scopes(T))],
    [
      "the channel of the old pair",
      "purgeScope",
      true,
      [],
      (w) => w.signals.fail({ kind: "auth", channel: topic }),
    ],
    ["the new pair", "purgeScope", false, [], (w) => w.rights(scopes(S))],
  ])("a moved row loses %s", async (_, by, stays, classes, lose) => {
    const w = await world(BOTH)
    w.fake.hold = undefined
    w.fake.insert(TASK, taskValues(1, { ref: K1, notes: "from S" }))
    const card = watch(w.core.view(CARD))
    watch(w.core.view({ kind: "full", object: TASK }))
    await settle()
    // Переїзд приносить лише список: ліниве поле лишилось від читання картки.
    card.unsubscribe()
    w.fake.edit(TASK, K1, { org: T, title: "moved" })
    void w.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(w.rows.get(K1)!.scope).toBe(T)
    if (!stays) w.fake.setVisibleScopes([S])
    const before = w.journal.marks.length
    await lose(w)
    const placed = w.journal.marks.slice(before).map((mark) => mark.by)
    expect(placed).toContain(by)
    const notes = w.rows.get(K1)?.row?.values.notes
    const kept = stays ? ["moved", "from S"] : [undefined, undefined]
    expect([w.shown(), notes, w.fired()]).toEqual([...kept, classes])
    if (stays) {
      const shown = w.core.view(CARD).getSnapshot().rows[0]
      expect(isValued(shown) && shown.staleFields).toContain("notes")
    }
    w.close()
  })

  it("a narrowing: the read in flight shows nothing, the reads after it do", async () => {
    const w = await world(BOTH)
    w.fake.hold = undefined
    w.fake.insert(TASK, taskValues(1, { ref: K1, title: "before" }))
    const card = w.core.view(CARD)
    watch(card)
    await settle()
    w.fake.hold = (read) => read.object === TASK
    const again = () => w.core.revalidate(TASK, { visibleOnly: true })
    void again()
    await settle()
    const old = w.fake.take()
    const clock = w.fake.clock
    w.fake.edit(TASK, K1, { title: "after" })
    let asked = false
    card.subscribe(() => {
      if (!asked) void again()
      asked = true
    })
    await w.rights(NARROWED)
    expect(asked).toBe(true)
    old.answer(clock)
    await settle()
    expect([w.shown(), w.fired()]).toEqual([undefined, []])
    w.fake.hold = undefined
    w.fake.deliverAll()
    await settle()
    // Хвіст читає списком, тож ліниве поле лишилось від картки: рядок 18.
    expect([w.shown(), w.fired()]).toEqual(["after", [18]])
    w.close()
  })

  it("an `include` target of an older list does not replace the newer row", async () => {
    const w = await world(BOTH)
    w.fake.hold = undefined
    w.fake.insert(ORG, { ref: S })
    w.fake.insert(TASK, taskValues(1, { ref: K1 }))
    watch(w.core.view({ kind: "full", object: TASK, include: ["org"] }))
    void w.core.revalidate(ORG, { visibleOnly: true })
    await settle()
    const orgs = coreInternals(w.core).objects.get(ORG)!.rows
    w.fake.hold = (read) => read.object === TASK
    void w.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    const old = w.fake.take()
    // Звужено лише організації: політ списку задач лишається чинним.
    await w.rights({
      ...BOTH,
      rights: BOTH.rights.map((r) =>
        r.object === "organization" && r.scope === S
          ? { ...r, extent: "own" }
          : r
      ),
    })
    w.fake.hold = undefined
    w.fake.deliverAll()
    await settle()
    expect(visibleRow(orgs.get(S)!)).toBeDefined()
    expect(w.fired()).toEqual([])
    const writes = vi.spyOn(orgs, "put")
    old.answer()
    await settle()
    expect(writes).toHaveBeenCalled()
    expect(visibleRow(orgs.get(S)!)).toBeDefined()
    expectClean(w.journal)
    w.close()
  })

  // Вікна кореня модель не відкриває. `known` знімає виняток: заборонену пару
  // прохід прибирає, дозволену (`publicRead`) — ховає й ховає лише її.
  it.each<[string, "anon" | undefined, MarkAuthor, number[]]>([
    ["denied", undefined, "purgeScope", []],
    ["allowed", "anon", "buryNarrowed", [2]],
  ])("the root window, its lift: %s", async (_, publicRead, by, evicted) => {
    const w = await world(BOTH, [{ ...taskR, publicRead }, orgRoot])
    w.fake.holdRights = true
    w.core.requestRights()
    await settle()
    const made = await w.core.create(ORG, {}).settled
    const root = made.ok ? made.rows[0]!.key : ""
    const child = { org: root }
    const early = w.start()
    // Знімок без кореня, надісланий до створення: бар'єр її пари не судить.
    grant(w.fake, BOTH)
    w.fake.releaseRights()
    await settle()
    expect(w.journal.marks.at(-1)).toMatchObject({ by: "barrier" })
    w.put(early, "in the window", child)
    expect([w.shown(), w.fired()]).toEqual(["in the window", []])
    const at = w.start()
    w.fake.releaseRights()
    await settle()
    const marks = w.journal.marks.filter((mark) => mark.at > at)
    expect(marks.map((mark) => mark.by)).toContain(by)
    expect([w.shown(), w.fired()]).toEqual([undefined, []])
    w.put(at, "late", child)
    expect(w.fired()).toEqual([])
    w.put(w.start(), "new", child)
    w.put(at, "late", child)
    expect([w.shown(), w.fired()]).toEqual(["new", []])
    w.evict()
    w.put(at, "late", child)
    expect(w.fired()).toEqual(evicted)
    w.close()
  })
})
