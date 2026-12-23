import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import fc from "fast-check"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseFinding } from "../../../scripts/model-search/report.mts"
import { runsFromEnv, seedModeFromEnv } from "./property-run"

/** The module reads the switch once, at import: every case imports it anew. */
async function withEnv(env: Record<string, string>) {
  vi.resetModules()
  for (const name of [
    "CORE_MODEL_SEED",
    "CORE_MODEL_RUNS",
    "CORE_MODEL_FINDINGS",
    "CORE_MODEL_LIMIT_SECONDS",
  ])
    vi.stubEnv(name, env[name])
  return import("./property-run")
}

const PIN = { seed: 7, runs: 50 }

beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe("the switch of the property runs", () => {
  it("pins the seed and the runs without CORE_MODEL_SEED", async () => {
    const { innerSeed, propertyRun, searching } = await withEnv({})
    const run = propertyRun("p", PIN)
    expect(run).toEqual({ seed: 7, numRuns: 50 })
    expect(innerSeed(run, 35)).toBe(35)
    expect(searching).toBe(false)
  })

  it("draws a new seed for every property of a search, the inner one too", async () => {
    const { innerSeed, propertyRun, searching } = await withEnv({
      CORE_MODEL_SEED: "random",
      CORE_MODEL_RUNS: "900",
    })
    const runs = [propertyRun("p", PIN), propertyRun("p", PIN)]
    expect(new Set([7, ...runs.map((r) => r.seed)]).size).toBe(3)
    expect(runs.map((r) => r.numRuns)).toEqual([900, 900])
    expect(innerSeed(runs[0]!, 35)).toBe(runs[0]!.seed)
    expect(searching).toBe(true)
  })

  it("replays the seed of an issue", async () => {
    const { propertyRun, searching } = await withEnv({ CORE_MODEL_SEED: "42" })
    expect(propertyRun("p", PIN).seed).toBe(42)
    expect(searching).toBe(true)
  })

  it("never moves a run fixed on its seed", async () => {
    const { fixedRun } = await withEnv({
      CORE_MODEL_SEED: "random",
      CORE_MODEL_RUNS: "900",
    })
    expect(fixedRun(7, 50)).toEqual({ seed: 7, numRuns: 50 })
  })

  it("grows the time budget with the runs and never shrinks it", async () => {
    const more = await withEnv({ CORE_MODEL_RUNS: "500" })
    expect(more.budgetFor(1000, 50)).toBe(10_000)
    const less = await withEnv({ CORE_MODEL_RUNS: "5" })
    expect(less.budgetFor(1000, 50)).toBe(1000)
  })

  it("shares the time limit of the search between the properties of a file", async () => {
    const { budgetFor, propertyRun } = await withEnv({
      CORE_MODEL_SEED: "random",
      CORE_MODEL_LIMIT_SECONDS: "100",
    })
    const budget = budgetFor(1000, 50, 4)
    expect(budget).toBe(20_000)
    const runs = Array.from({ length: 4 }, () => propertyRun("p", PIN))
    for (const run of runs)
      expect(run).toMatchObject({
        interruptAfterTimeLimit: 18_000,
        markInterruptAsFailure: true,
      })
    expect(() => propertyRun("fifth", PIN)).toThrow(
      "property-run.too-many-properties"
    )
  })

  it("ignores the time limit on the pinned seeds", async () => {
    const { budgetFor, propertyRun } = await withEnv({
      CORE_MODEL_LIMIT_SECONDS: "100",
    })
    expect(budgetFor(1000, 50, 4)).toBe(1000)
    expect(propertyRun("p", PIN)).toEqual({ seed: 7, numRuns: 50 })
  })

  it.each(["Random", "rand", "0", "1.5", "4294967296"])(
    "refuses CORE_MODEL_SEED=%s",
    (raw) => {
      expect(() => seedModeFromEnv(raw)).toThrow("property-run.bad-seed")
    }
  )

  it.each(["abc", "0", "-3", "1.5"])("refuses %s runs", (raw) => {
    expect(() => runsFromEnv("CORE_MODEL_RUNS", raw, 5)).toThrow(
      "property-run.bad-runs"
    )
  })
})

describe("the finding of a search", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "property-run-"))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const search = () =>
    withEnv({ CORE_MODEL_SEED: "random", CORE_MODEL_FINDINGS: dir })
  const files = () => readdirSync(dir)

  it("is written with the seed and the path that replay it, and the test is red", async () => {
    const { propertyRun } = await search()
    const small = fc.property(fc.nat(1000), (n) => {
      if (n >= 100) throw new Error(`too big: ${n}`)
    })
    expect(() =>
      fc.assert(small, propertyRun("nat/small", { seed: 1, runs: 1000 }))
    ).toThrow(/Counterexample: \[100\]/)
    expect(files()).toHaveLength(1)
    const found = JSON.parse(readFileSync(join(dir, files()[0]!), "utf8")) as {
      seed: number
      path: string
    }
    expect(found).toMatchObject({
      property: "nat/small",
      file: "packages/simetra/test/property-run.test.ts",
      error: "too big: 100",
      counterexample: "[100]",
    })
    // Скрипт issue приймає рівно те, що пише помічник.
    expect(parseFinding("f", JSON.stringify(found))).toEqual(found)
    const { seed, path } = found
    const replay = fc.check(small, { seed, path, endOnFailure: true })
    expect(replay.counterexample).toEqual([100])
  })

  it("keeps the violations vitest shortens in its message", async () => {
    const { findingOf } = await search()
    const violations = ["step 1: the first rule", "step 2: the second rule"]
    const out = fc.check(
      fc.property(fc.nat(), () => expect(violations).toEqual([])),
      { seed: 1, path: "0" }
    )
    expect(findingOf("p", out)!.error).toContain("step 2: the second rule")
  })

  it("is the counterexample found before the time limit, not shrunk to the end", async () => {
    const { propertyRun } = await withEnv({
      CORE_MODEL_SEED: "random",
      CORE_MODEL_FINDINGS: dir,
      CORE_MODEL_LIMIT_SECONDS: "1",
    })
    const slow = fc.asyncProperty(
      fc.array(fc.nat(), { minLength: 5 }),
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 100))
        throw new Error("always")
      }
    )
    await expect(
      fc.assert(slow, propertyRun("cut", { seed: 1, runs: 10 }))
    ).rejects.toThrow("Property failed")
    expect(files()).toEqual([expect.stringMatching(/^cut-\d+\.json$/)])
  })

  it("is absent for a run the time limit interrupted: only the interruption is recorded", async () => {
    const { propertyRun } = await search()
    await expect(
      fc.assert(
        fc.asyncProperty(fc.nat(), async () => {
          await new Promise((resolve) => setTimeout(resolve, 5))
        }),
        {
          ...propertyRun("slow", { seed: 1, runs: 100_000 }),
          interruptAfterTimeLimit: 30,
          markInterruptAsFailure: true,
        }
      )
    ).rejects.toThrow(/interrupted/i)
    expect(files()).toEqual([expect.stringMatching(/^slow-\d+\.interrupted$/)])
  })
})
