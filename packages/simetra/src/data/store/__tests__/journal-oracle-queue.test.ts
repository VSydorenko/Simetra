import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { settleRuns } from "./core-support"
import { resetWriteCounters, writeCounters } from "./journal-model"
import { K1 } from "./journal-oracle-keys"
import type { JournalRun } from "./journal-oracle-runner"
import { runHeader, runJournal } from "./journal-oracle-runs"
import { QUEUE_SEQUENCES, type Step } from "./journal-oracle-steps"

/*
 * Спрямовані послідовності передачі бази й версії черги обома шляхами звірки:
 * наслідок — літерал, а не слово судді, і кожен лічильник суджень, де
 * очікуване відрізняється від даного викликачем, має свій сценарій.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(async () => {
  await settleRuns()
  vi.useRealTimers()
})

type Counter =
  | "baseHanded"
  | "leftOnSettle"
  | "versionMoved"
  | "versionChained"
  | "foreign"
  | "older"
  | "refused"
const countOf = (c: Counter) =>
  c === "foreign" || c === "older" || c === "refused"
    ? writeCounters.versionKept[c]
    : writeCounters[c]

interface Expected {
  /** Per call after the seed one: `ok`, or the code of its last refusal. */
  readonly outcomes: readonly string[]
  /** `expectedValues.title` of each `run` after the seed one, in order; `-` — none. */
  readonly bases: readonly unknown[]
  /** The same by version, where the version path sends another number of runs. */
  readonly basesByVersion?: readonly unknown[]
  /** The row on the fake at the end. */
  readonly server: Readonly<{
    title: string
    notes?: string
    deletionMark?: boolean
  }>
  /** What the first call shows at the end: it left the journal, or stays. */
  readonly first?: string
  /** The counters of the header property that must grow. */
  readonly counts?: readonly Counter[]
}

const EXPECTED: Readonly<Record<keyof typeof QUEUE_SEQUENCES, Expected>> = {
  handed: {
    outcomes: ["unavailable", "ok"],
    bases: ["a", "a"],
    server: { title: "c" },
    first: "settled",
    counts: ["baseHanded", "leftOnSettle"],
  },
  handedFree: {
    outcomes: ["unavailable", "ok"],
    bases: ["a", "a"],
    server: { title: "c" },
    first: "settled",
    counts: ["baseHanded"],
  },
  handedForeign: {
    outcomes: ["unavailable", "conflict"],
    bases: ["a"],
    server: { title: "b" },
    first: "settled",
    counts: ["leftOnSettle"],
  },
  retryOlder: {
    outcomes: ["conflict", "ok"],
    bases: ["-", "-", "-"],
    server: { title: "c" },
    counts: ["older"],
  },
  twoRefusals: {
    outcomes: ["unavailable", "unavailable", "conflict"],
    bases: ["a", "a"],
    server: { title: "a" },
    first: "settled",
  },
  toggle: {
    outcomes: ["unavailable", "ok", "ok"],
    bases: ["a", "a", "b"],
    server: { title: "a" },
    first: "settled",
    counts: ["leftOnSettle"],
  },
  neighbour: {
    outcomes: ["unavailable", "unavailable", "conflict"],
    bases: ["a", "-"],
    server: { title: "a" },
    first: "settled",
    counts: ["leftOnSettle"],
  },
  partly: {
    outcomes: ["unavailable", "conflict"],
    bases: ["a"],
    server: { title: "a" },
    first: "failed",
  },
  unknownHead: {
    outcomes: ["unavailable", "conflict"],
    bases: ["a"],
    server: { title: "a" },
    first: "unknown",
  },
  appliedHead: {
    outcomes: ["internal", "ok"],
    bases: ["a", "b"],
    server: { title: "c" },
    first: "settled",
  },
  oneBaseOff: {
    outcomes: ["unavailable", "conflict"],
    bases: ["a"],
    server: { title: "a", notes: "body 1" },
    first: "settled",
    counts: ["leftOnSettle"],
  },
  handedWide: {
    outcomes: ["unavailable", "ok"],
    bases: ["a", "a"],
    server: { title: "c", notes: "y" },
    first: "settled",
    counts: ["baseHanded", "leftOnSettle"],
  },
  hook: {
    outcomes: ["ok", "conflict"],
    bases: ["a", "-"],
    server: { title: "b", notes: "x" },
    counts: ["versionMoved"],
  },
  otherField: {
    outcomes: ["unavailable", "ok", "ok"],
    bases: ["a", "-", "a"],
    server: { title: "c", notes: "y" },
    first: "settled",
    counts: ["baseHanded", "leftOnSettle"],
  },
  staleOverOk: {
    outcomes: ["ok", "conflict"],
    bases: ["a"],
    server: { title: "b" },
  },
  foreignLines: {
    outcomes: ["ok"],
    bases: ["a"],
    // Шлях версії відмовляє й повторює `run` з тією самою базою.
    basesByVersion: ["a", "a"],
    server: { title: "b" },
  },
  unmoved: {
    outcomes: ["ok", "conflict"],
    bases: ["a", "-"],
    server: { title: "b", notes: "body 1" },
    // Лічильника немає: рух версії `update` сам дав би порушення Ж2.
    counts: [],
  },
  moved: {
    outcomes: ["ok", "ok"],
    bases: ["a", "-"],
    server: { title: "b", deletionMark: true },
    counts: ["versionMoved"],
  },
  chained: {
    outcomes: ["ok", "ok", "ok"],
    bases: ["a", "-", "-"],
    server: { title: "b", deletionMark: false },
    counts: ["versionMoved", "versionChained"],
  },
  committedHead: {
    outcomes: ["unavailable", "conflict"],
    bases: ["a", "-"],
    server: { title: "b" },
    first: "unknown",
    counts: ["refused"],
  },
  foreignBefore: {
    outcomes: ["ok", "conflict"],
    bases: ["a", "-"],
    // Після чужої зміни шлях версії повторює `run` з тією самою базою.
    basesByVersion: ["a", "a", "-"],
    server: { title: "b", notes: "z" },
    counts: ["foreign"],
  },
  foreignAfter: {
    outcomes: ["ok", "conflict"],
    bases: ["a", "-"],
    server: { title: "b", notes: "z" },
    counts: ["versionMoved"],
  },
}

