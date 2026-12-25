import fc from "fast-check"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { runModel, runState } from "./core-model"
import { REVALIDATE_MS, type Step } from "./core-model-steps"
import { modelRun, pinRandomness, settleRuns } from "./core-support"
import { MARK_STEPS } from "./journal-oracle-mark"
import { runHeader, runJournal } from "./journal-oracle-runs"
import { JOURNAL_STEPS } from "./journal-oracle-steps"
import { POSTING_STEP, runPosting } from "./posting-model"
import { fixedRun } from "../../../../test/property-run"

/*
 * Випадковість усередині прогону — друге джерело після сида властивості: прогін,
 * що тягне справжній `Math.random` чи `crypto.randomUUID`, на закріпленому сиді
 * однаково давав би різні відповіді.
 */

const { random } = Math
const randomUUID = crypto.randomUUID.bind(crypto)
const drawn = { random: 0, ids: 0 }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  drawn.random = 0
  drawn.ids = 0
  Math.random = () => {
    drawn.random++
    return random()
  }
  crypto.randomUUID = () => {
    drawn.ids++
    return randomUUID()
  }
})
afterEach(async () => {
  await settleRuns()
  runState.pinnedRandom = true
  Math.random = random
  Reflect.deleteProperty(crypto, "randomUUID")
  vi.useRealTimers()
})

/** An own create draws a key, a join after a gap draws the jitter. */
const STEPS: readonly Step[] = [
  { t: "sub", v: 0 },
  { t: "answer", pick: 0, how: "ok", at: 0 },
  { t: "own", scope: 0, high: false },
  { t: "outage", steps: 2 },
  { t: "time", ms: 500 },
  { t: "join", ch: 0, recovered: false },
]
const coreRun = () =>
  modelRun(
    runModel(STEPS, false, "full", [], true, true, true, REVALIDATE_MS, false, {
      beforeWrite: false,
    })
  )

it("a run of the core model draws nothing past its seed", async () => {
  // Передумова: кроки справді тягнуть обидва джерела.
  runState.pinnedRandom = false
  await coreRun()
  expect(drawn.random).toBeGreaterThan(0)
  expect(drawn.ids).toBeGreaterThan(0)
  runState.pinnedRandom = true
  Object.assign(drawn, { random: 0, ids: 0 })
  await coreRun()
  expect(drawn).toEqual({ random: 0, ids: 0 })
})

// Тому раннер журналу випадковості не закріплює: крок, що її потягне, зробить
// цей тест червоним, і тоді прогонові потрібен `pinRandomness`.
it("a run of the journal model draws nothing at all", async () => {
  // Цей раннер веде ядро за `Date.now()`.
  vi.useFakeTimers()
  const runs = [JOURNAL_STEPS, MARK_STEPS].flatMap((steps) =>
    fc.sample(steps, fixedRun(1, 60))
  )
  for (const steps of runs) {
    await runJournal(steps, false)
    await runHeader(steps, false)
  }
  expect(drawn).toEqual({ random: 0, ids: 0 })
})

it("a run of the posting model draws nothing at all", async () => {
  const steps = fc.array(POSTING_STEP, { minLength: 40, maxLength: 40 })
  for (const run of fc.sample(steps, fixedRun(1, 60))) await runPosting(run)
  expect(drawn).toEqual({ random: 0, ids: 0 })
})

it("one seed gives one stream, and the restore gives the sources back", () => {
  const stream = (seed: number) => {
    const restore = pinRandomness(seed)
    try {
      return [Math.random(), crypto.randomUUID(), crypto.randomUUID()]
    } finally {
      restore()
    }
  }
  expect(stream(5)).toEqual(stream(5))
  expect(stream(5)).not.toEqual(stream(6))
  expect(new Set(stream(5)).size).toBe(3)
  expect(stream(5)[1]).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/
  )
  Math.random()
  crypto.randomUUID()
  expect(drawn).toEqual({ random: 1, ids: 1 })
})
