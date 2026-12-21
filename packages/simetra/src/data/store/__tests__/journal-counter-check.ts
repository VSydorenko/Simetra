import { expect } from "vitest"
import { JOURNAL_COUNTER_BASE } from "./journal-counter-base"
import { writeCounters } from "./journal-model"
import { journalJudgements } from "./journal-oracle-judged"

/*
 * Звірка лічильників закріплених прогонів із базою `journal-counter-base.ts`
 * (#865, тимчасово). Викликається одразу після властивості: дальші сценарії
 * того самого тесту й наступний `reset…` змінюють ті самі лічильники.
 */

/** The run count the base was taken with. */
export const BASE_RUNS = 100

/** The non-zero counts under a counter, by path and in a stable order. */
const countsOf = (counter: unknown, path = ""): string[] => {
  if (typeof counter === "number")
    return counter === 0 ? [] : [`${path || "count"} ${counter}`]
  return Object.entries(counter as Readonly<Record<string, unknown>>)
    .flatMap(([name, value]) =>
      countsOf(value, path === "" ? name : `${path}.${name}`)
    )
    .sort()
}

const rowsOf = (group: string, counters: Readonly<Record<string, unknown>>) =>
  Object.entries(counters).map(([name, counter]) => [
    `${group} ${name}`,
    countsOf(counter).join(", "),
  ])

/** The judgement counters of the plan: steps with `demandingBy`, `firedBy`, `cells`. */
export const judgementCounts = (): Record<string, string> =>
  Object.fromEntries([
    ...rowsOf("step", journalJudgements.steps),
    ...rowsOf("firedBy", journalJudgements.firedBy),
    ...rowsOf("cell", journalJudgements.cells),
  ])

/** The counters of Ж1–Ж4. */
export const writeCounts = (): Record<string, string> =>
  Object.fromEntries(rowsOf("write", writeCounters))

const compared = new Set<string>()

/**
 * Compares the counters of a pinned run with its base; another run count
 * gives other numbers and compares nothing — `expectAllCompared` is the test
 * that then shows as skipped.
 */
export function expectBaseCounts(
  run: string,
  runs: number,
  counts: Readonly<Record<string, string>>
) {
  if (runs !== BASE_RUNS) return
  const base = JOURNAL_COUNTER_BASE[run]
  if (base === undefined)
    throw new Error(
      `no counter base for the pinned run «${run}»; its counts: ${JSON.stringify(counts)}`
    )
  expect(counts, `the counters of the pinned run «${run}»`).toStrictEqual(base)
  compared.add(run)
}

/** Every run of the base was compared in this file run. */
export const expectAllCompared = () =>
  expect([...compared].sort()).toEqual(Object.keys(JOURNAL_COUNTER_BASE).sort())
