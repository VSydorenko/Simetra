import { frozenValues } from "simetra/model"
import { describe, expect, it, vi } from "vitest"
import { catalogEntry } from "../../../model/runtime/__tests__/entries"
import { keyId } from "../epoch"
import {
  channelOf as channelOfEntry,
  mergeVersioned,
  scopeOf,
  visibleRow,
  type RowEntry,
} from "../object-store"
import {
  harness,
  K1,
  K2,
  K3,
  OBJECT,
  partial,
  row,
  S,
  said,
  T,
  type Harness,
} from "./store-support"

const put = (
  h: Harness,
  r: ReturnType<typeof row>,
  readEpoch = h.now(),
  lazyRead = false
) => said(h.write((s) => h.store.put(s, r, readEpoch, lazyRead)))
const remove = (h: Harness, key: string, readEpoch = h.now()) =>
  h.write((s) => h.store.remove(s, key, readEpoch))
const own = (h: Harness, key: string) => h.write((s) => h.store.own(s, key))
const disown = (h: Harness, key: string) =>
  h.write((s) => h.store.disown(s, key))
const purgeScope = (h: Harness, scope: string | null) =>
  h.write((s) => h.store.purgeScope(s, scope))
const purgeKeys = (h: Harness, keys: string[]) =>
  h.write((s) => h.store.purgeKeys(s, keys))
const U = "00000000-0000-4000-8000-0000000000b3"
const channelOf = channelOfEntry(catalogEntry())
const chOf = (scope: string) => channelOf({ scope } as RowEntry)
// Розрив, як у `Writer.markDisconnected`: регістр каналу, потім позначки.
// Утримувані канали S і T: розрив і приєднання бувають лише в них.
const held = (options: Parameters<typeof harness>[0] = {}) => {
  const h = harness(options)
  h.session.epochs.hold(chOf(S))
  h.session.epochs.hold(chOf(T))
  return h
}
const gap = (h: Harness, channel?: string) => {
  h.session.epochs.gap(channel)
  h.write((s) => h.store.markDisconnected(s, channelOf, channel))
}

// Пам'ять версій K1 витісняє K2 (seenMax 1): кошик K1 отримує горизонт.
const evictedK1 = (limits: { horizonBuckets?: number } = {}) => {
  const h = harness({ limits: { seenMax: 1, ...limits } })
  const early = h.now()
  put(h, row(K1, 1))
  own(h, K1)
  disown(h, K1)
  put(h, row(K2, 1))
  own(h, K2)
  disown(h, K2)
  expect(h.session.epochs.seen(keyId(OBJECT, K1))).toBeUndefined()
  return { h, early }
}

describe("mergeVersioned", () => {
  it("drops a lower version", () => {
    expect(mergeVersioned(row(K1, 2), row(K1, 1))).toBeUndefined()
  })

  it("merges an equal version partially", () => {
    const merged = mergeVersioned(
      row(K1, 1, { title: "a", notes: "n" }),
      partial(K1, 1, { title: "b" })
    )
    expect(merged?.values).toMatchObject({ title: "b", notes: "n", org: S })
  })
})

const EA = "a".repeat(64)
const EB = "b".repeat(64)
const inEpoch = (r: ReturnType<typeof row>, versionEpoch: string | null) => ({
  ...r,
  versionEpoch,
})

describe("mergeVersioned epochs", () => {
  it("a row of another non-empty epoch replaces a higher version", () => {
    const merged = mergeVersioned(
      inEpoch(row(K1, 5), EA),
      inEpoch(row(K1, 1), EB)
    )
    expect(merged).toMatchObject({ version: 1, versionEpoch: EB })
  })

  it("a null epoch with a lower version does not replace", () => {
    expect(
      mergeVersioned(inEpoch(row(K1, 5), EA), inEpoch(row(K1, 1), null))
    ).toBeUndefined()
  })

  it("a null epoch with a higher version merges and keeps the epoch", () => {
    const merged = mergeVersioned(
      inEpoch(row(K1, 1), EA),
      inEpoch(row(K1, 2), null)
    )
    expect(merged).toMatchObject({ version: 2, versionEpoch: EA })
  })

  it("a lower version of the same epoch is dropped", () => {
    expect(
      mergeVersioned(inEpoch(row(K1, 5), EA), inEpoch(row(K1, 1), EA))
    ).toBeUndefined()
  })
})

describe("ObjectStore.put epochs", () => {
  it("replaces the entry with a lower version of a new epoch", () => {
    const h = harness()
    put(h, inEpoch(row(K1, 5), EA))
    expect(put(h, inEpoch(row(K1, 1), EB))).toBe("written")
    const e = h.store.get(K1)
    expect(e).toMatchObject({ version: 1, versionEpoch: EB })
    expect(e?.stale.minVersion).toBeUndefined()
  })

  it("rejects a lower version of a null epoch", () => {
    const h = harness()
    put(h, inEpoch(row(K1, 5), EA))
    expect(put(h, inEpoch(row(K1, 1), null))).toBe("rejected older-version")
    expect(h.store.get(K1)).toMatchObject({ version: 5, versionEpoch: EA })
  })

  it("records the epoch of a lazy read and keeps the old one for an older field", () => {
    const h = harness()
    put(h, inEpoch(row(K1, 1, { notes: "n" }), EA), h.now(), true)
    expect(h.store.get(K1)?.lazyEpochs.get("notes")).toBe(EA)
    put(h, inEpoch(row(K1, 1), EB))
    const e = h.store.get(K1)
    expect(e?.versionEpoch).toBe(EB)
    expect(e?.row?.values.notes).toBe("n")
    expect(e?.lazyEpochs.get("notes")).toBe(EA)
  })

  it("a null-epoch restore of a removed slot keeps its epoch, so a lower version of a new epoch still replaces", () => {
    const h = harness()
    put(h, inEpoch(row(K1, 5), EA))
    remove(h, K1)
    put(h, inEpoch(row(K1, 6), null), h.now())
    expect(h.store.get(K1)?.versionEpoch).toBe(EA)
    expect(put(h, inEpoch(row(K1, 1), EB))).toBe("written")
    expect(h.store.get(K1)).toMatchObject({ version: 1, versionEpoch: EB })
  })

  it("a remove then a lower version of a new epoch is not marked stale", () => {
    const h = harness()
    put(h, inEpoch(row(K1, 5), EA))
    remove(h, K1)
    expect(put(h, inEpoch(row(K1, 1), EB))).toBe("written")
    expect(h.store.get(K1)?.stale.minVersion).toBeUndefined()
  })
})

