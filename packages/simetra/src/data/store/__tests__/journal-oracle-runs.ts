import { expect } from "vitest"
import { journalWriteModel } from "./journal-oracle-deps"
import { journalJudges } from "./journal-oracle-judged"
import {
  createJournalRun,
  type JournalFacts,
  type JournalHooks,
} from "./journal-oracle-runner"
import type { Step } from "./journal-oracle-steps"
import { pinRandomness } from "./core-support"

/*
 * Один прогін моделі журналу з суддями: НТП, І-поле й дії на кожному кроці
 * (`runJournal`) і вони ж разом з Ж1–Ж4 лише з шапкою (`runHeader`).
 */

/**
 * The seed of the jitter and of the ids of every run; the search puts the seed
 * of the property here, so its counterexample replays.
 */
export const journalRandom = { seed: true as boolean | number }

/**
 * One run of the model: every step on a fresh core, then close. The judges
 * see every step; the runner's own health too: every call is a valid caller
 * call (no `TypeError`), and every `run` belongs to the one `pending` call of
 * its key.
 */
export async function runJournal(
  steps: readonly Step[],
  beforeWrite: boolean,
  observer: (facts: JournalFacts) => JournalHooks = () => ({})
) {
  const judges = journalJudges()
  const restore = pinRandomness(journalRandom.seed)
  const run = await createJournalRun({
    beforeWrite,
    hooks: [judges.hooks, observer],
  })
  try {
    for (const step of steps) await run.step(step)
  } finally {
    await run.close()
    restore()
  }
  const thrown = run.calls.filter((c) => c.thrown !== undefined)
  expect(thrown.map((c) => String(c.thrown))).toEqual([])
  const unbound = run.runs.filter((r) => r.call === undefined)
  expect(unbound.map((r) => r.request.operation)).toEqual([])
  expect(judges.violations).toEqual([])
  judges.finish()
  return run
}

/**
 * Ж1–Ж4 (`createWriteModel`) in the journal runner: header steps only, a
 * final drain and `judgeEnd`, then close.
 */
export async function runHeader(steps: readonly Step[], beforeWrite: boolean) {
  const judges = journalJudges()
  // НВП — це Ж3: кожна його перевірка — судження над міченими викликами.
  const model = journalWriteModel((calls) => judges.credit(calls, "НВП (Ж3)"))
  const restore = pinRandomness(journalRandom.seed)
  const run = await createJournalRun({
    beforeWrite,
    hooks: [model.hooks, judges.hooks],
  })
  try {
    for (const step of steps) await run.step(step)
    await run.step({ t: "drain" })
    model.end()
  } finally {
    await run.close()
    restore()
  }
  model.closed()
  expect(model.violations).toEqual([])
  expect(judges.violations).toEqual([])
  judges.finish()
  return run
}
