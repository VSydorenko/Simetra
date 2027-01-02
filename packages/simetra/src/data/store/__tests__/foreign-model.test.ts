import fc from "fast-check"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  budgetFor,
  innerSeed,
  propertyRun,
  searching,
} from "../../../../test/property-run"
import type { DefectFlag } from "../defects"
import {
  interruptWithin,
  modelRun,
  pinRandomness,
  settleRuns,
} from "./core-support"
import {
  FOREIGN_ORACLES,
  FOREIGN_STEPS,
  emptyForeignCounters,
  foreignCounters,
  runForeign,
} from "./foreign-model"

const RUNS = 400
const BUDGET_MS = budgetFor(60_000, RUNS, 1)
let restore: () => void = () => {}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  Object.assign(foreignCounters, emptyForeignCounters())
})
afterEach(async () => {
  await settleRuns()
  restore()
  vi.useRealTimers()
})

const property = (defects: readonly DefectFlag[] = []) =>
  fc.asyncProperty(FOREIGN_STEPS, (steps) =>
    modelRun(runForeign(steps, defects))
  )

it(
  "a list ordered through references: no lost value, no lost row, no moved row",
  async () => {
    const params = propertyRun("foreign-model/list", { seed: 1784, runs: RUNS })
    restore = pinRandomness(innerSeed(params, true))
    await fc.assert(property(), { ...params, ...interruptWithin(BUDGET_MS) })
    if (searching) return
    for (const [state, times] of Object.entries(foreignCounters))
      expect(times, state).toBeGreaterThan(0)
  },
  BUDGET_MS
)

// Кожен інваріант — зі своїм дефектом, і впасти має саме його оракул.
const CAUGHT_BY: readonly [DefectFlag, keyof typeof FOREIGN_ORACLES][] = [
  ["path-loss-keeps-values", "leak"],
  ["path-loss-keeps-reads", "leak"],
  ["unread-cell-as-empty", "rows"],
  ["reread-changes-layout", "moved"],
  ["missing-cells-unread", "unread"],
  ["older-read-wins", "truth"],
]
it.skipIf(searching).each(CAUGHT_BY)(
  "turns red with the defect %s",
  async (defect, oracle) => {
    restore = pinRandomness(true)
    const out = await fc.check(property([defect]), {
      ...propertyRun(`foreign-model/${defect}`, { seed: 1784, runs: RUNS }),
      endOnFailure: true,
    })
    expect(String(out.errorInstance)).toContain(FOREIGN_ORACLES[oracle])
  },
  BUDGET_MS
)