describe("scopeOf (П11)", () => {
  it("reads the attribute whose column is the scope column", () => {
    expect(scopeOf(catalogEntry(), { org: S })).toBe(S)
  })

  it("a scope-kind root is its own scope", () => {
    const root = catalogEntry({ scopeColumn: "id" })
    expect(scopeOf(root, { ref: K1, org: S })).toBe(K1)
  })

  it("an object without a scope column has scope null", () => {
    const flat = catalogEntry({ scopeColumn: undefined })
    expect(scopeOf(flat, { org: S })).toBeNull()
  })
})

describe("ObjectStore.put", () => {
  it("throws outside commit", () => {
    const h = harness()
    let kept: Parameters<Parameters<Harness["write"]>[0]>[0] | undefined
    h.write((s) => (kept = s))
    expect(() => kept && h.store.put(kept, row(K1, 1), 0, false)).toThrow(
      "write scope is closed"
    )
  })

  it("a lower version is rejected", () => {
    const h = harness()
    put(h, row(K1, 2))
    expect(put(h, row(K1, 1))).toBe("rejected older-version")
    expect(h.store.get(K1)?.row?.version).toBe(2)
  })

  it("an equal version merges partially", () => {
    const h = harness()
    put(h, row(K1, 1, { status: "Open" }))
    expect(put(h, partial(K1, 1, { title: "x", org: S }))).toBe("written")
    expect(h.store.get(K1)?.row?.values).toMatchObject({
      title: "x",
      status: "Open",
      org: S,
    })
  })

  // Такий рядок спиняє межа джерела (`source-scope-field.test.ts`): без пари
  // суд не знав би, чи вона заборонена.
  it("a row without its scope column is an unreachable state, stored or not", () => {
    const h = harness()
    expect(() => put(h, partial(K1, 1))).toThrow("unreachable")
    expect(h.store.get(K1)).toBeUndefined()
    put(h, row(K1, 1, { org: T }))
    expect(() => put(h, partial(K1, 2))).toThrow("unreachable")
    expect(h.store.get(K1)).toMatchObject({ scope: T, version: 1 })
  })

  it.each([
    ["equal", 1],
    ["higher", 2],
  ])(
    "a late %s version from a read older than removed is rejected and stays without values",
    (_, version) => {
      const h = harness()
      const early = h.now()
      put(h, row(K1, 1))
      remove(h, K1)
      expect(put(h, row(K1, version), early)).toBe("rejected absent-newer 1")
      expect(h.store.get(K1)?.row).toBeUndefined()
    }
  )

  it("a read started after removed restores the values", () => {
    const h = harness()
    put(h, row(K1, 1))
    remove(h, K1)
    expect(put(h, row(K1, 1))).toBe("written")
    expect(h.store.get(K1)?.row?.values).toMatchObject({ title: "t1" })
    expect(h.store.get(K1)?.removed).toBeUndefined()
  })

  it("a pair tombstone rejects a row of that pair that was not in the store", () => {
    const h = harness()
    const early = h.now()
    purgeScope(h, S)
    expect(put(h, row(K1, 1), early)).toBe("rejected buried")
    expect(h.store.get(K1)).toBeUndefined()
  })

  it("a row stored in T and returned in S by a read older than purgeScope(S) is not written; its values are hidden and re-read", () => {
    const h = harness()
    put(h, row(K1, 1, { org: T }))
    h.store.drainTail()
    const early = h.now()
    purgeScope(h, S)
    expect(h.store.get(K1)?.scope).toBe(T)
    expect(put(h, row(K1, 2, { org: S }), early)).toBe(
      "hidden moved-into-marked"
    )
    const e = h.store.get(K1)!
    expect(e.scope).toBe(T)
    expect(e.version).toBe(1)
    expect(visibleRow(e)).toBeUndefined()
    expect(h.store.drainTail()).toEqual([K1])
    // Перечитування після purge знімає позначку.
    expect(put(h, row(K1, 3, { org: T }))).toBe("written")
    expect(visibleRow(h.store.get(K1)!)).toMatchObject({ org: T })
  })

  it("a row inserted in S after purgeScope(S) and returned in T by a read older than the purge is rejected (stored scope)", () => {
    const h = harness()
    const early = h.now()
    purgeScope(h, S)
    put(h, row(K1, 1, { org: S }))
    expect(put(h, row(K1, 2, { org: T }), early)).toBe("rejected buried")
    expect(h.store.get(K1)?.version).toBe(1)
  })

  it("a lower version of an evicted key is written stale with minVersion", () => {
    const h = harness()
    put(h, row(K1, 5))
    own(h, K1)
    disown(h, K1)
    expect(put(h, row(K1, 3))).toBe("stale lower-version")
    expect(h.store.get(K1)?.stale.minVersion?.v).toBe(5)
    expect(h.store.drainTail()).toEqual([K1])
  })

  it("written stale → disown → a new read of the same lower version is written stale again", () => {
    const h = harness()
    put(h, row(K1, 5))
    own(h, K1)
    disown(h, K1)
    put(h, row(K1, 3))
    own(h, K1)
    disown(h, K1)
    expect(put(h, row(K1, 3))).toBe("stale lower-version")
    expect(h.store.get(K1)?.stale.minVersion?.v).toBe(5)
  })

  it("disown remembers the expected minVersion, not the lower version written stale", () => {
    const h = harness({ limits: { seenMax: 1 } })
    put(h, row(K1, 5))
    own(h, K1)
    disown(h, K1)
    put(h, row(K1, 3))
    own(h, K1)
    // K2 витісняє пам'ять K1, поки K1 у сховищі зі stale-вставки
    put(h, row(K2, 1))
    own(h, K2)
    disown(h, K2)
    disown(h, K1)
    expect(put(h, row(K1, 3))).toBe("stale lower-version")
    expect(h.store.get(K1)?.stale.minVersion?.v).toBe(5)
  })

  it("a key without a tombstone from a read older than the horizon is written with hidden values", () => {
    const { h, early } = evictedK1()
    expect(put(h, row(K1, 1), early)).toBe("hidden unproven")
    expect(h.store.get(K1)?.stale.hidden).toBeDefined()
    expect(h.store.drainTail()).toEqual([K1])
  })

  it("the same key from a read younger than the horizon is written", () => {
    const { h } = evictedK1()
    expect(put(h, row(K1, 1))).toBe("written")
    expect(h.store.get(K1)?.stale.hidden).toBeUndefined()
  })

  it("an evicted tombstone with version memory kept: the same version read before the delete is written hidden, not synced", () => {
    const h = harness({ limits: { tombstonesMax: 1 } })
    put(h, row(K1, 1))
    own(h, K1)
    disown(h, K1)
    const early = h.now()
    purgeKeys(h, [K1])
    purgeKeys(h, [K2]) // витісняє надгробок K1
    expect(h.session.epochs.seen(keyId(OBJECT, K1))).toBeDefined()
    expect(put(h, row(K1, 1), early)).toBe("hidden unproven")
    expect(h.store.get(K1)?.stale.hidden).toBeDefined()
  })

  it("an evicted pair tombstone: a row of that scope not in the store from an older read is written hidden", () => {
    const h = harness({ limits: { tombstonesMax: 1 } })
    const early = h.now()
    purgeScope(h, S)
    purgeScope(h, T) // витісняє надгробок пари S
    expect(put(h, row(K1, 1, { org: S }), early)).toBe("hidden unproven")
    expect(h.store.get(K1)?.stale.hidden).toBeDefined()
  })

  it("a later read clears the horizon mark", () => {
    const { h, early } = evictedK1()
    put(h, row(K1, 1), early)
    expect(put(h, row(K1, 1))).toBe("written")
    expect(h.store.get(K1)?.stale.hidden).toBeUndefined()
  })

  it("logs horizon-hidden once per commit with a count", () => {
    // один кошик: витіснення K1 піднімає горизонт і для K2
    const { h, early } = evictedK1({ horizonBuckets: 1 })
    h.log.length = 0
    h.write((s) => {
      h.store.put(s, row(K1, 1), early, false)
      h.store.put(s, row(K2, 1), early, false)
    })
    expect(h.log).toEqual([
      { kind: "horizon-hidden", object: "Catalog.Task", count: 2 },
    ])
  })

  it("hideByHorizon hides the values of an entry, queues it and counts horizon-hidden; a key without an entry is ignored", () => {
    const h = harness()
    put(h, row(K1, 1))
    h.log.length = 0
    let hidden: string[] = []
    h.write((s) => {
      hidden = h.store.hideByHorizon(s, [K1, K2])
    })
    expect(hidden).toEqual([K1])
    expect(h.store.get(K1)?.stale.hidden).toBeDefined()
    expect(h.store.get(K2)).toBeUndefined()
    expect(h.store.drainTail()).toEqual([K1])
    expect(h.log).toEqual([
      { kind: "horizon-hidden", object: "Catalog.Task", count: 1 },
    ])
  })

  it("hideByHorizon on an already hidden key queues it again without a second count", () => {
    const h = harness()
    put(h, row(K1, 1))
    h.write((s) => h.store.hideByHorizon(s, [K1]))
    h.store.drainTail()
    h.log.length = 0
    h.write((s) => h.store.hideByHorizon(s, [K1]))
    expect(h.store.drainTail()).toEqual([K1])
    expect(h.log).toEqual([])
  })

  it("a newer version with lazyRead = false keeps the lazy field with its lower lazy version", () => {
    const h = harness()
    put(h, row(K1, 1, { notes: "n" }), h.now(), true)
    put(h, row(K1, 2))
    const e = h.store.get(K1)
    expect(e?.row?.values.notes).toBe("n")
    expect(e?.lazyVersions.get("notes")).toBe(1)
    expect(e?.version).toBe(2)
  })

  it("two writes in one commit give one notification batch", () => {
    const h = harness()
    const listener = vi.fn()
    h.session.onFlush(listener)
    h.write((s) => {
      h.store.put(s, row(K1, 1), h.now(), false)
      h.store.put(s, row(K2, 1), h.now(), false)
    })
    expect(listener).toHaveBeenCalledTimes(1)
  })
})

