import { beforeEach, describe, expect, it } from "vitest"
import { catalogEntry } from "../../../model/runtime/__tests__/entries"
import { coreInternals } from "../core"
import { keyId } from "../epoch"
import type { OwnerScope } from "../section-store"
import type { Values } from "../types"
import { TASK, key, seed, settle, setup, watch } from "./core-support"
import {
  expectClean,
  journalOf,
  journalOfCore,
  type MarkJournal,
} from "./mark-journal"
import { K1, OBJECT, S, T, harness, partial, row } from "./store-support"
import { writeBackTo } from "./verdict-oracle"

const U = key(77)
const V = "e".repeat(64)

/**
 * Справжні сховища, чиї епохи не знають жодної позначки: пишуть будь-яку
 * відповідь, тож порушення дає сам кейс, а не вада `main`, яку закриє Б1.
 */
function leaky(tombstonesMax = 1000) {
  const h = harness({ limits: { tombstonesMax } })
  const { session, store, sections, write, now } = h
  const { epochs } = session
  const windows = new Set<string | null>()
  // Повз журнал: так рядки ТЧ з'являються без читання.
  const { restore: forgeLines } = sections
  const journal = journalOf(epochs, [
    { name: OBJECT, entry: catalogEntry(), rows: store, sections },
  ])
  const never = () => false
  const none = () => undefined
  const blind = {
    ...{ buriedSince: never, evictedSince: never, hiddenSince: never },
    ...{ tombstoneAt: none, hiddenMarkAt: none, denied: never },
  }
  Object.assign(epochs, { ...blind, lastPairBurial: () => 0 })
  const answer = (values: Values) =>
    Object.assign(row(K1, 1, values), { versionEpoch: V })
  write(() => session.acceptEpoch(V, now()))
  return {
    ...h,
    epochs,
    windows,
    journal,
    forgeLines,
    entry: () => store.get(K1)!,
    put: (values: Values = {}, at = now()) =>
      write((scope) => store.put(scope, answer(values), at, true)),
    writeBack: (at: number) =>
      write((scope) => {
        store.own(scope, K1)
        return writeBackTo(store, scope, answer({}), at)
      }),
    section: (stored: OwnerScope, at = now()) =>
      write((scope) => {
        const version = [1, V, at, stored] as const
        sections.put(scope, K1, "lines", [], ...version, "owner-section")
      }),
    /** Marks the key; the row stays shown unless it is `hidden`. */
    hide(k = K1, hidden = false) {
      write((scope) => store.hideKeys(scope, [k]))
      const e = store.get(k)
      if (!hidden) delete e?.stale.hidden
      // Той самий час `hide`, що й мітка `epochs`: сліпе сховище не знає обох.
      delete e?.hiddenAt
    },
    purge: (scope: string) => epochs.buryPair(OBJECT, scope),
    buryObject: (name = OBJECT) => epochs.buryObject(name, epochs.next()),
    // Як у ядрі: і заборона, і виняток читають вікна в мить питання.
    barrier: (denied?: string, guarded = true) =>
      epochs.setBarrier({
        appliedEpoch: epochs.next(),
        denies: (_, s) => s === denied && !windows.has(s),
        exempts: (s) => windows.has(s),
        guards: () => guarded,
      }),
  }
}
let on: ReturnType<typeof leaky>
beforeEach(() => void (on = leaky()))

/** What the journal found: the field and the author of the mark over it. */
const found = (journal: MarkJournal) => {
  journal.check()
  return journal.violations.map((v) => `${v.field}<${v.mark?.by ?? "no read"}`)
}
const all = (by: string) =>
  ["ref", "version", "org", "title"].map((field) => `${field}<${by}`)

