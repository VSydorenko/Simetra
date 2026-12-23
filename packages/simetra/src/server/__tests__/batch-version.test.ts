import { describe, expect, it } from "vitest"
import {
  Chain,
  OpVersion,
  chainStep,
  type OperationFacts,
  type Reconciliation,
} from "../batch-version"

/**
 * Перебір згортки версій (`docs/architecture/posting.md` «Операції й пакет»):
 * усі пакети до трьох операцій над одним ключем. Оракул — окрема модель рядка з
 * версіями, а не сама згортка: жодна операція, що пише, не виконується на
 * версії, не звіреній у цьому ланцюгу.
 */

const CLIENT_VERSION = 10

interface Sym {
  name: string
  facts: OperationFacts
}
const sym = (
  name: string,
  action: OperationFacts["action"],
  own: boolean,
  reconciliation: Reconciliation = "version",
  writes = true
): Sym => ({
  name,
  facts: {
    action,
    ownVersion: own,
    expectedValues: reconciliation === "fields",
    reconciliation,
    writes,
  },
})

const ALPHABET: Sym[] = [
  sym("create", "create", false),
  sym("updV", "update", true),
  sym("updF", "update", true, "fields"),
  sym("updN", "update", false),
  sym("postV", "post", true),
  sym("postN", "post", false),
  sym("unpostV", "unpost", true),
  sym("unpostN", "unpost", false),
  sym("mdV", "markDeletion", true),
  sym("mdN", "markDeletion", false),
  sym("actNoEffV", "customAction", true, "version", false),
  sym("actNoEffN", "customAction", false, "version", false),
  sym("actEffV", "customAction", true),
  sym("actEffN", "customAction", false),
]

const batches = (max: number): Sym[][] => {
  const out: Sym[][] = []
  const grow = (prefix: Sym[]) => {
    if (prefix.length > 0) out.push(prefix)
    if (prefix.length === max) return
    for (const s of ALPHABET) grow([...prefix, s])
  }
  grow([])
  return out
}

/** Рядок бази на старті: немає, свіжий (версія клієнта) чи застарілий. */
const STARTS: (number | undefined)[] = [undefined, CLIENT_VERSION, 11]

/**
 * Поблажливий виконавець: версію успадковує завжди, а чесність перевіряє
 * сам. `true` — порушення: запис на непідтвердженій версії чи без версії.
 */
function violates(batch: Sym[], start: number | undefined): boolean {
  let row = start
  const verified = new Set<number>()
  let last: number | undefined
  for (const { facts } of batch) {
    if (facts.action === "create") {
      if (row !== undefined) return false
      row = 1
      verified.add(1)
      last = 1
      continue
    }
    if (row === undefined) return false
    const used = facts.ownVersion ? CLIENT_VERSION : last
    if (used === undefined) return true
    const byFields = facts.reconciliation === "fields"
    if (!byFields && used !== row) return false
    if (!facts.ownVersion && facts.writes && !verified.has(row)) return true
    const base = !byFields && (verified.has(row) || facts.ownVersion)
    if (base) verified.add(row)
    if (facts.writes) {
      row += 1
      if (base) verified.add(row)
    }
    last = row
  }
  return false
}

function accepts(batch: Sym[]): boolean {
  let prev: boolean | undefined
  for (const { facts } of batch) {
    const step = chainStep(prev, facts)
    if ("refusal" in step) return false
    prev = step.verified
  }
  return true
}

describe("the batch version rule over every batch of up to three operations", () => {
  const all = batches(3)

  it("covers the whole alphabet", () => {
    expect(all.length).toBe(
      ALPHABET.length + ALPHABET.length ** 2 + ALPHABET.length ** 3
    )
  })

  it("accepts a batch only when no write runs on an unverified version", () => {
    const unsafe = all
      .filter(accepts)
      .filter((b) => STARTS.some((s) => violates(b, s)))
      .map((b) => b.map((s) => s.name).join(","))
    expect(unsafe).toEqual([])
  })

  it("refuses a batch only when a write would run on an unverified version", () => {
    const needless = all
      .filter((b) => !accepts(b))
      .filter((b) => !STARTS.some((s) => violates(b, s)))
      .map((b) => b.map((s) => s.name).join(","))
    expect(needless).toEqual([])
  })

  it("refuses expectedValues without an own version", () => {
    expect(
      chainStep(true, {
        action: "update",
        ownVersion: false,
        expectedValues: true,
        reconciliation: "fields",
        writes: true,
      })
    ).toEqual({ refusal: "values-without-version" })
  })
})

// `docs/architecture/posting.md` «Операції й пакет»: рядок між операціями пакета змінила платформа.
describe("a platform change of the row between the operations of a batch", () => {
  const row = {
    object: { kind: "Catalog", name: "Client" },
    id: "11111111-1111-4111-8111-11111111111a",
  }
  const update = (
    expectedVersion?: number,
    reconciliation: Reconciliation = "version"
  ) => ({
    ...row,
    action: "update" as const,
    reconciliation,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
    ...(reconciliation === "fields" ? { expectedValues: {} } : {}),
  })
  /** Носій після операції, що лишила рядок у версії 5. */
  const heldAt5 = (reconciliation?: Reconciliation) => {
    const chain = new Chain()
    OpVersion.begin(chain, update(4, reconciliation))!.record(5)
    return chain
  }
  const versionOf = (chain: Chain, expectedVersion?: number) =>
    OpVersion.begin(chain, update(expectedVersion))?.next()

  it.each<[string, number, number]>([
    ["moves with a change made on it", 5, 7],
    ["stays when someone changed the row before the platform", 6, 5],
  ])("the inherited version %s", (_, before, version) => {
    const chain = heldAt5()
    chain.platformChanged(row, before, 7)
    expect(versionOf(chain)).toBe(version)
  })

  it.each<[string, number, number]>([
    ["the version before the change becomes the one after it", 5, 7],
    ["an older version goes to the core as it is", 3, 3],
    ["a newer version goes to the core as it is", 6, 6],
  ])("an own version: %s", (_, own, version) => {
    const chain = new Chain()
    chain.platformChanged(row, 5, 7)
    expect(versionOf(chain, own)).toBe(version)
    // `delete`, `publish`, `unpublish`: поза згорткою, те саме правило.
    expect(chain.own({ ...row, expectedVersion: own })).toBe(version)
  })

  it("the id in another case is the same row", () => {
    const chain = new Chain()
    chain.platformChanged({ ...row, id: row.id.toUpperCase() }, 5, 7)
    expect(versionOf(chain, 5)).toBe(7)
  })

  it.each<[string, number, number]>([
    ["two changes in a row are one", 7, 9],
    ["a change between them by someone else breaks the pair", 8, 5],
  ])("%s", (_, before, version) => {
    const chain = new Chain()
    chain.platformChanged(row, 5, 7)
    chain.platformChanged(row, before, 9)
    expect(versionOf(chain, 5)).toBe(version)
  })

  it("gives an operation without a version nothing to inherit", () => {
    const chain = new Chain()
    chain.platformChanged(row, 5, 7)
    expect(OpVersion.begin(chain, update())).toBeUndefined()
  })

  it("does not verify an unverified chain", () => {
    const chain = heldAt5("fields")
    chain.platformChanged(row, 5, 7)
    expect(OpVersion.begin(chain, update())).toBeUndefined()
  })
})