describe("ObjectStore.remove (П15)", () => {
  it("erases the header and lazy fields, keeps scope and version", () => {
    const h = harness()
    put(h, row(K1, 3, { org: T, notes: "n" }), h.now(), true)
    remove(h, K1)
    const e = h.store.get(K1)
    expect(e?.row).toBeUndefined()
    expect(e?.lazyVersions.size).toBe(0)
    expect(e?.scope).toBe(T)
    expect(e?.version).toBe(3)
  })

  it("a remove from a read older than the last write still removes, marks divergent and queues the tail", () => {
    const h = harness()
    const early = h.now()
    h.session.epochs.next()
    put(h, row(K1, 1))
    remove(h, K1, early)
    expect(h.store.get(K1)?.row).toBeUndefined()
    expect(h.store.get(K1)?.removed?.divergent).toBe(true)
    expect(h.store.drainTail()).toEqual([K1])
  })

  it("a remove without divergence queues no tail", () => {
    const h = harness()
    put(h, row(K1, 1))
    remove(h, K1)
    expect(h.store.get(K1)?.removed?.divergent).toBe(false)
    expect(h.store.drainTail()).toEqual([])
  })

  it("a truly deleted row gets exactly one re-read with divergence", () => {
    const h = harness()
    const early = h.now()
    h.session.epochs.next()
    put(h, row(K1, 1))
    remove(h, K1, early)
    expect(h.store.drainTail()).toEqual([K1])
    // порожня відповідь самого хвоста: його читання новіше
    remove(h, K1)
    expect(h.store.drainTail()).toEqual([])
    expect(h.store.get(K1)?.removed?.divergent).toBe(false)
  })

  // Детектор дефекту самотесту `bury-removed-current-epoch`, незалежний від
  // насіння моделі: слот `removed` без власників іде з надгробком епохи
  // позначки, тож читання між позначкою й похованням рядок повертає.
  it.each([
    { defects: undefined, written: true },
    {
      defects: new Set(["bury-removed-current-epoch"] as const),
      written: false,
    },
  ])(
    "a dismissed removed slot is buried with the epoch of its mark (defect: $defects)",
    ({ defects, written }) => {
      const h = harness(defects === undefined ? {} : { defects })
      put(h, row(K1, 1))
      own(h, K1)
      remove(h, K1)
      const between = h.session.epochs.next()
      disown(h, K1)
      expect(h.store.get(K1)).toBeUndefined()
      expect(put(h, row(K1, 1), between)).toBe(
        written ? "written" : "rejected buried 4"
      )
    }
  )

  it("a truly deleted row gets no re-read without divergence", () => {
    const h = harness()
    put(h, row(K1, 1))
    remove(h, K1)
    remove(h, K1)
    expect(h.store.drainTail()).toEqual([])
  })

  it("restoring a divergent slot logs removed-restored per commit with a count", () => {
    const h = harness()
    const early = h.now()
    h.session.epochs.next()
    put(h, row(K1, 1))
    put(h, row(K2, 1))
    h.write((s) => {
      h.store.remove(s, K1, early)
      h.store.remove(s, K2, early)
    })
    h.log.length = 0
    h.write((s) => {
      h.store.put(s, row(K1, 1), h.now(), false)
      h.store.put(s, row(K2, 1), h.now(), false)
    })
    expect(h.log).toEqual([
      { kind: "removed-restored", object: "Catalog.Task", count: 2 },
    ])
  })

  it("restoring a non-divergent slot logs nothing", () => {
    const h = harness()
    put(h, row(K1, 1))
    remove(h, K1)
    h.log.length = 0
    put(h, row(K1, 1))
    expect(h.log).toEqual([])
  })

  it("is a no-op for a key with a newer key tombstone", () => {
    const h = harness()
    put(h, row(K1, 1))
    own(h, K1)
    const early = h.now()
    h.session.epochs.bury(keyId(OBJECT, K1))
    remove(h, K1, early)
    expect(h.store.get(K1)?.removed).toBeUndefined()
    expect(h.store.get(K1)?.row).toBeDefined()
  })

  it("is a no-op for a key with a newer pair tombstone of its stored scope", () => {
    const h = harness()
    const early = h.now()
    purgeScope(h, S)
    put(h, row(K1, 1, { org: S }))
    remove(h, K1, early)
    expect(h.store.get(K1)?.removed).toBeUndefined()
  })

  it("an older repeated remove keeps the earlier removed epoch", () => {
    const h = harness()
    put(h, row(K1, 1))
    remove(h, K1)
    const first = h.store.get(K1)?.removed?.epoch
    // читання, що почалося до першої позначки
    remove(h, K1, (first ?? 0) - 1)
    expect(h.store.get(K1)?.removed?.epoch).toBe(first)
    // читання між двома remove має право відновити
    expect(put(h, row(K1, 1), first)).toBe("written")
  })

  describe("a fresh non-divergent remove on an already removed slot (П15)", () => {
    const removedSlot = () => {
      const h = harness()
      put(h, row(K1, 1))
      remove(h, K1)
      const rE = h.now()
      return { h, rE }
    }

    it("remove then put with the same start epoch in one commit stays hidden", () => {
      const { h, rE } = removedSlot()
      h.write((s) => {
        h.store.remove(s, K1, rE)
        h.store.put(s, row(K1, 1), rE, false)
      })
      expect(h.store.get(K1)?.removed).toBeDefined()
    })

    it("put then remove with the same start epoch in one commit stays hidden", () => {
      const { h, rE } = removedSlot()
      h.write((s) => {
        h.store.put(s, row(K1, 1), rE, false)
        h.store.remove(s, K1, rE)
      })
      expect(h.store.get(K1)?.removed).toBeDefined()
    })

    it("remove then put with the same start epoch in separate commits stays hidden", () => {
      const { h, rE } = removedSlot()
      remove(h, K1, rE)
      expect(put(h, row(K1, 1), rE)).toBe("rejected absent-newer 2")
      expect(h.store.get(K1)?.removed).toBeDefined()
    })

    it("a put from a read started after the new mark still restores", () => {
      const { h, rE } = removedSlot()
      remove(h, K1, rE)
      const after = h.now()
      expect(put(h, row(K1, 1), after)).toBe("written")
      expect(h.store.get(K1)?.removed).toBeUndefined()
    })
  })

  // Доказ відсутності без запису — надгробок ключа зі свіжою епохою.
  it("buries a key without an entry at a fresh epoch: an older read is rejected, a later one writes", () => {
    const h = harness()
    const before = h.now()
    // Читання, що стартувало після старту доказу, але до його застосування.
    const between = before + 1
    h.session.epochs.next()
    remove(h, K1, before)
    expect(h.store.get(K1)).toBeUndefined()
    expect(h.session.epochs.buriedSince(keyId(OBJECT, K1), between)).toBe(true)
    expect(put(h, row(K1, 1), between)).toBe("rejected buried 2")
    expect(h.store.get(K1)).toBeUndefined()
    expect(put(h, row(K1, 1), h.now())).toBe("written")
  })

  it("buries no key without an entry under the defect absence-unrecorded", () => {
    const h = harness({ defects: new Set(["absence-unrecorded"]) })
    const before = h.now()
    remove(h, K1)
    expect(h.now()).toBe(before)
    expect(put(h, row(K1, 1), before)).toBe("written")
  })
})

