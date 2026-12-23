import { beforeEach, describe, expect, it } from "vitest"
import { createEpochs, keyId, pairId, type Epochs } from "../epoch"
import type { RowEntry } from "../object-store"
import { createVerdict, type JudgedScope, type StoreVerdict } from "../verdict"
import { K1, OBJECT, S, T, harness, row } from "./store-support"

/*
 * Запит позначок і вид `section` окремо від сховищ: тут кожна позначка стоїть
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

  it("a denied pair refuses the read older than the snapshot", () => {
    epochs.buryPair(OBJECT, S)
    deny(S)
    expect(judge(S)).toEqual(refused("denied"))
    expect(judge(S, undefined, epochs.now())).toEqual({ act: "write" })
    // Заборона не прикриває горизонту: він відкидає й новіше за знімок читання.
    open(1)
    deny(S)
    const later = epochs.now()
    epochs.bury(PAIR)
    evict()
    expect(judge(S, undefined, later)).toEqual(refused("unproven"))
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
