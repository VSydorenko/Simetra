import { beforeEach, describe, expect, it } from "vitest"
import type { DefectFlag } from "../defects"
import { createEpochs, keyId, pairId, type Epochs } from "../epoch"
import type { RowEntry } from "../object-store"
import { createVerdict, type JudgedScope, type StoreVerdict } from "../verdict"
import { K1, OBJECT, S, T, harness, row } from "./store-support"

/*
 * Запит позначок, види суду та зняття позначок окремо від сховищ: тут кожна позначка стоїть
 * сама. Таблицю А.2 на справжніх сховищах судить `verdict-oracle.test.ts`.
 */

const KEY = keyId(OBJECT, K1)
const PAIR = pairId(OBJECT, S)

let epochs: Epochs
let verdict: StoreVerdict
/** The epoch of the read; every mark of a case is placed after it. */
let read: number

function open(tombstonesMax = 100) {
  epochs = createEpochs({ seenMax: 100, tombstonesMax, horizonBuckets: 64 })
  verdict = createVerdict(epochs)
  read = epochs.next()
}
beforeEach(() => open())

const marks = (
  incoming: JudgedScope,
  stored?: Pick<RowEntry, "scope" | "hiddenAt">,
  at = read
) => verdict.marks(OBJECT, K1, stored, incoming, at)

const deny = (denied: string, exempt?: string) =>
  epochs.setBarrier({
    appliedEpoch: epochs.next(),
    denies: (_, scope) => scope === denied && scope !== exempt,
    exempts: (scope) => scope === exempt,
    guards: () => true,
  })

/** Evicts every tombstone placed before it. */
function evict() {
  epochs.bury(pairId("Catalog.Other", S))
}

const mark = (kind: string, role: string, epoch?: number) => ({
  kind,
  role,
  epoch,
})

describe("marks", () => {
  it.each<[string, () => void, ReturnType<typeof mark>[]]>([
    [
      "a tombstone of the key",
      () => epochs.bury(KEY),
      [mark("certain", "key", 2)],
    ],
    ["a hide of the key", () => epochs.hide(KEY), [mark("hide", "key", 2)]],
    [
      "a buried pair",
      () => epochs.buryPair(OBJECT, S),
      [mark("certain", "incoming", 2)],
    ],
    // Надгробка бар'єр і поховання об'єкта не пишуть: своєї епохи в них немає.
    [
      "a buried object",
      () => epochs.buryObject(OBJECT, epochs.next()),
      [mark("certain", "incoming")],
    ],
    [
      "a pair the new snapshot denies",
      () => deny(S),
      [mark("denied", "incoming"), mark("certain", "incoming")],
    ],
  ])("%s, newer than the read only", (_, place, expected) => {
    place()
    expect(marks(S)).toEqual(expected)
    // Читання після позначки бачить лише заборону: вона діє за будь-якого R.
    const later = expected.filter(({ kind }) => kind === "denied")
    expect(marks(S, undefined, epochs.now())).toEqual(later)
  })

  it.each([
    ["the key", KEY, "key"],
    ["the pair", PAIR, "incoming"],
  ])("an evicted mark of %s is a horizon", (_, id, role) => {
    open(1)
    epochs.bury(id)
    evict()
    expect(epochs.tombstoneAt(id)).toBeUndefined()
    expect(marks(S)).toEqual([mark("horizon", role)])
  })

  it("the hide mark is the one of the epochs or of the entry", () => {
    const hiddenAt = epochs.next()
    const stored = { scope: S, hiddenAt }
    expect(marks(S, stored)).toEqual([mark("hide", "key", hiddenAt)])
    expect(marks(S, stored, hiddenAt)).toEqual([])
    const at = epochs.hide(KEY)
    expect(marks(S, stored)).toEqual([mark("hide", "key", at)])
  })

  it("asks the stored pair and the incoming one, the same pair once", () => {
    epochs.buryPair(OBJECT, S)
    epochs.buryPair(OBJECT, T)
    const stored = mark("certain", "stored", 2)
    expect(marks(S, { scope: S })).toEqual([stored])
    expect(marks(undefined, { scope: S })).toEqual([stored])
    expect(marks(T, { scope: S })).toEqual([
      stored,
      mark("certain", "incoming", 3),
    ])
  })

  it("an unknown pair asks the last burial of any pair, no pair asks none", () => {
    epochs.buryPair(OBJECT, T)
    expect(marks("unknown")).toEqual([mark("certain", "incoming", 2)])
    expect(marks("unknown", undefined, 2)).toEqual([])
    expect(marks(undefined)).toEqual([])
    // `null` — відома пара об'єкта без колонки скоупу, а не «будь-яка».
    expect(marks(null)).toEqual([])
    epochs.buryPair(OBJECT, null)
    expect(marks(null)).toEqual([mark("certain", "incoming", 3)])
  })

  it("the window of a root-create exception denies nothing", () => {
    deny(S, S)
    expect(epochs.denied(PAIR)).toBe(false)
    expect(marks(S)).toEqual([])
  })

  it("a denial names a pair, never a key", () => {
    deny(S)
    expect([epochs.denied(PAIR), epochs.denied(KEY)]).toEqual([true, false])
  })

  it("no mark creates nothing: the same frozen answers", () => {
    expect(marks(S)).toBe(marks(T))
    expect(Object.isFrozen(marks(S))).toBe(true)
    expect(judge(S)).toBe(judge(T))
  })
})

