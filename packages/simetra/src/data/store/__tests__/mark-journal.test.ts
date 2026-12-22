import { describe, expect, it } from "vitest"
import { catalogEntry } from "../../../model/runtime/__tests__/entries"
import { coreInternals } from "../core"
import { createEpochs, keyId, pairId, type PairBarrier } from "../epoch"
import type { RowEntry } from "../object-store"
import type { OwnerScope, SectionEntry } from "../section-store"
import type { Scope } from "../session"
import {
  DEFAULT_CORE_LIMITS,
  type Key,
  type SectionLine,
  type ServerRow,
  type Values,
} from "../types"
import { TASK, key, seed, settle, setup, watch } from "./core-support"
import {
  journalOf,
  journalOfCore,
  type MarkAuthor,
  type MarkJournal,
  type ObservedObject,
  type Violation,
} from "./mark-journal"
import { K1, OBJECT, S, T, harness, partial, row } from "./store-support"

/*
 * Самотест спостерігача. Сховище більшості кейсів — навмисно діряве: воно
 * пише будь-яку відповідь і не ховає нічого, тож порушення дає сам кейс, а не
 * вада `main`, яку закриє Б1. Епохи справжні.
 */

const scope: Scope = { assert() {} }
const LINES: readonly SectionLine[] = []

/** Stores that obey no mark: every answer is written, nothing is hidden. */
function leaky(limits: { tombstonesMax?: number } = {}) {
  const epochs = createEpochs({ ...DEFAULT_CORE_LIMITS, ...limits })
  const rows = new Map<Key, RowEntry>()
  const lines = new Map<Key, SectionEntry>()
  const write = (r: ServerRow) => {
    const e = rows.get(r.key)
    const values = {
      ...(e?.removed === undefined ? e?.row?.values : {}),
      ...r.values,
    }
    const next = e ?? entryOf()
    next.row = { ...r, values }
    next.scope = (values.org as string | undefined) ?? null
    delete next.stale.hidden
    delete next.removed
    rows.set(r.key, next)
  }
  const buryAll = (keys: readonly Key[]) => {
    for (const k of keys) epochs.bury(keyId(OBJECT, k))
    return []
  }
  const object: ObservedObject = {
    name: OBJECT,
    entry: catalogEntry(),
    rows: {
      get: (k) => rows.get(k),
      keys: () => rows.keys(),
      put: (_, r) => (write(r), "written"),
      writeBack: (_, r) => (write(r), "written"),
      restore: (_, init) => write(init.row!),
      hideKeys(_, keys) {
        for (const k of keys) epochs.hide(keyId(OBJECT, k))
        return []
      },
      purgeKeys: (_, keys) => buryAll(keys),
      purgeScope: (_, s) => (epochs.buryPair(OBJECT, s), []),
      remove: (_, k) => void buryAll([k]),
      disown: (_, k) => epochs.bury(keyId(OBJECT, k), epochs.next()),
    },
    sections: {
      get: (owner) => lines.get(owner),
      owners: () => [...lines.keys()],
      put(_, owner, _name, l, ownerVersion, versionEpoch, _at, ownerScope) {
        lines.set(owner, {
          lines: l,
          ownerVersion,
          versionEpoch,
          complete: true,
          scope: ownerScope,
        })
        return "written"
      },
      restore: (_, owner, _name, entry) => void lines.set(owner, entry),
      clearOwner: (_, owner) => void lines.delete(owner),
    },
  }
  const journal = journalOf(epochs, [object])
  return {
    epochs,
    rows,
    lines,
    journal,
    store: object.rows,
    sections: object.sections,
    put: (at: number, values: Values = {}) =>
      object.rows.put(scope, row(K1, 1, values), at, true),
    section: (at: number, s: OwnerScope, l = [...LINES]) =>
      object.sections.put(
        scope,
        K1,
        "lines",
        l,
        1,
        null,
        at,
        s,
        "owner-section"
      ),
  }
}
type Leaky = ReturnType<typeof leaky>

const barrier = (
  at: number,
  over: {
    denied?: readonly string[]
    windows?: ReadonlySet<string>
    guards?: boolean
  } = {}
): PairBarrier => {
  // Як у ядрі: і заборона, і виняток читають вікна в мить питання.
  const inWindow = (s: string | null) =>
    s !== null && over.windows?.has(s) === true
  return {
    appliedEpoch: at,
    denies: (_, s) =>
      !inWindow(s) && s !== null && over.denied?.includes(s) === true,
    exempts: inWindow,
    guards: () => over.guards ?? true,
  }
}