describe("ObjectStore scope change under the horizon (I1)", () => {
  it("(a) K in T, an old read sees K in S, purgeScope(S), S pair tombstone evicted: values hidden, tail, horizon-hidden", () => {
    const h = harness({ limits: { tombstonesMax: 1 } })
    put(h, row(K1, 1, { org: T }))
    own(h, K1)
    const early = h.now()
    purgeScope(h, S)
    purgeScope(h, U) // витісняє надгробок пари S
    h.log.length = 0
    expect(put(h, row(K1, 2, { org: S }), early)).toBe(
      "hidden moved-into-marked"
    )
    const e = h.store.get(K1)
    expect(e?.stale.hidden).toBeDefined()
    expect(e && visibleRow(e)).toBeUndefined()
    expect(h.store.drainTail()).toEqual([K1])
    expect(h.log).toEqual([
      { kind: "horizon-hidden", object: "Catalog.Task", count: 1 },
    ])
  })

  it("(b) the same scenario without eviction writes nothing from the S read, hides the values and re-reads", () => {
    const h = harness()
    put(h, row(K1, 1, { org: T }))
    own(h, K1)
    h.store.drainTail()
    const early = h.now()
    purgeScope(h, S)
    h.log.length = 0
    expect(put(h, row(K1, 2, { org: S }), early)).toBe(
      "hidden moved-into-marked"
    )
    expect(h.store.get(K1)?.version).toBe(1)
    expect(h.store.get(K1)?.scope).toBe(T)
    expect(visibleRow(h.store.get(K1)!)).toBeUndefined()
    expect(h.store.drainTail()).toEqual([K1])
    expect(h.log).toEqual([
      { kind: "horizon-hidden", object: "Catalog.Task", count: 1 },
    ])
  })

  it("a removed slot returned in a buried scope by an older read stays removed", () => {
    const h = harness()
    put(h, row(K1, 1, { org: T }))
    remove(h, K1)
    const early = h.now()
    purgeScope(h, S)
    expect(put(h, row(K1, 2, { org: S }), early)).toBe("rejected buried")
    expect(h.store.get(K1)?.removed).toBeDefined()
  })

  // Рядок 16 звіту: «сховано» між «видалено» й рядком людині нічого не дає.
  it("a removed slot returned in a scope whose pair tombstone was evicted stays removed and is re-read", () => {
    const h = harness({ limits: { tombstonesMax: 1 } })
    put(h, row(K1, 1, { org: T }))
    remove(h, K1)
    h.store.drainTail()
    const early = h.now()
    purgeScope(h, S)
    purgeScope(h, U)
    expect(put(h, row(K1, 2, { org: S }), early)).toBe("rejected unproven")
    expect(h.store.get(K1)).toMatchObject({ row: undefined, stale: {} })
    expect(h.store.get(K1)?.removed).toBeDefined()
    expect(h.store.drainTail()).toEqual([K1])
  })

  // Рядок 2 звіту: витіснена позначка могла стосуватись і цього рядка. Ціна
  // хибного збігу кошика — один хвіст, а збережене значення лишається видимим.
  it("the same scope under a raised horizon: the row stays as it is and is re-read", () => {
    const h = harness({ limits: { tombstonesMax: 1, horizonBuckets: 1 } })
    put(h, row(K1, 1, { org: T }))
    own(h, K1)
    const early = h.now()
    purgeKeys(h, [K2])
    purgeKeys(h, [K3]) // один кошик: горизонт піднято для всіх
    h.store.drainTail()
    expect(put(h, row(K1, 2, { org: T }), early)).toBe("rejected unproven")
    expect(h.store.get(K1)).toMatchObject({ version: 1, stale: {} })
    expect(h.store.drainTail()).toEqual([K1])
    expect(put(h, row(K1, 2, { org: T }))).toBe("written")
  })
})