const judge = (scope: JudgedScope, entry?: RowEntry, at = read) =>
  verdict.judge("section", { object: OBJECT, key: K1, scope }, at, entry)
const refused = (reason: string) => ({ act: "reject", reason })

describe("the lines of a tabular section", () => {
  it("a certain mark names the reason before a hide", () => {
    epochs.hide(KEY)
    expect(judge(S)).toEqual(refused("unproven"))
    epochs.buryPair(OBJECT, S)
    expect(judge(S)).toEqual(refused("buried"))
  })

  it("a denied pair refuses a read of any age", () => {
    epochs.buryPair(OBJECT, S)
    deny(S)
    expect(judge(S)).toEqual(refused("denied"))
    expect(judge(S, undefined, epochs.now())).toEqual(refused("denied"))
    // Заборона сильніша за горизонт: він лише каже, що позначка могла бути.
    open(1)
    deny(S)
    const later = epochs.now()
    epochs.bury(PAIR)
    evict()
    expect(judge(S, undefined, later)).toEqual(refused("denied"))
  })

  it("an unknown pair asks the denial of the header of the same answer, and only that", () => {
    const lines = (header?: string | null) => {
      const at = { object: OBJECT, key: K1, scope: "unknown", header } as const
      return verdict.judge("section", at, epochs.now())
    }
    deny(T)
    expect(lines()).toEqual({ act: "write" })
    expect(lines(S)).toEqual({ act: "write" })
    expect(lines(T)).toEqual(refused("denied"))
  })

  it("the denial of one pair does not name the burial of the other", () => {
    const { store, write, now } = harness()
    write((s) => store.put(s, row(K1, 1), now(), true))
    epochs.buryPair(OBJECT, S)
    deny(T)
    const later = epochs.now()
    expect(judge(T, store.get(K1))).toEqual(refused("buried"))
    epochs.buryPair(OBJECT, S)
    expect(judge(T, store.get(K1), later)).toEqual(refused("buried"))
  })

  it("a hidden header refuses an older read, a removed one any", () => {
    const { store, write, now } = harness()
    write((s) => store.put(s, row(K1, 1), now(), true))
    const entry = store.get(K1)!
    expect(judge(S, entry)).toEqual({ act: "write" })
    entry.stale.hidden = { epoch: 9 }
    expect(judge(S, entry, 8)).toEqual(refused("slot"))
    expect(judge(S, entry, 9)).toEqual({ act: "write" })
    delete entry.stale.hidden
    entry.removed = { epoch: 9, proof: 9, divergent: false, id: 1 }
    expect(judge(S, entry, 100)).toEqual(refused("slot"))
  })
})

/** A stored row of S without a mark of its own. */
const live = () => {
  const { store, write, now } = harness()
  write((s) => store.put(s, row(K1, 1), now(), true))
  return store.get(K1)!
}