const judged = (journal: MarkJournal) => {
  journal.check()
  return journal.violations
}
/** The fields (or the section) older than a mark, with its author. */
const older = (found: readonly Violation[]) =>
  found.flatMap((v) =>
    v.kind === "older-than-mark"
      ? [`${v.field ?? v.section}<${v.mark!.by}`]
      : []
  )
const FIELDS = ["ref", "version", "org", "title"]
const all = (by: MarkAuthor) => FIELDS.map((f) => `${f}<${by}`)

/** Every author of a mark that covers the row K1 of the pair S. */
const COVERING: readonly [MarkAuthor, (l: Leaky) => void][] = [
  ["hideKeys", ({ store }) => store.hideKeys(scope, [K1])],
  ["purgeKeys", ({ store }) => store.purgeKeys(scope, [K1])],
  ["purgeScope", ({ store }) => store.purgeScope(scope, S)],
  ["remove", ({ store }) => store.remove(scope, K1, 0)],
  ["disown", ({ store }) => store.disown(scope, K1)],
  [
    "buryNarrowed",
    ({ epochs }) => epochs.bury(pairId(OBJECT, S), epochs.next()),
  ],
  ["buryObject", ({ epochs }) => epochs.buryObject(OBJECT, epochs.next())],
  [
    "barrier",
    ({ epochs }) => epochs.setBarrier(barrier(epochs.next(), { denied: [S] })),
  ],
]

describe("a visible value and the marks that cover its row", () => {
  it.each(COVERING)("%s over a shown row is a violation", (by, mark) => {
    const l = leaky()
    l.put(l.epochs.now())
    expect(judged(l.journal)).toEqual([])
    mark(l)
    expect(l.journal.marks).toMatchObject([{ by }])
    expect(older(judged(l.journal))).toEqual(all(by))
  })

  it.each(COVERING)("%s and a read started after it: none", (_, mark) => {
    const l = leaky()
    mark(l)
    l.put(l.epochs.now())
    expect(judged(l.journal)).toEqual([])
    expect(l.journal.counts.values).toBe(FIELDS.length)
  })

  it.each<[string, (l: Leaky) => void]>([
    ["another key", ({ store }) => store.hideKeys(scope, [key(9)])],
    ["another pair", ({ store }) => store.purgeScope(scope, T)],
    [
      "another object",
      ({ epochs }) => epochs.buryObject("Catalog.Other", epochs.next()),
    ],
    [
      "a pair the snapshot allows",
      ({ epochs }) =>
        epochs.setBarrier(barrier(epochs.next(), { denied: [T] })),
    ],
    // А.3: мітка власника ТЧ адресована рядкам ТЧ.
    ["the owner of its lines", ({ epochs }) => epochs.hide(keyId(OBJECT, K1))],
  ])("a mark of %s does not cover the row", (_, mark) => {
    const l = leaky()
    l.put(l.epochs.now())
    mark(l)
    expect(l.journal.marks).toHaveLength(1)
    expect(judged(l.journal)).toEqual([])
  })

  it("a hidden or `removed` row shows nothing", () => {
    const l = leaky()
    l.put(l.epochs.now())
    l.store.hideKeys(scope, [K1])
    l.rows.get(K1)!.stale.hidden = { epoch: l.epochs.now() }
    expect(judged(l.journal)).toEqual([])
    delete l.rows.get(K1)!.stale.hidden
    l.rows.get(K1)!.removed = { epoch: 1, divergent: false, id: 1, proof: 1 }
    expect(judged(l.journal)).toEqual([])
  })

  it.each([
    [true, DEFAULT_CORE_LIMITS.tombstonesMax],
    [false, 1],
  ])(
    "an older answer after a newer one: the facts name the mark, held: %s",
    (held, tombstonesMax) => {
      const l = leaky({ tombstonesMax })
      const started = l.epochs.now()
      l.store.hideKeys(scope, [K1])
      l.put(l.epochs.now())
      // Витісняє позначку K1 лише за межі в один запис.
      l.store.hideKeys(scope, [key(9)])
      l.put(started, { title: "old" })
      expect(older(judged(l.journal))).toEqual(all("hideKeys"))
      expect(l.journal.violations[0]!.source).toMatchObject({
        at: started,
        by: "put",
        write: {
          before: "live",
          under: [{ mark: { by: "hideKeys", id: keyId(OBJECT, K1) }, held }],
        },
      })
    }
  )

  it("a write-back is a source of the start of its attempt", () => {
    const l = leaky()
    const started = l.epochs.now()
    l.put(started)
    l.store.hideKeys(scope, [K1])
    l.rows.get(K1)!.stale.hidden = { epoch: l.epochs.now() }
    l.store.writeBack(scope, partial(K1, 2, { title: "own" }), started)
    judged(l.journal)
    expect(
      l.journal.violations.find((v) => v.field === "title")!.source
    ).toMatchObject({
      by: "writeBack",
      at: started,
      write: { before: "hidden" },
    })
  })
})

