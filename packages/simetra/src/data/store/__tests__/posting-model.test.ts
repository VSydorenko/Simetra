import fc from "fast-check"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  budgetFor,
  propertyRun,
  searching,
} from "../../../../test/property-run"
import { interruptWithin, modelRun, settleRuns } from "./core-support"
import {
  POSTING_STEP,
  emptyPostingCounters,
  postingCounters,
  runPosting,
} from "./posting-model"

const RUNS = 300
const BUDGET_MS = budgetFor(60_000, RUNS, 1)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  Object.assign(postingCounters, emptyPostingCounters())
})
afterEach(async () => {
  await settleRuns()
  vi.useRealTimers()
})

it(
  "the commands of posting keep their packages and the input of the user",
  async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(POSTING_STEP, { minLength: 10, maxLength: 60, size: "max" }),
        (steps) => modelRun(runPosting(steps))
      ),
      {
        ...propertyRun("posting-model/commands", { seed: 1, runs: RUNS }),
        ...interruptWithin(BUDGET_MS),
      }
    )
    if (searching) return
    for (const [state, times] of Object.entries(postingCounters))
      expect(times, state).toBeGreaterThan(0)
  },
  BUDGET_MS
)