/** The same row hidden or `removed` at epoch 9, or not stored. */
const hiddenAt9 = () => {
  const entry = live()
  entry.stale.hidden = { epoch: 9 }
  return entry
}
const removedAt9 = () => {
  const entry = live()
  entry.removed = { epoch: 9, proof: 9, divergent: false, id: 1 }
  return entry
}
const none = () => undefined

// Таблицю А.2 судить `verdict-oracle.test.ts`; тут — порядок доказів за двох
// позначок і те, чого клітинка не бачить: `since` та `renews`.
describe("the row of a read", () => {
  const readRow = (
    scope: JudgedScope,
    entry?: RowEntry,
    at = read,
    older = false
  ) =>
    verdict.judge("read", { object: OBJECT, key: K1, scope, older }, at, entry)
  const written = { act: "write" }
  const hides = (reason: string) => ({ act: "hide", reason })
  const renewed = (reason: string) => ({ ...refused(reason), renews: true })
  const both = () => {
    epochs.bury(KEY)
    deny(T)
  }

  it.each<[string, () => void, () => RowEntry | undefined, object]>([
    [
      "no entry, the key over a denied pair",
      both,
      none,
      { ...refused("buried"), since: 2 },
    ],
    [
      "no entry, a denied pair over a hide",
      () => {
        epochs.hide(KEY)
        deny(T)
      },
      none,
      refused("denied"),
    ],
    [
      "a slot of any age, the key over a denied pair",
      both,
      removedAt9,
      { ...renewed("absent-newer"), since: 9 },
    ],
    [
      "a slot, a denied pair over the slot",
      () => deny(T),
      removedAt9,
      renewed("denied"),
    ],
    [
      "a row, the stored pair over the pair of the answer",
      () => {
        epochs.buryPair(OBJECT, S)
        epochs.buryPair(OBJECT, T)
      },
      live,
      refused("buried"),
    ],
    [
      "a row, a denied pair of the answer over a hide of the key",
      () => {
        epochs.hide(KEY)
        deny(T)
      },
      live,
      hides("denied"),
    ],
    [
      "a hidden row, the key",
      () => epochs.bury(KEY),
      hiddenAt9,
      refused("hidden-newer"),
    ],
    [
      "a hidden row, a denied pair",
      () => deny(T),
      hiddenAt9,
      renewed("hidden-newer"),
    ],
  ])("%s names the reason", (_, place, entry, expected) => {
    place()
    expect(readRow(T, entry())).toEqual(expected)
  })

  it("a mark on the other pair of the answer renews a slot, whichever refused", () => {
    const over = (scope: JudgedScope) => readRow(scope, removedAt9(), 9)
    epochs = createEpochs({ seenMax: 9, tombstonesMax: 9, horizonBuckets: 64 })
    verdict = createVerdict(epochs)
    while (epochs.now() < 9) epochs.next()
    epochs.buryPair(OBJECT, T)
    expect(over(T)).toEqual(renewed("buried"))
    epochs.hide(KEY)
    expect(over(T)).toEqual(renewed("buried"))
    expect(over(S)).toEqual(refused("unproven"))
    epochs.buryPair(OBJECT, S)
    expect(over(T)).toEqual(renewed("buried"))
    epochs.bury(KEY)
    expect(over(T)).toEqual({ ...renewed("buried"), since: epochs.now() })
    // Нижча версія слота не стосується, а схованому рядку переїзду не доводить.
    expect(readRow(T, removedAt9(), 9, true)).toMatchObject({ renews: true })
    expect(readRow(T, hiddenAt9(), 9)).toMatchObject({ renews: true })
    expect(readRow(T, hiddenAt9(), 9, true)).not.toHaveProperty("renews")
    expect(readRow(T, live(), 9)).not.toHaveProperty("renews")
  })

  it("no mark on the pair of the answer renews nothing, whatever refused", () => {
    epochs.hide(KEY)
    expect(readRow(T, removedAt9())).not.toHaveProperty("renews")
    expect(readRow(T, removedAt9(), 9)).toEqual(written)
    epochs = createEpochs({ seenMax: 9, tombstonesMax: 9, horizonBuckets: 64 })
    verdict = createVerdict(epochs)
    while (epochs.now() < 10) epochs.next()
    epochs.hide(KEY)
    epochs.buryPair(OBJECT, S)
    for (const entry of [removedAt9(), hiddenAt9()])
      expect(readRow(T, entry, 10)).toEqual(refused("buried"))
  })

  // Епоху дає лише найновіша мітка `hide`, коли інших позначок немає.
  it("a new row takes the epoch of a `hide` mark, never with a horizon", () => {
    epochs = createEpochs({ seenMax: 9, tombstonesMax: 2, horizonBuckets: 64 })
    verdict = createVerdict(epochs)
    epochs.hide(KEY)
    const at = epochs.hide(KEY)
    expect(readRow(S, undefined, 0)).toEqual({
      ...hides("unproven"),
      since: at,
    })
    epochs.buryPair(OBJECT, S)
    for (const other of ["u", "v"]) epochs.buryPair("Catalog.Other", other)
    expect(readRow(S, undefined, 0)).toEqual(hides("unproven"))
    expect(readRow(S, undefined, at)).toEqual(hides("unproven"))
    expect(readRow(T, undefined, at)).toEqual(written)
  })

  it("a lower version proves no move, whatever the pair says", () => {
    expect(readRow(T, live(), read, true)).toEqual(refused("older-version"))
    deny(T)
    expect(readRow(T, live(), epochs.now(), true)).toEqual(
      refused("older-version")
    )
    // Тієї самої пари версія до вердикту не стосується: її судить злиття.
    expect(readRow(S, live(), read, true)).toEqual(written)
    epochs.hide(KEY)
    expect(readRow(T, live(), read, true)).toEqual(refused("unproven"))
  })

  it("a denial refuses a read of any age, the other marks an older one", () => {
    epochs.hide(KEY)
    epochs.buryPair(OBJECT, S)
    expect(readRow(S, live(), epochs.now())).toEqual(written)
    deny(S)
    const later = epochs.next()
    for (const entry of [live(), undefined])
      expect(readRow(S, entry, later)).toMatchObject(refused("denied"))
  })

  // Вікно кореня знімає і заборону знімка, і поховання об'єкта; пари поза
  // вікном поховання об'єкта судить далі.
  it("a root in its window is written over a burial of the object", () => {
    deny(S, S)
    epochs.buryObject(OBJECT, epochs.next())
    expect(readRow(S)).toEqual(written)
    expect(readRow(T)).toEqual(refused("buried"))
  })

  it("no mark: the same frozen answer", () => {
    expect(readRow(S)).toBe(readRow(T, live()))
  })

  it.each<[DefectFlag, () => RowEntry, boolean, object]>([
    ["removed-by-older-read", removedAt9, false, written],
    [
      "removed-by-older-read",
      removedAt9,
      true,
      { ...refused("absent-newer"), since: 9 },
    ],
    ["hide-lifted-by-older-read", hiddenAt9, false, written],
  ])("the self-check defect %s", (flag, entry, older, expected) => {
    epochs.hide(KEY)
    if (flag === "removed-by-older-read") open()
    const broken = createVerdict(epochs, new Set([flag]))
    const at = { object: OBJECT, key: K1, scope: S, older }
    expect(broken.judge("read", at, read, entry())).toEqual(expected)
  })
})

