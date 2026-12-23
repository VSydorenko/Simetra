import { describe, expect, it } from "vitest"
import { createEpochs, pairId, rowNewerThanBase } from "../epoch"

const limits = { seenMax: 100, tombstonesMax: 100, horizonBuckets: 65_536 }

describe("createEpochs", () => {
  it("next() strictly grows and now() follows it", () => {
    const e = createEpochs(limits)
    const a = e.next()
    const b = e.next()
    expect(b).toBeGreaterThan(a)
    expect(e.now()).toBe(b)
  })

  it("bury after a read started is seen; a read started after is not", () => {
    const e = createEpochs(limits)
    const early = e.now()
    e.bury("o\u0000k")
    expect(e.buriedSince("o\u0000k", early)).toBe(true)
    expect(e.buriedSince("o\u0000other", early)).toBe(false)
    expect(e.buriedSince("o\u0000k", e.now())).toBe(false)
  })

  it("an evicted tombstone raises the horizon of its own bucket only", () => {
    const e = createEpochs({ ...limits, tombstonesMax: 3 })
    const early = e.now()
    e.bury("o\u0000k1")
    e.bury("o\u0000k2")
    e.bury("o\u0000k3")
    e.bury("o\u0000k4") // витісняє k1
    expect(e.evictedSince("o\u0000k1", early)).toBe(true)
    expect(e.evictedSince("o\u0000k2", early)).toBe(false)
    expect(e.evictedSince("o\u0000k1", e.now())).toBe(false)
  })

  it("buriedOrEvictedSince is true for a buried id and for one whose tombstone was evicted", () => {
    const e = createEpochs({ ...limits, tombstonesMax: 2 })
    const early = e.now()
    e.bury("o\u0000k1")
    // Поки надгробок живий, відповідає він.
    expect(e.buriedOrEvictedSince("o\u0000k1", early)).toBe(true)
    e.bury("o\u0000k2")
    e.bury("o\u0000k3") // витісняє k1: надгробка немає, горизонт піднято
    expect(e.buriedSince("o\u0000k1", early)).toBe(false)
    expect(e.evictedSince("o\u0000k1", early)).toBe(true)
    expect(e.buriedOrEvictedSince("o\u0000k1", early)).toBe(true)
    expect(e.buriedOrEvictedSince("o\u0000k3", early)).toBe(true)
    // Читання, що стартувало після поховання й горизонту, його не бачить.
    expect(e.buriedOrEvictedSince("o\u0000k1", e.now())).toBe(false)
    expect(e.buriedOrEvictedSince("o\u0000k3", e.now())).toBe(false)
  })

  it("buriedOrEvictedSince is false for an unrelated id", () => {
    const e = createEpochs({ ...limits, tombstonesMax: 2 })
    const early = e.now()
    e.bury("o\u0000k1")
    e.bury("o\u0000k2")
    e.bury("o\u0000k3")
    expect(e.buriedOrEvictedSince("o\u0000never", early)).toBe(false)
  })

  it("buriedOrEvictedSince equals buriedSince || evictedSince", () => {
    const e = createEpochs({ ...limits, tombstonesMax: 2 })
    const early = e.now()
    for (let i = 0; i < 5; i++) e.bury(`o\u0000k${i}`)
    const mid = e.now()
    for (const read of [early, mid, e.now()])
      for (const id of ["o\u0000k0", "o\u0000k4", "o\u0000zz"])
        expect(e.buriedOrEvictedSince(id, read)).toBe(
          e.buriedSince(id, read) || e.evictedSince(id, read)
        )
  })

  it("continuous eviction leaves an untouched bucket's horizon alone", () => {
    const e = createEpochs({ ...limits, seenMax: 10 })
    const early = e.now()
    for (let i = 0; i < 10_000; i++) e.remember(`o\u0000churn-${i}`, 1, null)
    // 10 000 ключів зачіпають лише частину з 65 536 кошиків
    const untouched = Array.from({ length: 200 }, (_, i) => `o\u0000probe-${i}`)
    const hit = untouched.filter((id) => e.evictedSince(id, early)).length
    expect(hit).toBeLessThan(untouched.length / 2)
  })

  it("remember keeps the maximum version", () => {
    const e = createEpochs(limits)
    e.remember("o\u0000k", 5, null)
    e.remember("o\u0000k", 3, null)
    expect(e.seen("o\u0000k")?.version).toBe(5)
    e.remember("o\u0000k", 7, null)
    expect(e.seen("o\u0000k")?.version).toBe(7)
    expect(e.seen("o\u0000missing")).toBeUndefined()
  })

  it("buryPair buries the pair and records the last pair burial per object", () => {
    const e = createEpochs({ ...limits, tombstonesMax: 1 })
    const early = e.now()
    e.buryPair("o", "s")
    const at = e.now()
    expect(e.buriedSince(pairId("o", "s"), early)).toBe(true)
    expect(e.lastPairBurial("o")).toBe(at)
    expect(e.lastPairBurial("other")).toBe(0)
    // витіснення надгробка пари не губить останнього поховання
    e.bury("o\u0000k")
    expect(e.buriedSince(pairId("o", "s"), early)).toBe(false)
    expect(e.lastPairBurial("o")).toBe(at)
  })

  it("clear() resets the last pair burials", () => {
    const e = createEpochs(limits)
    e.buryPair("o", null)
    e.clear()
    expect(e.lastPairBurial("o")).toBe(0)
  })

  it("clear() drops both maps and the horizon", () => {
    const e = createEpochs({ ...limits, seenMax: 1, tombstonesMax: 1 })
    const early = e.now()
    e.remember("o\u0000a", 1, null)
    e.remember("o\u0000b", 1, null) // витісняє a
    e.bury("o\u0000c")
    e.bury("o\u0000d") // витісняє c
    expect(e.evictedSince("o\u0000a", early)).toBe(true)
    e.clear()
    expect(e.seen("o\u0000b")).toBeUndefined()
    expect(e.buriedSince("o\u0000d", early)).toBe(false)
    expect(e.evictedSince("o\u0000a", early)).toBe(false)
    expect(e.evictedSince("o\u0000c", early)).toBe(false)
  })
})

describe("rowNewerThanBase", () => {
  const EA = "a".repeat(64)
  const EB = "b".repeat(64)

  it.each([
    ["another epoch, an equal number", 5, EB, 5, EA, true],
    ["another epoch, a lower number", 3, EB, 5, EA, true],
    ["another epoch, a higher number", 7, EB, 5, EA, true],
    ["one epoch, an equal number", 5, EA, 5, EA, false],
    ["one epoch, a lower number", 3, EA, 5, EA, false],
    ["one epoch, a higher number", 7, EA, 5, EA, true],
    ["no epoch of the row, an equal number", 5, undefined, 5, EA, false],
    ["no epoch of the row, a higher number", 7, undefined, 5, EA, true],
    ["no epoch of the base, an equal number", 5, EA, 5, undefined, false],
    ["no epoch of the base, a higher number", 7, EA, 5, undefined, true],
  ] as const)("%s", (_, version, versionEpoch, base, baseEpoch, newer) => {
    expect(
      rowNewerThanBase(
        { version, versionEpoch },
        { version: base, versionEpoch: baseEpoch }
      )
    ).toBe(newer)
  })
})