describe("visibleRow", () => {
  it("returns the values of a live row, undefined for removed and horizon-hidden", () => {
    const { h, early } = evictedK1()
    put(h, row(K2, 1))
    const live = h.store.get(K2)
    expect(live && visibleRow(live)).toMatchObject({ title: "t1" })
    put(h, row(K1, 1), early)
    const hiddenEntry = h.store.get(K1)
    expect(hiddenEntry?.row).toBeDefined()
    expect(hiddenEntry && visibleRow(hiddenEntry)).toBeUndefined()
    remove(h, K2)
    const removed = h.store.get(K2)
    expect(removed && visibleRow(removed)).toBeUndefined()
  })
})

describe("ObjectStore.purge", () => {
  it("purgeScope returns the removed slot too", () => {
    const h = harness()
    put(h, row(K1, 1))
    put(h, row(K2, 1))
    remove(h, K1)
    expect(purgeScope(h, S).sort()).toEqual([K1, K2].sort())
    expect(h.store.get(K1)).toBeUndefined()
  })

  it("a row that moved scopes is not purged with its old scope", () => {
    const h = harness()
    put(h, row(K1, 1, { org: S }))
    put(h, row(K1, 2, { org: T }))
    expect(purgeScope(h, S)).toEqual([])
    expect(h.store.get(K1)?.scope).toBe(T)
  })

  it("a scope-kind root: scopeOf is its id and purgeScope(id) removes it", () => {
    const h = harness({ entry: catalogEntry({ scopeColumn: "id" }) })
    put(h, row(K1, 1))
    expect(h.store.get(K1)?.scope).toBe(K1)
    expect(purgeScope(h, K1)).toEqual([K1])
    expect(h.store.get(K1)).toBeUndefined()
  })

  it("purgeScope buries the keys of the pair: a late read returning the row in another scope is rejected", () => {
    const h = harness()
    put(h, row(K1, 1, { org: S }))
    const early = h.now()
    purgeScope(h, S)
    expect(put(h, row(K1, 2, { org: T }), early)).toBe("rejected buried 2")
  })

  it("purgeKeys buries the keys: a late read does not bring them back", () => {
    const h = harness()
    const early = h.now()
    put(h, row(K1, 1))
    expect(purgeKeys(h, [K1, K3])).toEqual([K1])
    expect(put(h, row(K1, 1), early)).toBe("rejected buried 1")
    expect(put(h, row(K3, 1), early)).toBe("rejected buried 2")
  })
})