const PATHS = [
  { path: "by fields", beforeWrite: false },
  { path: "by version", beforeWrite: true },
] as const

/** The facts of a run at the end of its last step, before it closes. */
const watched = () => {
  const end: { outcomes: string[]; first: string | undefined } = {
    outcomes: [],
    first: undefined,
  }
  return {
    end,
    hooks: (facts: JournalRun["facts"]) => ({
      closing: () => {
        const calls = facts.calls.slice(1)
        end.first = facts.statusOf(calls[0]!)?.state
        end.outcomes = calls.map((c) => {
          const result = c.results.get(c.mutation!)
          return result === undefined
            ? "-"
            : result.ok
              ? "ok"
              : result.error.code.replace("command.", "")
        })
      },
    }),
  }
}

/** {@link Expected.bases} of a run: its first `run` is the seed one. */
const basesOf = (run: JournalRun) =>
  run.runs.slice(1).map((r) => {
    const op = r.operation as { expectedValues?: Record<string, unknown> }
    return op.expectedValues?.title ?? "-"
  })

describe.each(PATHS)("the queue sequences, $path", ({ beforeWrite }) => {
  const names = Object.keys(QUEUE_SEQUENCES) as (keyof typeof QUEUE_SEQUENCES)[]

  it.each(names)("%s ends as the rule says", async (name) => {
    const expected = EXPECTED[name]
    const { end, hooks } = watched()
    const run = await runJournal(QUEUE_SEQUENCES[name], beforeWrite, hooks)
    expect(end.outcomes).toEqual(expected.outcomes)
    expect(basesOf(run)).toEqual(
      (beforeWrite ? expected.basesByVersion : undefined) ?? expected.bases
    )
    expect(run.fake.row("Catalog.Task", K1)!.values).toMatchObject(
      expected.server
    )
    if (expected.first !== undefined) expect(end.first).toBe(expected.first)
  })

  it.each(names.filter((name) => EXPECTED[name].counts !== undefined))(
    "%s: Ж1–Ж4 judge what differs from the caller's",
    async (name) => {
      resetWriteCounters()
      await runHeader(QUEUE_SEQUENCES[name], beforeWrite)
      expect(EXPECTED[name].counts!.filter((c) => countOf(c) === 0)).toEqual([])
    }
  )

  // Обмеження 1–3: `conflict` без чужої зміни в самому полі. Набране лишається
  // в журналі, а повтор над перечитаним рядком проходить.
  it.each([
    "unmoved",
    "committedHead",
    "foreignBefore",
    "foreignAfter",
  ] as const)(
    "%s: the refused value stays, the same command over the re-read row passes",
    async (name) => {
      const steps: readonly Step[] = QUEUE_SEQUENCES[name]
      const [last] = steps
        .filter((s) => s.t === "command" || s.t === "mark")
        .slice(-1)
      const written =
        last!.t === "mark" ? { deletionMark: last!.mark } : last!.values
      const repeat: Step[] = [
        { t: "refresh" },
        last!,
        { t: "answer", pick: 0, how: "ok" },
      ]
      const { end, hooks } = watched()
      let kept: unknown
      const run = await runJournal(
        [...steps, ...repeat],
        beforeWrite,
        (facts) => ({
          ...hooks(facts),
          call: (made) => {
            const [, refused] = facts.calls.slice(1)
            if (refused === undefined || made === refused) return
            kept = [
              facts.statusOf(refused)?.state,
              refused.method === "markDeletion"
                ? { deletionMark: refused.mark }
                : refused.values,
            ]
          },
        })
      )
      expect(kept).toEqual(["conflict", written])
      expect(end.outcomes.at(-1)).toBe("ok")
      expect(run.fake.row("Catalog.Task", K1)!.values).toMatchObject(written)
    }
  )
})

// Старша летить перечитуванням повтору версії, коли `removed` стирає чергу:
// новіших у журналі вже немає, тож її відмова лишається користувачеві.
describe("a refusal whose newer edits were erased", () => {
  const field = (value: string): Step => ({
    t: "field",
    k: 0,
    field: "title",
    value,
    base: "shown",
  })
  const steps: Step[] = [
    { t: "drain" },
    field("b"),
    field("c"),
    field("d"),
    { t: "foreign", k: 0, field: "notes", value: "z" },
    { t: "holdReads", on: true },
    { t: "answer", pick: 0, how: "ok" },
    { t: "remove", k: 0 },
    { t: "holdReads", on: false },
  ]

  it("stays conflict, the newer ones are dropped (by version)", async () => {
    let states: (string | undefined)[] = []
    const run = await runJournal(steps, true, (facts) => ({
      closing: () => {
        states = facts.calls.map((c) => facts.statusOf(c)?.state)
      },
    }))
    expect(states).toEqual(["conflict", "dropped", "dropped"])
    expect(run.runs).toHaveLength(1)
    await runHeader(steps.slice(0, -1), true)
  })
})
