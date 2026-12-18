import fc from "fast-check"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { interruptWithin, modelRun, settleRuns } from "./core-support"
import { journalWriteModel } from "./journal-oracle-deps"
import { K1, createJournalRun } from "./journal-oracle-runner"
import {
  JOURNAL_STEPS,
  SCENARIOS,
  SCENARIO_STIMULI,
  TAIL_SCENARIOS,
  type Step,
} from "./journal-oracle-steps"
import {
  STIMULI,
  SUB_STIMULI,
  journalStimuli,
  resetJournalStimuli,
  stimulusHooks,
} from "./journal-oracle-tags"

/*
 * Модель журналу Б0 #864 (спека #810 §5.8, §5.14) над нинішнім `overlay.ts`.
 * Задача 1: раннер і кроки без суддів — властивість проходить, а закріплений
 * прогін дає кожен стимул В1–В23 і А1–А3. Лічильники стимулів тимчасові:
 * задача 2 замінює їх лічильниками суджень (Р-864-4).
 */

const BUDGET_MS = 300_000
const RUNS = Number(process.env.JOURNAL_MODEL_RUNS ?? 100)
/** The pinned seed of the journal model. */
const PINNED_SEED = 1

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(async () => {
  await settleRuns()
  vi.useRealTimers()
})

/**
 * One run of the model: every step on a fresh core, then close. The runner's
 * own health only, no judge: every call is a valid caller call (no
 * `TypeError`), and every `run` belongs to the one `pending` call of its key.
 */
async function runJournal(steps: readonly Step[], beforeWrite: boolean) {
  const run = await createJournalRun({ beforeWrite, hooks: [stimulusHooks] })
  try {
    for (const step of steps) await run.step(step)
  } finally {
    await run.close()
  }
  const thrown = run.calls.filter((c) => c.thrown !== undefined)
  expect(thrown.map((c) => String(c.thrown))).toEqual([])
  const unbound = run.runs.filter((r) => r.call === undefined)
  expect(unbound.map((r) => r.request.operation)).toEqual([])
  return run
}

const journalProperty = () =>
  fc.asyncProperty(JOURNAL_STEPS, fc.boolean(), (steps, beforeWrite) =>
    modelRun(runJournal(steps, beforeWrite)).then(() => undefined)
  )

