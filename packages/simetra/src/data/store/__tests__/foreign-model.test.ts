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
    // Ці стани мають власні випадки нижче: закріплений сид їх може не зачепити.
    const own = ["pastFullEnd", "queuedOwnEdit"]
    for (const [state, times] of Object.entries(foreignCounters))
      if (!own.includes(state)) expect(times, state).toBeGreaterThan(0)
  },
  BUDGET_MS
)

it("the only row the oracle lets go unsaid: past the proved end of full pages, without a signal", async () => {
  await runForeign([
    { t: "move", deal: 4, client: 1 },
    { t: "page" },
    { t: "page" },
    { t: "page" },
    { t: "move", deal: 4, client: 5 },
    { t: "touch", deal: 1 },
    { t: "page" },
  ])
  expect(foreignCounters.pastFullEnd).toBe(1)
})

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

it("a shown row that moved away and came back is no end: the rows after it are not let go", async () => {
  await runForeign([
    { t: "rights", isGiven: false },
    { t: "refresh" },
    { t: "move", deal: 6, client: 1 },
    { t: "page" },
    { t: "touch", deal: 1 },
    { t: "move", deal: 6, client: 3 },
  ])
  expect(foreignCounters.pastFullEnd).toBe(0)
})

it("a second own edit that waited for the key: the cell is the one of the row the server has", async () => {
  await runForeign([
    { t: "overtake", to: 0 },
    { t: "stop", isOn: true },
    { t: "own", deal: 1, client: 1, isLate: true },
    { t: "overtake", to: 11 },
    { t: "page" },
    { t: "overtake", to: 0 },
    { t: "rename", client: 1, to: 0 },
    { t: "own", deal: 1, client: 1, isLate: false },
  ])
  expect(foreignCounters.queuedOwnEdit).toBe(1)
})
