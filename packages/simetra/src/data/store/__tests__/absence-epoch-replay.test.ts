import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { modelRun, seededRandom, settleRuns } from "./core-support"
import { REVALIDATE_MS, type Step } from "./core-model-steps"
import { runModel, runState } from "./core-model"

/*
 * Контрприклад з 11 кроків моделі запису (`client-data.md` «Сховища, власність
 * рядка й версія», «Відсутній рядок»). Доказ відсутності
 * ключа без запису (`answer: missing`) мусить лишити надгробок зі свіжою
 * епохою; без нього старіше читання садить рядок, якого сервер суб'єкту вже не
 * показує. Джитер ядра йде з LCG із засівом 35.
 */

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(async () => {
  await settleRuns()
  vi.useRealTimers()
})

const COUNTEREXAMPLE = [
  { t: "sub", v: 0 },
  { t: "write", k: 0, lazy: false, base: 0, based: true, same: false },
  { t: "answer", pick: 0, how: "stale", at: 0 },
  { t: "slow", v: 1 },
  { t: "outage", steps: 2 },
  { t: "answer", pick: 0, how: "missing", at: 0 },
  { t: "sub", v: 5 },
  { t: "time", ms: 500 },
  { t: "join", ch: 0, recovered: false },
  { t: "preload", v: 11, short: false },
  { t: "answer", pick: 4, how: "missing", at: 0 },
] as Step[]

const SEED = 35
const SEEDS = Array.from({ length: 60 }, (_, i) => i + 1)

const replay = async (
  seed: number,
  defects: Parameters<typeof runModel>[3]
) => {
  const real = Math.random
  runState.pinnedRandom = false
  Math.random = seededRandom(seed)
  try {
    await modelRun(
      runModel(
        COUNTEREXAMPLE,
        false,
        "scroll",
        defects,
        true,
        true,
        true,
        REVALIDATE_MS,
        false,
        {
          beforeWrite: false,
        }
      )
    )
  } finally {
    Math.random = real
  }
}

const failure = async (
  seed: number,
  defects: Parameters<typeof runModel>[3]
) => {
  try {
    await replay(seed, defects)
  } catch (e) {
    await settleRuns()
    return String((e as Error).message)
  }
  await settleRuns()
  return undefined
}

describe("absence epoch replay", () => {
  it("holds the 11-step counterexample under the pinned jitter", async () => {
    await replay(SEED, [])
  })

  it("is green for every seed of the range without the defect", async () => {
    for (const seed of SEEDS)
      expect(await failure(seed, []), `seed ${seed}`).toBeUndefined()
  })

  it("goes red under absence-unrecorded (the pair is not falsely green)", async () => {
    const red: string[] = []
    for (const seed of SEEDS) {
      const message = await failure(seed, ["absence-unrecorded"])
      if (message !== undefined) red.push(`${seed}: ${message.split("\n")[0]}`)
    }
    expect(red.length, "no seed of the range turned red").toBeGreaterThan(0)
    expect(red.join("\n")).toContain("view 0 composition")
    expect(await failure(SEED, ["absence-unrecorded"])).toContain(
      "view 0 composition"
    )
  })
})
