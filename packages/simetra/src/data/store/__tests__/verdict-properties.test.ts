import fc from "fast-check"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { RightsSnapshot } from "simetra/model"
import { coreInternals, type CoreSession } from "../core"
import { keyId, pairId, type Epochs } from "../epoch"
import { visibleRow } from "../object-store"
import type { OwnerScope } from "../section-store"
import type { ViewSpec, Values, Writer } from "../types"
import {
  advanceTo,
  ORG,
  TASK,
  interruptWithin,
  isCard,
  isSection,
  isValued,
  modelRun,
  seededRandom,
  settle,
  settleRuns,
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
  stateOf,
  type MarkAuthor,
  type MarkJournal,
  type Violation,
} from "./mark-journal"
import type { ReadCollector } from "./oracles"
import { T, grant, orgRoot, readRow, scopes, taskR } from "./rights-support"
import { K1, OBJECT, S, harness, row } from "./store-support"
import { DIVERGENCES, divergentCell, seen } from "./verdict-divergences"
import {
  CELLS,
  titleOf,
  verdictOf,
  writeBackTo,
  type Cell,
} from "./verdict-oracle"
import { CHANNEL, openWorld } from "./verdict-world"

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

/** Real stores under the journal; `blind` replaces what they ask, not it. */
function watched(blind: Partial<Epochs> = {}) {
  const { session, store, sections, write, now } = harness({
    limits: { tombstonesMax: 2 },
  })
  const { epochs } = session
  const object = { name: OBJECT, entry: task, rows: store, sections }
  const journal = journalOf(epochs, [object])
  Object.assign(epochs, blind)
  return {
    ...{ epochs, store, journal, now },
    hide: () => write((s) => void store.hideKeys(s, [K1])),
    put(at: number, values?: Values) {
      write((s) => void store.put(s, row(K1, 1, values), at, true))
      journal.check()
    },
    evict() {
      for (const other of ["u", "v"]) {
        epochs.bury(other)
        epochs.hide(other)
      }
    },
  }
}
type Watched = ReturnType<typeof watched>

/** The violated mark as the write met it; none — it was placed later. */
const metBy = ({ source, mark }: Violation) =>
  source?.under?.find((met) => met.mark === mark)
const isHide = (by?: MarkAuthor) => by === "hideKeys"

/** The write itself showed its values over a row in this state. */
const wrote = (by: "put" | "writeBack", before: string, v: Violation) =>
  v.source?.by === by && v.source.before === before && v.source.shown === true

/**
 * The mark was already evicted and covers the key or the pair the row had: over
 * the pair of the answer alone `main` does ask the horizon (`moved`).
 */
const evicted = (v: Violation) =>
  metBy(v)?.evicted === true &&
  (v.mark!.id === keyId(v.object, v.key) ||
    (v.source?.from !== undefined && v.mark!.covers(v.object, v.source.from)))

/** A certain mark stood: `main` asks it over a live row too, so no class. */
const certain = ({ source }: Violation) =>
  source?.under?.some((met) => met.held && !isHide(met.mark.by)) === true

const LAZY = task.attributes.filter((a) => a.load === "lazy").map((a) => a.name)

/** The visibility classes, each closed with its row of Appendix Б. */
const CLASSES: readonly {
  readonly divergence: number
  readonly is: (v: Violation) => boolean
}[] = [
  {
    divergence: 1,
    is: (v) =>
      wrote("put", "live", v) &&
      isHide(v.mark?.by) &&
      metBy(v)?.held === true &&
      !certain(v),
  },
  {
    divergence: 2,
    is: (v) => wrote("put", "live", v) && evicted(v) && !certain(v),
  },
  {
    divergence: 30,
    is: (v) => wrote("put", "hidden", v) && evicted(v) && !certain(v),
  },
  {
    divergence: 7,
    is: (v) =>
      wrote("writeBack", "live", v) &&
      isHide(v.mark?.by) &&
      metBy(v)?.held === true,
  },
  {
    // Р20. Показав значення не його запис, а пізніше зняття; старше за
    // позначку зняття її не вибачає.
    divergence: 18,
    is: (v) =>
      LAZY.includes(v.field) &&
      !(v.source?.shown === true && metBy(v) !== undefined) &&
      v.mark !== undefined &&
      (v.source?.outlived?.at ?? -1) >= v.mark.at &&
      !certain(v),
  },
]

