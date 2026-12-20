import fc from "fast-check"
import type { CoreSession } from "../core"
import type { Key, Mutation } from "../types"
import { TASK } from "./core-support"
import type { CallRecord } from "./journal-oracle-runner"
import {
  JOURNAL_STEP,
  type Act,
  type AnswerHow,
  type Step,
} from "./journal-oracle-steps"

/*
 * Кроки `markDeletion` у моделі журналу (Б0 #864, спека #810, рядок `markDeletion` §5.12):
 * виклик позначки, відмови в усіх станах таблиці дій і дії над ними. Окремий
 * генератор поряд із наявним: закріплений сид `JOURNAL_STEPS` не змінюється.
 * Позначка губить намір користувача, якщо дії хибні (#811), тож кожна
 * клітинка рядка `markDeletion` має вимогливе судження по діях.
 */

const drain: Step = { t: "drain" }
const mark = (k = 0, value = true): Step => ({ t: "mark", k, mark: value })
const ans = (how: AnswerHow, pick = 0): Step => ({ t: "answer", pick, how })
const act = (what: Act, back = 0): Step => ({
  t: "act",
  back,
  act: what,
  from: "now",
  source: "status",
})

/** A directed scenario for each cell of the row `markDeletion` (§5.12), with its actions. */
export const MARK_SCENARIOS: Readonly<Record<string, readonly Step[]>> = {
  failed: [drain, mark(), ans("failed")],
  failedRetry: [drain, mark(), ans("failed"), act("retry"), ans("ok")],
  conflict: [drain, mark(), ans("conflict")],
  conflictCancel: [drain, mark(), ans("conflict"), act("cancel")],
  unknown: [drain, mark(), ans("unavailable")],
  unknownDismiss: [drain, mark(), ans("committed"), act("dismiss")],
  erased: [drain, mark(), ans("failed"), { t: "purge", k: 0 }],
  erasedDismiss: [
    drain,
    mark(),
    ans("conflict"),
    { t: "purge", k: 0 },
    act("dismiss"),
  ],
}

const markStep: fc.Arbitrary<Step> = fc
  .tuple(fc.nat(2), fc.boolean())
  .map(([k, value]) => mark(k, value))

/** The steps of one run with `markDeletion`: the journal's steps, marks, scenarios, erasures. */
export const MARK_STEPS: fc.Arbitrary<Step[]> = fc
  .array(
    fc.oneof(
      { weight: 8, arbitrary: JOURNAL_STEP.map((s): Step[] => [s]) },
      { weight: 4, arbitrary: markStep.map((s): Step[] => [s]) },
      {
        weight: 2,
        arbitrary: fc.constantFrom(
          ...Object.values(MARK_SCENARIOS).map((s) => [...s])
        ),
      },
      {
        weight: 1,
        arbitrary: fc
          .tuple(fc.nat(2), fc.boolean())
          .map(([k, purge]): Step[] => [
            purge ? { t: "purge", k } : { t: "remove", k },
          ]),
      }
    ),
    { minLength: 4, maxLength: 24 }
  )
  .map((groups) => groups.flat())

/**
 * A `markDeletion` the model calls through the runner's `record`: a call
 * without field cells that carries its mark (Ж2 judges the mark it sets).
 */
export const markCall = (
  record: (
    given: Pick<
      CallRecord,
      "method" | "key" | "values" | "baseValues" | "expectedVersion" | "mark"
    >,
    invoke: () => Mutation
  ) => CallRecord,
  core: CoreSession,
  k: Key,
  mark: boolean,
  expectedVersion: number
) =>
  record(
    {
      method: "markDeletion",
      key: k,
      values: {},
      baseValues: undefined,
      expectedVersion,
      mark,
    },
    () => core.markDeletion(TASK, k, mark, { expectedVersion })
  )