describe("the lazy value a read did not carry", () => {
  it("outlives the mark the read lifted, and the violation names the read", () => {
    const l = leaky()
    l.put(l.epochs.now(), { notes: "old" })
    l.store.hideKeys(scope, [K1])
    l.rows.get(K1)!.stale.hidden = { epoch: l.epochs.now() }
    const read = l.epochs.now()
    l.put(read)
    expect(older(judged(l.journal))).toEqual(["notes<hideKeys"])
    expect(l.journal.violations[0]!.lifted).toEqual({
      at: read,
      fields: FIELDS,
    })
  })

  /** Read in the pair S, then the header is read in the pair T. */
  function moved(before: (l: Leaky) => void = () => {}) {
    const l = leaky()
    l.put(l.epochs.now(), { notes: "from S" })
    before(l)
    l.put(l.epochs.next(), { org: T })
    return l
  }

  it("a later loss of the old pair does not cover it", () => {
    const l = moved()
    l.store.purgeScope(scope, S)
    expect(judged(l.journal)).toEqual([])
  })

  it("a mark of the new pair before the move does not cover it", () => {
    const l = moved(({ store }) => store.purgeScope(scope, T))
    expect(judged(l.journal)).toEqual([])
  })

  it("a mark of the old pair before the move covers it", () => {
    const l = moved(({ store }) => store.purgeScope(scope, S))
    expect(older(judged(l.journal))).toEqual(["notes<purgeScope"])
  })

  it("a mark of the key covers it after the move too", () => {
    const l = moved()
    l.store.hideKeys(scope, [K1])
    l.put(l.epochs.now(), { org: T })
    expect(older(judged(l.journal))).toEqual(["notes<hideKeys"])
  })

  it("a later loss of the new pair shows in the fields of the header", () => {
    const l = moved()
    l.store.purgeScope(scope, T)
    expect(older(judged(l.journal))).toEqual(all("purgeScope"))
  })
})

describe("a value without an observed read", () => {
  it("is a violation of every field", () => {
    const l = leaky()
    l.rows.set(K1, {
      ...entryOf(),
      row: row(K1, 1),
    })
    expect(judged(l.journal).map((v) => v.kind)).toEqual([
      "unobserved-write",
      ...FIELDS.map(() => "no-source"),
    ])
  })

  it("a row replaced outside the store methods is one", () => {
    const l = leaky()
    l.put(l.epochs.now())
    const e = l.rows.get(K1)!
    e.row = { ...e.row!, values: { ...e.row!.values, title: "forged" } }
    expect(judged(l.journal)).toMatchObject([{ kind: "unobserved-write" }])
  })

  it("a replacement is seen through the write that follows it", () => {
    const l = leaky()
    l.put(l.epochs.now())
    const e = l.rows.get(K1)!
    e.row = { ...e.row!, values: { ...e.row!.values, title: "forged" } }
    l.store.put(scope, partial(K1, 2), l.epochs.now(), false)
    expect(judged(l.journal)).toMatchObject([{ kind: "unobserved-write" }])
  })

  it("the epoch switch re-creates the row with the same values: none", () => {
    const h = harness()
    const journal = journalOf(h.session.epochs, [observed(h)])
    h.write((s) => {
      h.session.acceptEpoch("a", h.now())
      h.store.put(s, row(K1, 1), h.now(), true)
    })
    const before = h.store.get(K1)!.row
    h.write(() => h.session.acceptEpoch("b", h.now()))
    expect(h.store.get(K1)!.row).not.toBe(before)
    expect(judged(journal)).toEqual([])
    expect(journal.counts.values).toBeGreaterThan(0)
  })

  it("a hydrated value is judged by the marks after the hydration only", () => {
    const l = leaky()
    l.store.purgeScope(scope, S)
    l.store.restore(
      scope,
      {
        key: K1,
        state: "row",
        row: row(K1, 1),
        scope: S,
        version: 1,
        versionEpoch: null,
        lazyVersions: new Map(),
        lazyIn: new Map(),
        stale: false,
      },
      l.epochs.next()
    )
    expect(judged(l.journal)).toEqual([])
    l.store.hideKeys(scope, [K1])
    expect(older(judged(l.journal))).toEqual(all("hideKeys"))
  })
})