/** The only row of the report; none or several — the violation as red text. */
function classOf(v: Violation) {
  const [found, ...more] = CLASSES.filter(({ is }) => is(v))
  if (found !== undefined && more.length === 0) return found.divergence
  const { source, mark } = v
  return (
    `${v.object} ${v.field}: ${source?.by} ${source?.at} over ` +
    `${source?.before} < ${mark?.by} ${mark?.at}, classes: ${found === undefined ? 0 : more.length + 1}`
  )
}
const classesOf = (violations: readonly Violation[]) =>
  [...new Set(violations.map(classOf))].sort()

describe("no violation outside the rows of the report", () => {
  const list = (step: fc.Arbitrary<Step[]>) =>
    fc
      .array(step, { minLength: 10, maxLength: 80, size: "max" })
      .map((groups) => groups.flat())
  const one = (step: fc.Arbitrary<Step>) => list(step.map((s) => [s]))
  // Зміна генератора кроків зсуває засіви: клас, що перестав спрацьовувати,
  // повертає інший засів чи більше прогонів, а не коротший перелік нижче.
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
        // Ключ створення обирає кошик горизонту: випадковий міняв би й знахідки.
        let made = 0
        const ids = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
          const tail = String(++made).padStart(12, "0")
          return `a0000000-0000-4000-8000-${tail}`
        })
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
          ids.mockRestore()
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
  // Вік збереженого значення міняє літерал рядка звіту, а не порушення.
  const classOfRow = ({ divergence }: Cell) =>
    divergence === 53 ? 2 : divergence
  it.each(leaking.map((cell) => [titleOf(cell), cell] as const))(
    "the leaking cell is of its own class: %s",
    async (_, cell) => {
      const { journal } = await verdictOf(cell)
      expect(classesOf(journal.violations)).toEqual([classOfRow(cell)])
    }
  )
  it("every class has a leaking cell; 18 has the case below", () => {
    const cells = new Set([18, ...leaking.map(classOfRow)])
    expect(cells).toEqual(new Set(CLASSES.map((c) => c.divergence)))
  })

  // Сліпі сховища: справжні тут рядка не показали б, тож класи стережуть
  // запис, якого `main` не робить.
  type Blind = Partial<Epochs>
  const never = () => false
  /** The row of S gets an old answer from T, whose mark is already evicted. */
  const moveUnder = ({ epochs, put, now, evict }: Watched) => {
    const at = now()
    epochs.buryPair(OBJECT, T)
    evict()
    put(now())
    put(at, { org: T })
  }
  it.each<[string, Blind, (h: Watched) => void, (number | string)[]]>([
    ["a move under an evicted mark hides the row", {}, moveUnder, []],
    [
      "a certain mark that stands excuses no other mark over the write",
      { buriedSince: never },
      ({ hide, epochs, put, now }) => {
        const at = now()
        hide()
        epochs.bury(keyId(OBJECT, K1))
        put(now())
        put(at)
      },
      ["title<buryNarrowed", "title<hideKeys"],
    ],
    [
      "a mark placed after the write is of no class",
      {},
      ({ epochs, put, now }) => {
        put(now())
        put(now())
        epochs.hide(keyId("Catalog.Other", K1))
        epochs.bury(keyId(OBJECT, K1))
      },
      ["title<buryNarrowed"],
    ],
    [
      "an evicted mark of the pair of the answer alone is of no class",
      { evictedSince: never },
      moveUnder,
      ["title<purgeScope"],
    ],
    [
      "an evicted mark of the pair the row had is of class 2",
      {},
      ({ epochs, put, now, evict }) => {
        const at = now()
        epochs.buryPair(OBJECT, S)
        evict()
        put(now())
        put(at)
      },
      [2],
    ],
    [
      "an evicted `hideKeys` is of class 2, a standing one of class 1",
      {},
      ({ hide, put, now, evict }) => {
        const at = now()
        hide()
        evict()
        put(now())
        const later = now()
        put(at)
        hide()
        put(now())
        put(later)
      },
      [1, 2],
    ],
    [
      "a lift excuses a lazy value only from the marks before it",
      {},
      ({ hide, epochs, put, now }) => {
        put(now(), { notes: "old" })
        hide()
        put(now())
        epochs.bury(keyId(OBJECT, K1))
      },
      [18, "notes<buryNarrowed", "title<buryNarrowed"],
    ],
  ])("%s", (_, blind, act, classes) => {
    const h = watched(blind)
    act(h)
    h.journal.check()
    const kinds = h.journal.violations
      .filter(({ field }) => field === "title" || field === "notes")
      .map((v) => {
        const found = classOf(v)
        return typeof found === "number" ? found : `${v.field}<${v.mark!.by}`
      })
    expect([...new Set(kinds)].sort()).toEqual(classes)
  })
})