describe("the reason and `since` of a refusal", () => {
  /** The rights deny the pair T for the reads that started before now. */
  const denyT = (h: Harness) =>
    h.session.epochs.setBarrier({
      appliedEpoch: h.session.epochs.next(),
      denies: (_, scope) => scope === T,
      exempts: () => false,
      guards: () => true,
    })

  it("a denied pair is named apart from a buried one and has no `since`", () => {
    const h = harness()
    put(h, row(K1, 1, { org: S }))
    put(h, row(K2, 1, { org: T }))
    const early = h.now()
    denyT(h)
    expect(put(h, row(K3, 1, { org: T }), early)).toBe("rejected denied")
    expect(put(h, row(K2, 2, { org: T }), early)).toBe("rejected denied")
    expect(put(h, row(K1, 2, { org: T }), early)).toBe("hidden denied")
  })

  // Слот, новіший за читання, сильніший за надгробок пари: повтор його зніме.
  it("a newer slot gives its epoch over a buried pair", () => {
    const h = harness()
    const early = h.now()
    put(h, row(K1, 1, { org: S }))
    remove(h, K1)
    purgeScope(h, T)
    expect(put(h, row(K1, 2, { org: T }), early)).toBe(
      "rejected absent-newer 1"
    )
  })

  it("a tombstone the read has seen gives no `since` under a purged pair", () => {
    const h = harness()
    remove(h, K1)
    const later = h.now()
    purgeScope(h, S)
    expect(put(h, row(K1, 1), later)).toBe("rejected buried")
  })
})

describe("ObjectStore.own / disown", () => {
  it("disown of a removed slot leaves a tombstone: an old response returns no values", () => {
    const h = harness()
    const early = h.now()
    put(h, row(K1, 1))
    own(h, K1)
    remove(h, K1)
    disown(h, K1)
    expect(h.store.get(K1)).toBeUndefined()
    expect(put(h, row(K1, 1), early)).toBe("rejected buried 1")
    expect(h.store.get(K1)).toBeUndefined()
  })

  it("own before the entry exists creates nothing", () => {
    const h = harness()
    own(h, K1)
    expect(h.store.get(K1)).toBeUndefined()
    put(h, row(K1, 1))
    expect(h.store.get(K1)?.owners).toBe(0)
  })

  it("disown keeps the row while another owner holds it", () => {
    const h = harness()
    put(h, row(K1, 1))
    own(h, K1)
    own(h, K1)
    disown(h, K1)
    expect(h.store.get(K1)?.owners).toBe(1)
  })
})