describe("a visible value and the marks that cover its row", () => {
  it.each<[string, () => void]>([
    ["hideKeys", () => on.hide()],
    ["purgeScope", () => on.purge(S)],
    ["buryObject", () => on.buryObject()],
    ["barrier", () => on.barrier(S)],
  ])("%s covers it, but not the read started after the mark", (by, mark) => {
    on.put()
    mark()
    expect(found(on.journal)).toEqual(all(by))
    expect(() => expectClean(on.journal)).toThrow("to deeply equal []")
    on = leaky()
    mark()
    expect(() => expectClean(on.journal)).toThrow("no value was judged")
    on.put()
    expectClean(on.journal)
    expect(on.journal.counts.met).toBeGreaterThan(0)
  })

  it("a mark of something else does not cover it", () => {
    on.put()
    on.hide(U)
    on.purge(T)
    on.buryObject("Catalog.Other")
    on.barrier(T)
    // А.3: мітка власника ТЧ адресована рядкам ТЧ.
    on.epochs.hide(keyId(OBJECT, K1))
    expectClean(on.journal)
    expect(on.journal.counts.met).toBe(0)
  })

  it("a rejected answer does not renew the source", () => {
    on.put()
    on.purge(S)
    const older = { ...row(K1, 1), version: 0, versionEpoch: V }
    const put = on.write((s) => on.store.put(s, older, on.now(), true))
    expect(put).toBe("rejected")
    expect(found(on.journal)).toEqual(all("purgeScope"))
  })

  it.each([
    [true, undefined],
    [false, 1],
  ])("the write names every mark over it, held: %s", (held, limit) => {
    on = leaky(limit)
    on.purge(S)
    const at = on.now()
    on.hide()
    on.purge(S)
    on.put()
    // Витісняють обидві позначки лише за межі в один запис.
    on.hide(U)
    on.purge(T)
    on.writeBack(at)
    on.journal.check()
    const marks = [{ by: "hideKeys" }, { by: "purgeScope" }]
    const under = marks.map((mark) => ({ mark, held }))
    const source = { at, by: "writeBack", before: "live", under }
    expect(on.journal.violations[0]!.source).toMatchObject(source)
  })

  it("a hidden row shows nothing; the write that lifts it is named", () => {
    on.put({ notes: "old" })
    const started = on.epochs.next()
    on.hide(K1, true)
    expect(found(on.journal)).toEqual([])
    // Стара відповідь лишає рядок схованим, тож позначки вона не зняла.
    on.put({}, started)
    delete on.entry().stale.hidden
    expect(found(on.journal)).toContain("notes<hideKeys")
    const { source } = on.journal.violations.at(-1)!
    expect(source!.outlived).toBeUndefined()
    on.hide(K1, true)
    on.put()
    expect(source!.outlived).toMatchObject({ at: on.now() })
  })

  it("a lift that carried the field, but did not bring it, is not named", () => {
    on.put({ notes: "old" })
    on.hide(K1, true)
    // Сховище взяло інше значення, ніж несла відповідь: гетер дає щоразу нове.
    const answer = Object.assign(row(K1, 1), { versionEpoch: V })
    const notes = { enumerable: true, get: () => ({}) }
    Object.defineProperty(answer.values, "notes", notes)
    on.write((s) => on.store.put(s, answer, on.now(), true))
    expect(found(on.journal)).toEqual(["notes<hideKeys"])
    expect(on.journal.violations[0]!.source!.outlived).toBeUndefined()
  })
})

describe("the lazy value that outlived a move", () => {
  it("is covered by a mark of its pair placed before the move landed", () => {
    on.put({ notes: "from S" })
    const started = on.epochs.next()
    on.purge(S)
    on.put({ org: T }, started)
    expect(found(on.journal)).toEqual(["notes<purgeScope"])
  })

  it("is covered by a mark of the key after the move too", () => {
    on.put({ notes: "from S" })
    on.put({ org: T })
    on.hide()
    on.put({ org: T })
    expect(found(on.journal)).toEqual(["notes<hideKeys"])
  })

  it("is not covered by a later loss of its pair, nor by the new pair", () => {
    on.put({ notes: "from S" })
    on.purge(T)
    on.put({ org: T })
    on.purge(S)
    expectClean(on.journal)
    on.put({ org: U })
    expectClean(on.journal)
  })
})

describe("a value without an observed read", () => {
  it("is a violation, also under the write that follows it", () => {
    on.put()
    on.entry().row = { ...on.entry().row!, values: { title: "forged" } }
    on.write((scope) => on.store.put(scope, partial(K1, 2), on.now(), false))
    expect(found(on.journal)).toEqual(["title<no read"])
  })

  it("the epoch switch re-creates the row with the same values: none", () => {
    on.put()
    const { row: before } = on.entry()
    on.write(() => on.session.acceptEpoch("f".repeat(64), on.now()))
    expect(on.entry().row).not.toBe(before)
    // Порушень немає: до лічильника позначок доходить лише чистий журнал.
    expect(() => expectClean(on.journal)).toThrow("no mark was placed")
  })

  it("the hydration is a source newer than every mark that stands", () => {
    on.put()
    on.section(S)
    const lines = on.sections.get(K1, "lines")!
    const more = { state: "row", stale: false, key: K1 } as const
    const init = { ...on.entry(), ...more, lazyIn: new Map() }
    on.purge(S)
    on.write((scope) => {
      on.store.restore(scope, init, on.now())
      on.sections.restore(scope, K1, "lines", lines)
    })
    expectClean(on.journal)
    on.hide()
    expect(found(on.journal)).toEqual([...all("hideKeys"), "lines<hideKeys"])
  })
})