/** The shared world that names the class of every violation it saw. */
async function world(...args: Parameters<typeof openWorld>) {
  const w = await openWorld(...args)
  let judged = 0
  return {
    ...w,
    /** The classes of the violations since the last call. */
    fired() {
      w.journal.check()
      const found = w.journal.violations.slice(judged)
      judged = w.journal.violations.length
      return classesOf(found)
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
      writeBackTo(w.rows, s, w.answer("late"), at)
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
      w.write((s) => writeBackTo(w.rows, s, w.answer("late"), at, true))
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

const evict: Place = (w) => w.evict()
/** The marks of the row itself: the author, the id, how it is placed. */
const OVER_ROW: Record<
  string,
  readonly [by: MarkAuthor, id: string, place: Place, evict?: Place]
> = {
  hideKeys: ["hideKeys", keyId(TASK, K1), hide],
  hideOwner: [
    "hideOwner",
    keyId(TASK, K1),
    (w) => w.epochs.hide(keyId(TASK, K1)),
  ],
  "an evicted mark of the key": [
    "purgeKeys",
    keyId(TASK, K1),
    purge({ keys: [K1] }),
    evict,
  ],
  "an evicted mark of the pair": [
    "purgeScope",
    pairId(TASK, S),
    purge({ scope: S }),
    evict,
  ],
}
/** The first snapshot, the mark of the pair T and its author. */
const OVER_PAIR: Record<
  string,
  readonly [first: RightsSnapshot, place: Place, by: MarkAuthor]
> = {
  "a buried pair": [BOTH, purge({ scope: T }), "purgeScope"],
  // Ті самі права новим знімком: звуження поховало б і пару S.
  "a denied pair": [scopes(S), (w) => w.rights(scopes(S)), "barrier"],
}

// Правило нижчої версії (рядок 29) стоїть на тому, що видиме значення живого
// запису не старше за позначку, яка його покриває (А.3).
describe("a live row under a mark of its own and a mark of the other pair", () => {
  const cases = Object.keys(OVER_ROW).flatMap((over) =>
    Object.keys(OVER_PAIR).flatMap((pair) =>
      ([4, 6] as const).map((version) => [over, pair, version] as const)
    )
  )
  it.each(cases)("%s, %s, an answer of version %i", async (over, pair, v) => {
    const [first, place, by] = OVER_PAIR[pair]!
    const [rowBy, id, placeOverRow, push] = OVER_ROW[over]!
    const w = await world(first)
    const put = (at: number, title: string, version: number, org = S) => {
      const row = { ...w.answer(title, { org }), version }
      return w.write((s) => {
        w.rows.drainTail()
        w.rows.put(s, row, at, true)
        return w.rows.drainTail()
      })
    }
    put(w.start(), "old", 5)
    const at = w.start()
    const none = w.journal.marks.length
    await placeOverRow(w)
    const own = w.journal.marks.slice(none).filter((m) => m.id === id)
    expect(own.map((m) => m.by)).toEqual([rowBy])
    await push?.(w)
    expect(own[0]!.held()).toBe(push === undefined)
    expect(w.epochs.evictedSince(id, at)).toBe(push !== undefined)
    const before = w.journal.marks.length
    await place(w)
    expect(w.journal.marks.slice(before).map((m) => m.by)).toEqual([by])
    put(w.start(), "new", 5)
    const absence = w.start()
    expect([w.shown(), w.fired()]).toEqual(["new", []])

    // Вища версія переїзд доводить і ховає; нижча — ні, та доки рядок 29
    // відкритий, `main` ховає й за неї. Хвіст один у кожному разі.
    const open = DIVERGENCES.some(({ n }) => n === 29)
    const tail = put(at, "late", v, T)
    const hides = v === 6 || open
    expect([w.shown(), stateOf(w.rows.get(K1)), tail]).toEqual(
      hides ? [undefined, "hidden", [K1]] : ["new", "live", [K1]]
    )
    expect(w.fired()).toEqual([])
    // Схованого рядка стара відповідь зі збереженої пари не вертає.
    if (w.shown() === undefined) put(at, "late", 5)
    expect(w.shown()).not.toBe("late")
    expect(w.fired()).toEqual([])

    // Доказ, старший за хвіст, ховає значення; показує його лише хвіст, а не
    // відповідь, що стартувала разом з доказом.
    w.write((s) => w.rows.remove(s, K1, absence))
    put(absence, "beside", 6)
    expect([w.shown(), w.fired()]).toEqual([undefined, []])
    put(w.start(), "tail", 7)
    expect([w.shown(), w.fired()]).toEqual(["tail", []])
    w.close()
  })
})

describe("the lines of a tabular section", () => {
  /** The pair of the header; the scope of the lines before the mark, late. */
  type Lines = {
    readonly header?: string
    readonly stored?: OwnerScope
    readonly late: OwnerScope
    /** The pair a newer read moves the header to. */
    readonly moves?: string
  }
  const unknown: Lines = { stored: "unknown", late: "unknown" }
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
    [
      "purgeScope",
      "the stored pair",
      { stored: S, late: S },
      purge({ scope: S }),
    ],
    [
      "purgeScope",
      "the pair of the header",
      // Шапка переїхала після позначки: ключа й пари рядків вона не покриває.
      { header: S, late: S, moves: T },
      purge({ scope: T }),
    ],
    [
      "purgeKeys",
      "the key",
      { header: S, stored: S, late: S },
      purge({ keys: [K1] }),
    ],
    // Той самий зріз і рядків у сховищі немає: прохід нічого не ставить.
    [
      "barrier",
      "the snapshot",
      { late: "unknown" },
      (w) => w.rights(scopes(S)),
    ],
  ])(
    "%s of %s",
    async (by, _, { header, stored, late, moves = header }, place) => {
      const w = await world(scopes(S))
      if (header) w.put(w.start(), "old", { org: header })
      if (stored) w.lines(w.start(), stored)
      expect(w.linesAt() !== undefined).toBe(stored !== undefined)
      const at = w.start()
      await place(w)
      const placed = w.journal.marks.filter((mark) => mark.at > at)
      expect(placed.map((mark) => mark.by)).toContain(by)
      // Мітка власника ТЧ шапки не покриває (А.3).
      const stays = by === "hideOwner" || moves !== header
      expect(w.shown()).toBe(stays ? "old" : undefined)
      if (moves) w.put(w.start(), "new", { org: moves })
      w.lines(at, late)
      expect(w.fired()).toEqual([])
      const fresh = w.start()
      w.lines(fresh, late)
      w.lines(at, late)
      expect([w.linesAt(), w.fired()]).toEqual([fresh, []])
      w.close()
    }
  )
})

describe("the stored lines of a header that moved", () => {
  it.each<[string, OwnerScope, boolean]>([
    ["of a known pair stay until the new pair is lost", S, true],
    ["of an unknown pair go with any pair", "unknown", false],
  ])("%s", async (_, scope, stays) => {
    const w = await world(scopes(S))
    w.put(w.start(), "old")
    const at = w.start()
    w.lines(at, scope)
    await purge({ scope: T })(w)
    w.put(w.start(), "new", { org: T })
    const kept = stays ? at : undefined
    expect([w.shown(), w.linesAt(), w.fired()]).toEqual(["new", kept, []])
    await purge({ scope: T })(w)
    expect([w.shown(), w.linesAt(), w.fired()]).toEqual([
      ...[undefined, undefined],
      [],
    ])
    w.close()
  })

  // Право на S рядки довело, коли їх читали; шапка в T його не заступає.
  it("go with the old pair, the header stays", async () => {
    const w = await world(BOTH)
    w.put(w.start(), "old")
    const at = w.start()
    w.lines(at, S)
    w.put(w.start(), "new", { org: T })
    expect([w.shown(), w.linesAt(), w.fired()]).toEqual(["new", at, []])
    await purge({ scope: S })(w)
    expect([w.shown(), w.linesAt(), w.fired()]).toEqual(["new", undefined, []])
    w.close()
  })

  // Старша версія власника робить їх застарілими: вимогу ставить
  // `subsets.ts::placeBehindHeader`, а не хвіст чи дія людини.
  it("are read again by the section view, with no new event", async () => {
    const w = await world(BOTH)
    w.fake.hold = ({ log }) => isSection(log)
    w.fake.insert(TASK, taskValues(1, { ref: K1 }))
    w.fake.setLines(TASK, K1, "lines", [{ ref: S, qty: 1, lineNumber: 1 }])
    const spec = { kind: "section", object: TASK, section: "lines" } as const
    const view = w.core.view({ ...spec, owner: K1 })
    watch(view)
    await settle()
    const deliver = async () => {
      w.fake.hold = undefined
      w.fake.deliverAll()
      await settle()
    }
    await deliver()
    const qty = () => view.getSnapshot().section?.lines.map((l) => l.values.qty)
    expect(qty()).toEqual([1])
    await purge({ scope: T })(w)
    await settle()
    w.fake.edit(TASK, K1, { org: T })
    w.fake.setLines(TASK, K1, "lines", [{ ref: S, qty: 2, lineNumber: 1 }])
    const before = w.fake.log.filter(isSection).length
    w.fake.hold = ({ log }) => isSection(log)
    // Шапку приносить лише новий список; вигляду ТЧ ніхто не просить.
    watch(w.core.view({ kind: "full", object: TASK }))
    await settle()
    expect([w.rows.get(K1)!.scope, qty(), w.fired()]).toEqual([T, [1], []])
    expect(w.fake.log.filter(isSection)).toHaveLength(before + 1)
    await deliver()
    expect([qty(), w.fired()]).toEqual([[2], []])
    // Перечитано раз: далі рядки чинні.
    expect(w.fake.log.filter(isSection)).toHaveLength(before + 1)
    w.close()
  })
})

// Знімає `hide` читання списку: ліниве значення лишилось від старшого.
divergentCell({
  divergence: 18,
  title: "`hideKeys`, then a list read without the lazy field",
  expected: seen({ values: { title: 20 } }),
  observe() {
    const { epochs, store, journal, hide, put } = watched()
    const until = advanceTo(epochs)
    put(until(10), { title: 10, notes: 10 })
    hide()
    put(until(20), { title: 20 })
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
      (w) => w.signals.fail({ kind: "auth", channel: CHANNEL }),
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
    // Утримане перечитування: рядок прибирає сама втрата, а не відповідь.
    if (!stays) w.fake.hold = (read) => read.object === TASK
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

  // Решта частин того самого запиту падає: інакше хвіст полагодив би рядок, хоч
  // би яку епоху мало саме це читання.
  it.each([
    ["the listener's read of its flush", "full", 100],
    ["the restarted first load", "card", undefined],
  ] as const)("a narrowing: %s starts after it", async (_, kind, limit) => {
    const w = await world(BOTH)
    w.fake.insert(TASK, taskValues(1, { ref: K1, title: "before" }))
    const loaded = kind === "full"
    const view = w.core.view(loaded ? { kind, object: TASK } : CARD)
    let states: (string | undefined)[] = []
    view.subscribe(() => {
      const state = view.getSnapshot().rows[0]?.state
      // Сторінку вікна читає лише слухач: інші вигляди її не просять.
      if (loaded && state === "hidden" && !states.includes(state))
        w.core.view({ kind: "window", object: TASK }).subscribe(() => {})
      states = [...states, state]
    })
    await settle()
    if (loaded) {
      w.fake.take().answer()
      await settle()
      expect(w.shown()).toBe("before")
      void w.core.revalidate(TASK, { visibleOnly: true })
      await settle()
    }
    const old = w.fake.take()
    const { clock } = w.fake
    w.fake.edit(TASK, K1, { title: "after" })
    await w.rights(NARROWED)
    old.answer(clock)
    await settle()
    expect([w.shown(), w.fired()]).toEqual([undefined, []])
    const own = w.fake.take(({ log: { query } }) =>
      loaded
        ? query !== undefined && "limit" in query && query.limit === limit
        : isCard({ query })
    )
    for (const other of [...w.fake.pending])
      other.fail({ code: "command.unavailable" })
    own.answer()
    await settle()
    expect([w.shown(), w.fired()]).toEqual(["after", []])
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