describe("ObjectStore stale marks", () => {
  it("minVersion is not cleared by a lower version", () => {
    const h = harness()
    put(h, row(K1, 1))
    h.write((s) => h.store.markStale(s, [K1], 3))
    put(h, row(K1, 2))
    expect(h.store.get(K1)?.stale.minVersion).toBeDefined()
  })

  it("minVersion is not cleared by a read started before the mark", () => {
    const h = harness()
    put(h, row(K1, 1))
    const early = h.now()
    h.write((s) => h.store.markStale(s, [K1], 3))
    put(h, row(K1, 3), early)
    expect(h.store.get(K1)?.stale.minVersion).toBeDefined()
  })

  it("minVersion is cleared by a version ≥ v read after the mark", () => {
    const h = harness()
    put(h, row(K1, 1))
    h.write((s) => h.store.markStale(s, [K1], 3))
    put(h, row(K1, 3))
    expect(h.store.get(K1)?.stale.minVersion).toBeUndefined()
  })

  // Рядок 12 §5.14 спеки ядра: позначка запису без підтвердження бере епоху старту
  // польоту перечитування, а не `next()` у мить позначки.
  it("an unconfirmed-write mark takes the flight start epoch: a late answer of that flight with version ≥ v clears it", () => {
    const h = harness()
    h.write(() => h.session.acceptEpoch(EA, h.now()))
    put(h, inEpoch(row(K1, 1), EA))
    const since = h.now()
    // Строк перечитування сплив пізніше за його старт: епоха росте.
    h.write((s) => h.store.markStale(s, [K2], 9))
    h.write((s) => h.store.markUnconfirmed(s, K1, 2, EA, since))
    expect(h.store.get(K1)?.stale.minVersion).toMatchObject({
      v: 2,
      epoch: since,
    })
    put(h, inEpoch(row(K1, 2), EA), since)
    expect(h.store.get(K1)?.stale.minVersion).toBeUndefined()
  })

  it("an unconfirmed-write mark is not cleared by an answer of a lower version or of a flight started before it", () => {
    const h = harness()
    h.write(() => h.session.acceptEpoch(EA, h.now()))
    put(h, inEpoch(row(K1, 1), EA))
    const since = h.now()
    h.write((s) => h.store.markUnconfirmed(s, K1, 3, EA, since))
    put(h, inEpoch(row(K1, 2), EA), since)
    expect(h.store.get(K1)?.stale.minVersion).toBeDefined()
    put(h, inEpoch(row(K1, 3), EA), since - 1)
    expect(h.store.get(K1)?.stale.minVersion).toBeDefined()
  })

  it("disconnect is lifted only by a read started at or after the channel's join", () => {
    const h = held()
    put(h, row(K1, 1, { org: S }))
    put(h, row(K2, 1, { org: T }))
    gap(h)
    const beforeJoin = h.now()
    h.session.epochs.join(chOf(S))
    put(h, row(K1, 1, { org: S }), beforeJoin)
    expect(h.store.get(K1)?.stale.disconnect).toBeDefined()
    put(h, row(K1, 1, { org: S }))
    put(h, row(K2, 2, { org: T }))
    expect(h.store.get(K1)?.stale.disconnect).toBeUndefined()
    // Канал T не приєднався: його рядок лишається з позначкою.
    expect([...h.store.get(K2)!.stale.disconnect!.keys()]).toEqual([chOf(T)])
  })

  it("a join older than the mark does not lift it", () => {
    const h = held()
    put(h, row(K1, 1, { org: S }))
    h.session.epochs.join(chOf(S))
    gap(h, chOf(S))
    put(h, row(K1, 1, { org: S }))
    expect(h.store.get(K1)?.stale.disconnect).toBeDefined()
  })

  it("a row written by a read in a gap is marked with the gap and lifted after the join", () => {
    const h = held()
    h.session.epochs.join(chOf(S))
    gap(h, chOf(S))
    put(h, row(K1, 1, { org: S }))
    expect(h.store.get(K1)?.stale.disconnect?.get(chOf(S))).toBe(
      h.session.epochs.gapAt(chOf(S))
    )
    const beforeJoin = h.now()
    h.session.epochs.join(chOf(S))
    put(h, row(K1, 1, { org: S }), beforeJoin)
    expect(h.store.get(K1)?.stale.disconnect).toBeDefined()
    put(h, row(K1, 1, { org: S }))
    expect(h.store.get(K1)?.stale.disconnect).toBeUndefined()
  })

  it("a moved row keeps the mark of its old channel until that channel joins", () => {
    const h = held()
    put(h, row(K1, 1, { org: S }))
    gap(h)
    h.session.epochs.join(chOf(T))
    put(h, row(K1, 2, { org: T }))
    expect([...h.store.get(K1)!.stale.disconnect!.keys()]).toEqual([chOf(S)])
    h.session.epochs.join(chOf(S))
    put(h, row(K1, 2, { org: T }))
    expect(h.store.get(K1)?.stale.disconnect).toBeUndefined()
  })

  // Запис старого каналу рядок, що переїхав, перевіряє лише правилом 2
  // (`realtime.md` «Свіжість після розриву»): власний канал рядка тут доведено, тож його перевірка не затуляє.
  it("an old-channel mark of a moved row is not lifted by a read started before that channel's join", () => {
    const h = held()
    put(h, row(K1, 1, { org: S }))
    gap(h, chOf(S))
    const beforeJoin = h.now()
    h.session.epochs.join(chOf(S))
    put(h, row(K1, 2, { org: T }), beforeJoin)
    expect([...h.store.get(K1)!.stale.disconnect!.keys()]).toEqual([chOf(S)])
    put(h, row(K1, 2, { org: T }))
    expect(h.store.get(K1)?.stale.disconnect).toBeUndefined()
  })

  it("an old-channel mark of a moved row is not lifted by a join older than the mark", () => {
    const h = held()
    h.session.epochs.join(chOf(S))
    put(h, row(K1, 1, { org: S }))
    gap(h, chOf(S))
    put(h, row(K1, 2, { org: T }))
    expect([...h.store.get(K1)!.stale.disconnect!.keys()]).toEqual([chOf(S)])
  })

  it("a channel not held gets no gap: its rows stay unmarked, also when read after a connection gap", () => {
    const h = harness()
    h.session.epochs.hold(chOf(S))
    put(h, row(K1, 1, { org: S }))
    put(h, row(K2, 1, { org: T }))
    gap(h)
    expect(h.store.get(K1)?.stale.disconnect).toBeDefined()
    expect(h.store.get(K2)?.stale.disconnect).toBeUndefined()
    put(h, row(K2, 2, { org: T }))
    expect(h.store.get(K2)?.stale.disconnect).toBeUndefined()
  })

  it("a mark of a released channel is lifted by a read started at or after the release", () => {
    const h = held()
    put(h, row(K1, 1, { org: S }))
    gap(h, chOf(S))
    const beforeRelease = h.now()
    h.session.epochs.release(chOf(S))
    put(h, row(K1, 1, { org: S }), beforeRelease)
    expect(h.store.get(K1)?.stale.disconnect).toBeDefined()
    put(h, row(K1, 1, { org: S }))
    expect(h.store.get(K1)?.stale.disconnect).toBeUndefined()
  })

  it("markDisconnected with a channel marks only rows of that channel", () => {
    const h = held()
    put(h, row(K1, 1, { org: S }))
    put(h, row(K2, 1, { org: T }))
    h.write((s) => h.store.markDisconnected(s, channelOf, chOf(T)))
    expect(h.store.get(K1)?.stale.disconnect).toBeUndefined()
    expect(h.store.get(K2)?.stale.disconnect).toBeDefined()
  })

  it("every mark takes a new epoch", () => {
    const h = held({ limits: { seenMax: 1 } })
    put(h, row(K1, 1))
    let before = h.now()
    h.write((s) => h.store.markStale(s, [K1], 5))
    expect(h.store.get(K1)?.stale.minVersion?.epoch).toBeGreaterThan(before)
    before = h.now()
    h.write((s) => h.store.markDisconnected(s, channelOf))
    expect(h.store.get(K1)?.stale.disconnect?.get(chOf(S))).toBeGreaterThan(
      before
    )
    before = h.now()
    remove(h, K1)
    expect(h.store.get(K1)?.removed?.epoch).toBeGreaterThan(before)
    const { h: h2, early } = evictedK1()
    before = h2.now()
    put(h2, row(K1, 1), early)
    expect(h2.store.get(K1)?.stale.hidden?.epoch).toBeGreaterThan(before)
  })
})