describe("the row of an own command", () => {
  const own = (scope: JudgedScope, entry?: RowEntry, at = read) =>
    verdict.judge("write-back", { object: OBJECT, key: K1, scope }, at, entry)
  const hidden = () => {
    const entry = live()
    entry.stale.hidden = { epoch: 9 }
    return entry
  }

  // Перша причина — певна позначка за порядком доказів; далі горизонт і `hide`,
  // стан запису і переїзд.
  it.each<[string, () => void, () => RowEntry, string]>([
    [
      "a hide of the key over a slot",
      () => epochs.hide(KEY),
      hidden,
      "unproven",
    ],
    [
      "a burial of the other pair over a slot",
      () => epochs.buryPair(OBJECT, T),
      hidden,
      "buried",
    ],
    ["a slot over a move", () => {}, hidden, "slot"],
    ["a move", () => {}, live, "moved"],
    [
      "a denied stored pair over a hide of the key",
      () => {
        epochs.hide(KEY)
        deny(S)
      },
      live,
      "denied",
    ],
    [
      "a tombstone of the key over a denied pair",
      () => {
        epochs.bury(KEY)
        deny(T)
      },
      live,
      "buried",
    ],
  ])("%s names the reason", (_, place, entry, reason) => {
    place()
    expect(own(T, entry())).toEqual(refused(reason))
  })

  it("a denial refuses an attempt of any age, the other marks an older one", () => {
    epochs.hide(KEY)
    epochs.buryPair(OBJECT, S)
    expect(own(S, live(), epochs.now())).toEqual({ act: "write" })
    deny(S)
    const later = epochs.next()
    expect(own(S, live(), later)).toEqual(refused("denied"))
    expect(own(S, undefined, later)).toEqual(refused("denied"))
  })

  it("the state of a hidden entry stands at any epoch, without it nothing does", () => {
    expect(own(S, hidden(), 100)).toEqual(refused("slot"))
    const removed = live()
    removed.removed = { epoch: 9, proof: 9, divergent: false, id: 1 }
    expect(own(S, removed, 100)).toEqual(refused("slot"))
    expect(own(T, undefined, 100)).toEqual({ act: "write" })
  })
})