describe("the window of the root-create exception", () => {
  /** A row of the pair S, read at `started`, under barriers of its window. */
  const cases = () => {
    const open = new Set<string>()
    const l = leaky()
    const place = () =>
      l.epochs.setBarrier(
        barrier(l.epochs.next(), { denied: [S], windows: open })
      )
    return { l, open, place }
  }

  it("a barrier placed in the window does not cover the pair, also after it", () => {
    const { l, open, place } = cases()
    place()
    open.add(S)
    l.put(l.epochs.now())
    place()
    expect(judged(l.journal)).toEqual([])
    open.delete(S)
    expect(judged(l.journal)).toEqual([])
    expect(l.journal.windows).toMatchObject([{ scope: S }])
    expect(l.journal.windows[0]!.closed).toBeDefined()
  })

  it("a value accepted in the window is not covered by a mark before it", () => {
    const { l, open, place } = cases()
    const started = l.epochs.now()
    place()
    l.epochs.buryObject(OBJECT, l.epochs.now())
    open.add(S)
    l.put(started)
    open.delete(S)
    expect(judged(l.journal)).toEqual([])
  })

  it("the barrier of the lift judges the pair as usual", () => {
    const { l, open, place } = cases()
    place()
    open.add(S)
    l.put(l.epochs.now())
    open.delete(S)
    place()
    expect(older(judged(l.journal))).toEqual(all("barrier"))
  })

  it("a value accepted before the window is covered", () => {
    const { l, open, place } = cases()
    const started = l.epochs.now()
    place()
    l.put(started)
    open.add(S)
    judged(l.journal)
    open.delete(S)
    expect(older(judged(l.journal))).toEqual(all("barrier"))
  })

  it("the window excuses barriers and object burials, not a mark of the pair", () => {
    const { l, open, place } = cases()
    place()
    open.add(S)
    l.put(l.epochs.now())
    l.store.purgeScope(scope, S)
    expect(older(judged(l.journal))).toEqual(all("purgeScope"))
  })
})

describe("the lines of a tabular section", () => {
  it.each<
    [string, OwnerScope, string | undefined, (l: Leaky) => void, MarkAuthor]
  >([
    [
      "the key of the owner",
      S,
      S,
      ({ store }) => store.hideKeys(scope, [K1]),
      "hideKeys",
    ],
    [
      "the owner of lines with unknown scope",
      "unknown",
      S,
      ({ epochs }) => epochs.hide(keyId(OBJECT, K1)),
      "hideOwner",
    ],
    [
      "the stored pair",
      S,
      undefined,
      ({ store }) => store.purgeScope(scope, S),
      "purgeScope",
    ],
    [
      "the pair of the header now",
      S,
      T,
      ({ store }) => store.purgeScope(scope, T),
      "purgeScope",
    ],
    [
      "any pair of the object, the scope unknown",
      "unknown",
      undefined,
      ({ store }) => store.purgeScope(scope, T),
      "purgeScope",
    ],
    [
      "the object, the scope unknown",
      "unknown",
      undefined,
      ({ epochs }) => epochs.buryObject(OBJECT, epochs.next()),
      "buryObject",
    ],
    [
      "a guarding barrier, the scope unknown",
      "unknown",
      undefined,
      ({ epochs }) => epochs.setBarrier(barrier(epochs.next())),
      "barrier",
    ],
    [
      "a barrier that denies the stored pair",
      S,
      undefined,
      ({ epochs }) =>
        epochs.setBarrier(barrier(epochs.next(), { denied: [S] })),
      "barrier",
    ],
  ])("are covered by a mark of %s", (_, stored, header, mark, by) => {
    const l = leaky()
    l.section(l.epochs.now(), stored)
    if (header !== undefined) l.put(100, { org: header })
    expect(judged(l.journal)).toEqual([])
    mark(l)
    expect(older(judged(l.journal))).toEqual([`lines<${by}`])
  })

  it.each<[string, OwnerScope, (l: Leaky) => void]>([
    [
      "another pair, the scope known",
      S,
      ({ store }) => store.purgeScope(scope, T),
    ],
    [
      "a barrier that does not guard the object",
      "unknown",
      ({ epochs }) =>
        epochs.setBarrier(barrier(epochs.next(), { guards: false })),
    ],
    [
      "a pair of another object",
      "unknown",
      ({ epochs }) => epochs.buryPair("Catalog.Other", S),
    ],
  ])("are not covered by %s", (_, stored, mark) => {
    const l = leaky()
    l.section(l.epochs.now(), stored)
    mark(l)
    expect(judged(l.journal)).toEqual([])
    expect(l.journal.counts.lines).toBe(1)
  })

  it("keep their source when the entry is re-created", () => {
    const l = leaky()
    l.section(l.epochs.now(), S)
    l.lines.set(K1, { ...l.lines.get(K1)!, complete: false })
    expect(judged(l.journal)).toEqual([])
  })

  it.each<[string, (l: Leaky) => void]>([
    [
      "replaced outside the store methods",
      ({ lines }) => {
        lines.set(K1, { ...lines.get(K1)!, lines: [...LINES] })
      },
    ],
    [
      "back after `clearOwner` without a read",
      ({ lines, sections }) => {
        const kept = lines.get(K1)!
        sections.clearOwner(scope, K1)
        lines.set(K1, kept)
      },
    ],
  ])("%s have no source", (_, forge) => {
    const l = leaky()
    l.section(l.epochs.now(), S)
    forge(l)
    expect(judged(l.journal)).toMatchObject([
      { kind: "no-source", section: "lines" },
    ])
  })
})