describe("ObjectStore close", () => {
  it("session close drops rows and the tail", () => {
    const h = harness()
    const early = h.now()
    h.session.epochs.next()
    put(h, row(K1, 1))
    remove(h, K1, early)
    h.session.close("disposed", () => {})
    expect(h.store.get(K1)).toBeUndefined()
    expect(h.store.drainTail()).toEqual([])
  })
})

describe("a read that lifts `hidden` keeps only what it brought", () => {
  const E = "a".repeat(64)
  const lazy = (e: RowEntry) => ({
    notes: e.row?.values.notes,
    version: e.lazyVersions.get("notes"),
    epoch: e.lazyEpochs.get("notes"),
  })
  /** A card read of version 1, then `hide`; the start of a read before it. */
  const hidden = () => {
    const h = harness()
    put(h, { ...row(K1, 1, { notes: "old" }), versionEpoch: E }, h.now(), true)
    const before = h.now()
    h.write((s) => h.store.hideKeys(s, [K1]))
    return { h, before, e: h.store.get(K1)! }
  }
  const NONE = { notes: undefined, version: undefined, epoch: undefined }
  const OLD = { notes: "old", version: 1, epoch: E }

  it("a list read: the value, its version and its epoch are gone", () => {
    const { h, e } = hidden()
    put(h, { ...row(K1, 1), versionEpoch: E })
    expect(e.stale.hidden).toBeUndefined()
    expect(lazy(e)).toEqual(NONE)
    expect(visibleRow(e)).toMatchObject({ title: "t1" })
  })

  // Правило — про кожне поле, а не лише ліниве: інше значення так само старше
  // за позначку.
  it("a read without an ordinary column drops that value too", () => {
    const { h, e } = hidden()
    const values = frozenValues({ ref: K1, version: 1, org: S })
    put(h, { key: K1, version: 1, versionEpoch: E, values })
    expect(e.stale.hidden).toBeUndefined()
    expect(visibleRow(e)).toEqual({ ref: K1, version: 1, org: S })
  })

  it("a card read brings its own", () => {
    const { h, e } = hidden()
    const card = { ...row(K1, 2, { notes: "new" }), versionEpoch: E }
    put(h, card, h.now(), true)
    expect(lazy(e)).toEqual({ notes: "new", version: 2, epoch: E })
  })

  // Значення без версії — «поле не прочитане»: картка дочитує його сама.
  it("a list read that carries the lazy field: its value, but no version", () => {
    const { h, e } = hidden()
    put(h, { ...row(K1, 1, { notes: "new" }), versionEpoch: E })
    expect(e.stale.hidden).toBeUndefined()
    expect(lazy(e)).toEqual({ ...NONE, notes: "new" })
  })

  it("a read that does not lift, or finds no mark, keeps it", () => {
    const { h, e, before } = hidden()
    put(h, { ...row(K1, 1), versionEpoch: E }, before)
    expect(e.stale.hidden).toBeDefined()
    expect(lazy(e)).toEqual(OLD)
    const shown = harness()
    put(shown, { ...row(K1, 1, { notes: "old" }), versionEpoch: E }, 0, true)
    put(shown, { ...row(K1, 1), versionEpoch: E })
    expect(lazy(shown.store.get(K1)!)).toEqual(OLD)
  })
})