describe("journal model (Б0 #864): the runner and the steps", () => {
  it(
    "the property runs on a random seed",
    async () => {
      await fc.assert(journalProperty(), {
        numRuns: RUNS,
        ...interruptWithin(BUDGET_MS),
      })
    },
    BUDGET_MS
  )

  it(
    "the pinned run gives every stimulus В1–В23, А1–А3",
    async () => {
      resetJournalStimuli()
      await fc.assert(journalProperty(), {
        seed: PINNED_SEED,
        numRuns: RUNS,
        ...interruptWithin(BUDGET_MS),
      })
      for (const s of [...STIMULI, ...SUB_STIMULI])
        expect(journalStimuli[s], `no stimulus ${s}`).toBeGreaterThan(0)
    },
    BUDGET_MS
  )

  // Спрямований сценарій кожного В і А дає свій стимул сам по собі: генератор
  // лише домішує його до випадкових кроків.
  it.each([...Object.entries(SCENARIOS), ...Object.entries(TAIL_SCENARIOS)])(
    "the scenario %s gives its stimuli",
    async (name, steps) => {
      resetJournalStimuli()
      for (const beforeWrite of [false, true])
        await runJournal(steps, beforeWrite)
      for (const s of SCENARIO_STIMULI[name]!)
        expect(journalStimuli[s], `${name}: no stimulus ${s}`).toBeGreaterThan(
          0
        )
    }
  )

  // Р-864-3 (б) судить за автором останнього запису поля на фейку: журнал
  // записів називає власний `run` (і той, що закомітив перед `unavailable`) і
  // чужий запис.
  it("the write log names the author and version of every fake write", async () => {
    const run = await runJournal(
      [
        ...SCENARIOS.ownAgainst!,
        { t: "field", k: 0, field: "title", value: "a", base: "shown" },
        { t: "answer", pick: 0, how: "committed" },
      ],
      false
    )
    const titles = run.writes
      .filter((w) => w.key === K1 && "title" in w.values)
      .slice(-3)
      .map((w) => [
        w.author === "foreign" ? "foreign" : w.author.outcome,
        w.values.title,
      ])
    expect(titles).toEqual([
      ["foreign", "b"],
      ["ok", "c"],
      ["command.unavailable", "a"],
    ])
    const versions = run.writes.map((w) => w.version)
    expect(versions).toEqual([...versions].sort((a, b) => a - b))
    // Версія запису — та, на якій фейк має саме ці значення полів.
    for (const w of run.writes) {
      const row = run.fake.row("Catalog.Task", w.key, w.version)
      expect(row?.version).toBe(w.version)
      for (const [f, v] of Object.entries(w.values))
        expect(row?.values[f]).toEqual(v)
    }
    const last = run.writes[run.writes.length - 1]!
    expect(last.author !== "foreign" && last.author.committed).toBe(true)
    expect(run.fake.row("Catalog.Task", K1)!.version).toBe(last.version)
  })

  // В18 «заміна `unknown` попередника клітинки не змінює» потребує
  // наступника, що ще летить: без утриманого перечитування він уже осів
  // відмовою передперевірки, і стимулу немає.
  it("an unknown predecessor whose successor already settled gives no В18.unknown", async () => {
    resetJournalStimuli()
    const f = (value: string): Step => ({
      t: "field",
      k: 0,
      field: "title",
      value,
      base: "shown",
    })
    await runJournal(
      [
        { t: "drain" },
        f("b"),
        f("c"),
        { t: "answer", pick: 0, how: "unavailable" },
        { t: "tick" },
        f("a"),
        { t: "act", back: 2, act: "dismiss", from: "now", source: "status" },
      ],
      false
    )
    expect(journalStimuli["В17"]).toBeGreaterThan(0)
    expect(journalStimuli["В18.unknown"]).toBe(0)
  })

  it("every stimulus has a directed scenario", () => {
    const named = new Set(Object.values(SCENARIO_STIMULI).flat())
    expect([...STIMULI, ...SUB_STIMULI].filter((s) => !named.has(s))).toEqual(
      []
    )
    expect(Object.keys(SCENARIO_STIMULI).sort()).toEqual(
      [...Object.keys(SCENARIOS), ...Object.keys(TAIL_SCENARIOS)].sort()
    )
  })
})

/**
 * Ж1–Ж4 (`createWriteModel`) in the journal runner: header steps only, a
 * final drain and `judgeEnd`, then close.
 */
async function runHeader(steps: readonly Step[], beforeWrite: boolean) {
  const model = journalWriteModel()
  const run = await createJournalRun({ beforeWrite, hooks: [model.hooks] })
  try {
    for (const step of steps) await run.step(step)
    await run.step({ t: "drain" })
    model.end()
  } finally {
    await run.close()
  }
  model.closed()
  expect(model.violations).toEqual([])
  return run
}

const HEADER_STEPS = JOURNAL_STEPS.map((steps) =>
  steps.filter((s) => s.t !== "line")
)

describe("journal model (Б0 #864): Ж1–Ж4 on header steps", () => {
  it.each([...Object.entries(SCENARIOS), ...Object.entries(TAIL_SCENARIOS)])(
    "Ж1–Ж4 hold on the scenario %s",
    async (_name, steps) => {
      for (const beforeWrite of [false, true])
        await runHeader(
          steps.filter((s) => s.t !== "line"),
          beforeWrite
        )
    }
  )

  it(
    "Ж1–Ж4 hold on random header steps",
    async () => {
      await fc.assert(
        fc.asyncProperty(HEADER_STEPS, fc.boolean(), (steps, beforeWrite) =>
          modelRun(runHeader(steps, beforeWrite)).then(() => undefined)
        ),
        { numRuns: RUNS, ...interruptWithin(BUDGET_MS) }
      )
    },
    BUDGET_MS
  )
})