describe("the window of the root-create exception", () => {
  const open = () => {
    on.barrier(S)
    on.windows.add(S)
  }

  it("excuses a barrier and a buried object, also later, but no mark of the pair", () => {
    open()
    on.put()
    on.barrier(S)
    on.buryObject()
    on.windows.clear()
    expectClean(on.journal)
    on.windows.add(S)
    on.purge(S)
    expect(found(on.journal)).toEqual(all("purgeScope"))
  })

  it("excuses a value accepted in it from the marks before it", () => {
    const started = on.now()
    open()
    on.put({}, started)
    on.windows.clear()
    expectClean(on.journal)
  })

  it("does not excuse a value accepted before it from a mark before it", () => {
    on.barrier()
    on.put()
    on.buryObject()
    on.windows.add(S)
    on.purge(T)
    expect(found(on.journal)).toEqual(all("buryObject"))
  })

  it("does not excuse the pair from the barrier of its lift", () => {
    open()
    on.put()
    on.windows.clear()
    on.barrier(S)
    expect(found(on.journal)).toEqual(all("barrier"))
  })
})

describe("the lines of a tabular section", () => {
  it.each<[string, OwnerScope, string, () => void]>([
    ["the owner", S, "hideOwner", () => on.epochs.hide(keyId(OBJECT, K1))],
    ["the stored pair", S, "purgeScope", () => on.purge(S)],
    ["the pair of the header", S, "purgeScope", () => on.purge(T)],
    ["any pair", "unknown", "purgeScope", () => on.purge(U)],
    ["the object", "unknown", "buryObject", () => on.buryObject()],
    ["a guarding barrier", "unknown", "barrier", () => on.barrier()],
  ])("are covered by a mark of %s (scope: %s)", (_, stored, by, mark) => {
    on.section(stored)
    // Шапка новіша за позначку: порушення дають лише рядки ТЧ.
    on.put({ org: T }, 100)
    mark()
    expect(found(on.journal)).toEqual([`lines<${by}`])
  })

  it.each<[string, OwnerScope, boolean, string[]]>([
    ["stored before it are not covered", S, false, []],
    ["that came after it are", S, true, ["lines<purgeScope"]],
    ["with unknown scope are", "unknown", false, ["lines<purgeScope"]],
  ])("a mark before the header moved: lines %s", (_, scope, late, marks) => {
    on.put()
    const read = on.now()
    if (!late) on.section(scope)
    on.purge(T)
    on.put({ org: T })
    if (late) on.section(scope, read)
    expect(found(on.journal)).toEqual(marks)
    // Втрата пари після переїзду покриває рядки за будь-якого порядку.
    on.purge(T)
    expect(found(on.journal)).toContain("lines<purgeScope")
  })

  it("with unknown scope are not covered by marks of other objects", () => {
    on.section("unknown")
    on.barrier(undefined, false)
    on.epochs.buryPair("Catalog.Other", S)
    expect(found(on.journal)).toEqual([])
    expect(on.journal.counts.lines).toBe(1)
  })

  it("keep the source of a re-created entry, but not after `clearOwner`", () => {
    on.section(S)
    const kept = on.sections.get(K1, "lines")!
    const forge = () =>
      on.write((scope) => on.forgeLines(scope, K1, "lines", kept))
    forge()
    expect(on.sections.get(K1, "lines")).not.toBe(kept)
    expect(found(on.journal)).toEqual([])
    on.write((scope) => on.sections.clearOwner(scope, K1))
    forge()
    expect(found(on.journal)).toEqual(["lines<no read"])
  })
})

describe("the journal over a real core", () => {
  /** A shown card, its journal, and the `commit` that takes the row away. */
  async function shown() {
    const { core, fake } = setup()
    const journal = journalOfCore(core)
    seed(fake, 1, 1)
    watch(core.view({ kind: "card", object: TASK, key: key(1) }))
    await settle()
    const { epochs, objects } = coreInternals(core)
    const { rows } = objects.get(TASK)!
    expect(rows.get(key(1))?.row?.values.title).toBe("t1")
    const repair = () => {
      core.commit((w) => w.purge(TASK, { keys: [key(1)] }), core.token())
      expect(rows.get(key(1))).toBeUndefined()
    }
    const leak = () => epochs.bury(keyId(TASK, key(1)))
    return { core, journal, repair, leak }
  }

  // Мутація М5 («`hideKeys` не ховає») червонить саме його: далі рядка вже нема.
  it("hide, then purge in the next synchronous commit: none", async () => {
    const { core, journal, repair } = await shown()
    core.commit((w) => w.hide(TASK, [key(1)]), core.token())
    expect(journal.marks).toMatchObject([{ by: "hideKeys" }])
    repair()
    expectClean(journal)
  })

  it("a leak the next synchronous commit repaired is seen", async () => {
    const { core, journal, repair, leak } = await shown()
    leak()
    core.commit(() => {}, core.token())
    repair()
    expect(found(journal)).toContain("title<buryNarrowed")
  })

  it("a mark outside a commit is judged by the microtask", async () => {
    const { journal, leak } = await shown()
    leak()
    await settle()
    expect(journal.violations).not.toEqual([])
  })
})