describe("the journal over a real core", () => {
  /** A shown card of the task 1 and the journal that saw its read. */
  async function shown() {
    const h = setup()
    const journal = journalOfCore(h.core)
    seed(h.fake, 1, 1)
    watch(h.core.view({ kind: "card", object: TASK, key: key(1) }))
    await settle()
    const { epochs, objects } = coreInternals(h.core)
    const { rows } = objects.get(TASK)!
    expect(rows.get(key(1))?.row?.values.title).toBe("t1")
    expect(journal.violations).toEqual([])
    return { ...h, epochs, rows, journal }
  }
  type Shown = Awaited<ReturnType<typeof shown>>

  /** The next synchronous `commit` takes the row away, whatever leaked. */
  const repair = ({ core, rows }: Shown) => {
    core.commit((w) => w.purge(TASK, { keys: [key(1)] }), core.token())
    expect(rows.get(key(1))).toBeUndefined()
  }

  // Виробнича мутація М5 («`hideKeys` не ховає значення») червонить саме цей
  // тест: прибраний наступним `commit` витік видно лише з суду між ними.
  it("hide, then purge in the next synchronous commit: no violation", async () => {
    const h = await shown()
    const checks = h.journal.counts.checks
    h.core.commit((w) => w.hide(TASK, [key(1)]), h.core.token())
    expect(h.journal.counts.checks).toBe(checks + 1)
    expect(h.journal.marks).toMatchObject([
      { by: "hideKeys", id: keyId(TASK, key(1)) },
    ])
    repair(h)
    expect(h.journal.violations).toEqual([])
  })

  it("a leak the next synchronous commit repaired is seen", async () => {
    const h = await shown()
    h.epochs.bury(keyId(TASK, key(1)))
    h.core.commit(() => {}, h.core.token())
    repair(h)
    expect(new Set(h.journal.violations.map((v) => v.kind))).toEqual(
      new Set(["older-than-mark"])
    )
    expect(h.journal.violations.map((v) => v.field)).toContain("title")
  })

  it("a mark outside a commit is judged by the microtask", async () => {
    const h = await shown()
    h.epochs.bury(keyId(TASK, key(1)))
    expect(h.journal.violations).toEqual([])
    await settle()
    expect(h.journal.violations.map((v) => v.field)).toContain("title")
  })
})

const observed = (h: ReturnType<typeof harness>): ObservedObject => ({
  name: OBJECT,
  entry: catalogEntry(),
  rows: h.store,
  sections: h.sections,
})

const entryOf = (): RowEntry => ({
  row: undefined,
  scope: S,
  version: 1,
  versionEpoch: null,
  writtenEpoch: 0,
  owners: 1,
  lazyVersions: new Map(),
  lazyEpochs: new Map(),
  stale: {},
})