describe("the proof of an absent row", () => {
  const absent = (entry: RowEntry, at = read) => {
    const key = { object: OBJECT, key: K1, scope: undefined }
    return verdict.judge("absence", key, at, entry)
  }

  it.each<[string, () => void]>([
    ["a tombstone of the key", () => epochs.bury(KEY)],
    ["a burial of the stored pair", () => epochs.buryPair(OBJECT, S)],
    ["a snapshot newer than the read", () => deny(S)],
  ])("%s stops it for an older read only", (_, place) => {
    place()
    expect(absent(live())).toEqual(refused("buried"))
    expect(absent(live(), epochs.now())).toEqual({ act: "write" })
  })

  it("a hide and a horizon do not stop it", () => {
    open(1)
    epochs.hide(KEY)
    epochs.bury(PAIR)
    evict()
    expect(marks(undefined, live()).map(({ kind }) => kind)).toEqual([
      "hide",
      "horizon",
    ])
    expect(absent(live())).toEqual({ act: "write" })
  })
})

describe("what a read lifts", () => {
  const E1 = "a".repeat(64)
  const E2 = "b".repeat(64)
  /** An entry of version 5 with one mark placed at epoch 9. */
  function marked(place: (e: RowEntry) => void) {
    const { store, write, now } = harness()
    write((s) => store.put(s, { ...row(K1, 5), versionEpoch: E1 }, now(), true))
    const e = store.get(K1)!
    place(e)
    return e
  }
  const bound = (v: number, versionEpoch: string) =>
    marked((e) => (e.stale.minVersion = { v, epoch: 9, versionEpoch }))
  const hidden = () => marked((e) => (e.stale.hidden = { epoch: 9 }))
  const removed = () =>
    marked((e) => {
      e.removed = { epoch: 9, proof: 9, divergent: false, id: 1 }
    })
  const lifted = (e: RowEntry, at: number, by = verdict) =>
    Object.entries(by.lifts(e, at)).flatMap(([name, on]) => (on ? [name] : []))

  it.each([
    ["hidden", hidden],
    ["removed", removed],
    ["minVersion", () => bound(5, E1)],
  ] as const)("`%s`: a read not older than the mark", (name, entry) => {
    expect(lifted(entry(), 8)).toEqual([])
    expect(lifted(entry(), 9)).toEqual([name])
  })

  it("a bound waits for its version, one of another version epoch does not", () => {
    expect(lifted(bound(6, E1), 9)).toEqual([])
    expect(lifted(bound(6, E2), 8)).toEqual(["minVersion"])
  })

  it("an entry without marks: the same frozen answer", () => {
    const e = marked(() => {})
    expect(verdict.lifts(e, 8)).toBe(verdict.lifts(e, 9))
    expect(lifted(e, 9)).toEqual([])
  })

  it.each<[DefectFlag, number, string[]]>([
    ["reads-keep-hidden-mark", 9, []],
    ["hide-lifted-by-older-read", 8, ["hidden"]],
  ])("the self-check defect %s", (flag, at, names) => {
    const broken = createVerdict(epochs, new Set([flag]))
    expect(lifted(hidden(), at, broken)).toEqual(names)
  })
})
