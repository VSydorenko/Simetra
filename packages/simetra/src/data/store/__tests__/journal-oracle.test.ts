import fc from "fast-check"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { interruptWithin, modelRun, settleRuns } from "./core-support"
import {
  resetWriteCounters,
  unseenJournalStates,
  writeCounters,
} from "./journal-model"
import {
  BASE_RUNS,
  expectAllCompared,
  expectBaseCounts,
  judgementCounts,
  writeCounts,
} from "./journal-counter-check"
import { bindChecks, journalWriteModel } from "./journal-oracle-deps"
import { K1 } from "./journal-oracle-keys"
import { createJournalRun, type HeldRun } from "./journal-oracle-runner"
import {
  JOURNAL_STEPS,
  SCENARIOS,
  SCENARIO_STIMULI,
  TAIL_SCENARIOS,
  type Step,
} from "./journal-oracle-steps"
import { unknownOverBound } from "./journal-facts"
import {
  ACTION_CELLS,
  JOURNAL_EXCEPTIONS,
  type ActionCell,
  type JournalException,
} from "./journal-invariants"
import {
  EXCEPTION_JUDGES,
  NVP_STEPS,
  STEP_VERDICTS,
  creditsOf,
  journalJudgements,
  journalJudges,
  resetJournalJudgements,
} from "./journal-oracle-judged"
import { MARK_SCENARIOS, MARK_STEPS } from "./journal-oracle-mark"
import { STIMULI, SUB_STIMULI } from "./journal-oracle-tags"

/*
 * Модель журналу (спека #810 §5.8, §5.14) над нинішнім `overlay.ts`:
 * судді `journal-invariants.ts` на кожному кроці, розбіжність нинішнього коду
 * — лише мітка `JOURNAL_EXCEPTIONS`. Закріплений прогін дає кожному кроку
 * В1–В23 і А1–А3 судження, зокрема вимогливе, і кожна мітка переліку
 * спрацьовує. Ж1–Ж4 судять окрему властивість лише з шапкою.
 */

const BUDGET_MS = 300_000
const RUNS = Number(process.env.JOURNAL_MODEL_RUNS ?? BASE_RUNS)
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
 * One run of the model: every step on a fresh core, then close. The judges
 * see every step; the runner's own health too: every call is a valid caller
 * call (no `TypeError`), and every `run` belongs to the one `pending` call of
 * its key.
 */
async function runJournal(steps: readonly Step[], beforeWrite: boolean) {
  const judges = journalJudges()
  const run = await createJournalRun({ beforeWrite, hooks: [judges.hooks] })
  try {
    for (const step of steps) await run.step(step)
  } finally {
    await run.close()
  }
  const thrown = run.calls.filter((c) => c.thrown !== undefined)
  expect(thrown.map((c) => String(c.thrown))).toEqual([])
  const unbound = run.runs.filter((r) => r.call === undefined)
  expect(unbound.map((r) => r.request.operation)).toEqual([])
  expect(judges.violations).toEqual([])
  judges.finish()
  return run
}

/** A line delta settled as a refusal, then a purge of its owner: the cell «line erased». */
const LINE_ERASED: readonly Step[] = [
  { t: "drain" },
  { t: "line", line: 0, field: "qty", value: 3 },
  { t: "answer", pick: 0, how: "failed" },
  { t: "purge", k: 0 },
]

/** В21: a line delta with a base behind a delta of the same line field in flight. */
const LINE_INFLIGHT: readonly Step[] = [
  { t: "drain" },
  { t: "line", line: 0, field: "qty", value: 3 },
  { t: "line", line: 0, field: "qty", value: 2 },
  { t: "answer", pick: 0, how: "ok" },
  { t: "answer", pick: 0, how: "ok" },
]

/**
 * В18 on the cancelled branch with a foreign write: P refused with V = `b`,
 * a foreign write of V, M with the base B = `t1` ≠ V, `cancel` P.
 */
const CANCEL_OVER_FOREIGN: readonly Step[] = [
  { t: "drain" },
  { t: "holdReads", on: true },
  { t: "field", k: 0, field: "title", value: "b", base: "shown" },
  { t: "field", k: 0, field: "title", value: "c", base: "shown" },
  { t: "answer", pick: 0, how: "failed" },
  { t: "foreign", k: 0, field: "title", value: "b" },
  { t: "act", back: 1, act: "cancel", from: "now", source: "status" },
  { t: "holdReads", on: false },
  { t: "answer", pick: 0, how: "ok" },
  { t: "answer", pick: 0, how: "ok" },
]

/** The cells of the row `markDeletion` (§5.12): the property with marks judges them. */
const MARK_CELLS: readonly ActionCell[] = ACTION_CELLS.filter((c) =>
  c.startsWith("markDeletion ")
)

/**
 * What each directed scenario proves for its steps on its own: a demanding
 * judgement, or a label of §5.13 that must fire — where the step's demanding
 * judge (НВП) judges only the header property, which the scenario runner
 * does not run (`staleReplaced`: `overwrite` from an old snapshot, ЗП-4;
 * `fullOver`: a write over a refusal at the journal limit, ЗП-3).
 */
const SCENARIO_EXPECT: Readonly<
  Record<string, "demanding" | JournalException>
> = {
  failed: "demanding",
  preCheck: "demanding",
  cas: "demanding",
  unknown: "demanding",
  overFree: "demanding",
  overReread: "demanding",
  overInflight: "demanding",
  retry: "demanding",
  cancel: "demanding",
  dismiss: "demanding",
  overwrite: "demanding",
  staleAttempt: "demanding",
  staleServer: "demanding",
  staleReplaced: "ЗП-4",
  overwriteInflight: "demanding",
  journalFull: "demanding",
  fullOver: "ЗП-3",
  fullOverwrite: "demanding",
  manyFields: "demanding",
  overUnknown: "demanding",
  baseCancel: "demanding",
  baseUnknown: "demanding",
  equalBase: "demanding",
  noServer: "demanding",
  serverAppears: "demanding",
  lineBase: "demanding",
  settlesAfter: "demanding",
  noBaseNewer: "demanding",
  ownAgainst: "demanding",
  purge: "demanding",
  removed: "demanding",
  purgeTwo: "demanding",
  staleClient: "demanding",
}

const judgementsOf = (step: (typeof STIMULI | typeof SUB_STIMULI)[number]) =>
  journalJudgements.steps[step]

const journalProperty = () =>
  fc.asyncProperty(JOURNAL_STEPS, fc.boolean(), (steps, beforeWrite) =>
    modelRun(runJournal(steps, beforeWrite)).then(() => undefined)
  )

describe("journal model: the judges on every step", () => {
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

  // Судження кроку, а не стимул; кожен крок має й вимогливе
  // судження, кожна мітка переліку спрацювала.
  it(
    "the pinned run judges every step В1–В23, А1–А3, and fires every exception",
    async () => {
      resetJournalJudgements()
      await fc.assert(journalProperty(), {
        seed: PINNED_SEED,
        numRuns: RUNS,
        ...interruptWithin(BUDGET_MS),
      })
      expectBaseCounts("header and line steps", RUNS, judgementCounts())
      for (const s of STIMULI) {
        expect(judgementsOf(s).judged, `${s}: no judgement`).toBeGreaterThan(0)
        for (const judge of STEP_VERDICTS[s] ?? [])
          expect(
            judgementsOf(s).demandingBy[judge] ?? 0,
            `${s}: no demanding judgement of ${judge}`
          ).toBeGreaterThan(0)
      }
      for (const s of SUB_STIMULI) {
        expect(judgementsOf(s).judged, `${s}: no judgement`).toBeGreaterThan(0)
        for (const judge of STEP_VERDICTS[s] ?? [])
          expect(
            judgementsOf(s).demandingBy[judge] ?? 0,
            `${s}: no demanding judgement of ${judge}`
          ).toBeGreaterThan(0)
      }
      // Межа «невідомо» (§5.11) за відмовами: відмов лише «невідомо» не
      // більше, ніж суджених вимогливо.
      expect(unknownOverBound(journalJudgements.units)).toEqual([])
      for (const e of JOURNAL_EXCEPTIONS)
        for (const judge of EXCEPTION_JUDGES[e])
          expect(
            journalJudgements.firedBy[e][judge] ?? 0,
            `${e} never excused ${judge}`
          ).toBeGreaterThan(0)
      // Головний гейт таблиці дій (§5.12): кожна клітинка «вид × стан ×
      // server» має вимогливе судження по діях. Закріплений сид клітинки
      // «дельта рядка, стерта» не досягає — її дає спрямований сценарій.
      // Рядок `markDeletion` — у своєму прогоні (нижче).
      for (const beforeWrite of [false, true])
        await runJournal(LINE_ERASED, beforeWrite)
      expect(
        ACTION_CELLS.filter(
          (c) => !MARK_CELLS.includes(c) && journalJudgements.cells[c] === 0
        )
      ).toEqual([])
    },
    BUDGET_MS
  )

  // Спрямований сценарій кожного В і А сам по собі дає своєму крокові
  // оголошене очікування (`SCENARIO_EXPECT`): вимогливе судження чи
  // спрацювання названої мітки ЗП — будь-яке вибачене судження кроку не
  // доводить. Генератор лише домішує сценарій до випадкових кроків.
  it.each([...Object.entries(SCENARIOS), ...Object.entries(TAIL_SCENARIOS)])(
    "the scenario %s judges its steps",
    async (name, steps) => {
      resetJournalJudgements()
      for (const beforeWrite of [false, true])
        await runJournal(steps, beforeWrite)
      const expected = SCENARIO_EXPECT[name]!
      for (const s of SCENARIO_STIMULI[name]!)
        expect(
          expected === "demanding"
            ? judgementsOf(s).demanding
            : (judgementsOf(s).excused[expected] ?? 0),
          `${name}: ${s} not judged ${expected}`
        ).toBeGreaterThan(0)
    }
  )

  // НТП (б) судить за автором останнього запису поля на фейку: журнал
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
    resetJournalJudgements()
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
    expect(judgementsOf("В17").judged).toBeGreaterThan(0)
    expect(judgementsOf("В18.unknown").judged).toBe(0)
  })

  // Сид 140222986: дельта над власником `removed` замінила дельту іншого поля
  // того самого рядка. Стертою відмову робить лише відома відповідь «рядка
  // немає» після її виклику; тоді її покриває будь-який новіший виклик.
  it("a delta over a removed owner replaces only a refusal an answer «no row» erased", async () => {
    resetJournalJudgements()
    const line = (field: "qty" | "comment", value: unknown): Step => ({
      t: "line",
      line: 0,
      field,
      value,
    })
    for (const beforeWrite of [false, true])
      await runJournal(
        [
          { t: "foreignLine", line: 0, field: "qty", value: 1 },
          { t: "field", k: 0, field: "title", value: "b", base: "shown" },
          { t: "refresh" },
          { t: "drain" },
          { t: "field", k: 0, field: "title", value: "b", base: "shown" },
          { t: "answer", pick: 0, how: "failed" },
          { t: "remove", k: 0 },
          line("qty", 1),
          { t: "remove", k: 1 },
          line("comment", "p"),
        ],
        beforeWrite
      )
    expect(journalJudgements.judges["І-поле: виклик"]).toBeGreaterThan(0)
  })

  // Стирання для суддів — лише відоме: перший перехід рядка вигляду в
  // `removed`, осідання `data.mutation-erased` черги чи `purge`. К3 без
  // вигляду: відповідь «рядка немає» лишає її відмову невідомою (Н-3), і
  // таблиця дій її не судить.
  it("an answer «no row» for a key no view shows leaves its refusal unknown (Н-3)", async () => {
    resetJournalJudgements()
    for (const beforeWrite of [false, true])
      await runJournal(
        [
          { t: "drain" },
          { t: "field", k: 0, field: "title", value: "b", base: "shown" },
          { t: "answer", pick: 0, how: "failed" },
          { t: "answer", pick: 0, how: "ok" },
          { t: "look", k: 0 },
          { t: "remove", k: 2 },
          { t: "field", k: 2, field: "title", value: "a", base: "shown" },
        ],
        beforeWrite
      )
    expect(
      journalJudgements.unknown["таблиця дій"]["Н-3"] ?? 0
    ).toBeGreaterThan(0)
  })

  // «Не доказ» (§5.12): судження `overwrite`, якого нинішній код не дає, не
  // бере жоден лічильник — відмову «conflict, server відомий» на одному кроці
  // доводять лише три дії (`retry`, `cancel`, `dismiss`).
  it("a judgement without proof is counted by no counter", async () => {
    resetJournalJudgements()
    await runJournal(SCENARIOS.cas!, false)
    expect(journalJudgements.cells["one-field conflict, server known"]).toBe(3)
    expect(journalJudgements.judges["таблиця дій"]).toBe(3)
  })

  // Клітинка «дельта рядка, стерта» (§5.12): дельта осіла відмовою, `purge`
  // власника стирає її; таблиця дій судить кожну дію, ЗП-4 вибачає лише
  // `cancel` замість `dismiss`, решта дій клітинки — вимогливо.
  it("the action table judges a line delta a purge erased", async () => {
    resetJournalJudgements()
    for (const beforeWrite of [false, true])
      await runJournal(LINE_ERASED, beforeWrite)
    expect(journalJudgements.cells["line erased"]).toBeGreaterThan(0)
    expect(
      journalJudgements.firedBy["ЗП-4"]["таблиця дій"] ?? 0
    ).toBeGreaterThan(0)
  })

  // В21, гілка нескасованого попередника (§5.13 ЗП-1): клітинка `updateLine`
  // з базою — від дельти того самого поля рядка в польоті, а не база
  // викликача. Сценарій поза генератором: закріплений сид не змінюється.
  it("В21: ЗП-1 excuses the cell from a line delta in flight", async () => {
    resetJournalJudgements()
    for (const beforeWrite of [false, true])
      await runJournal(LINE_INFLIGHT, beforeWrite)
    expect(judgementsOf("В21").excused["ЗП-1"] ?? 0).toBeGreaterThan(0)
  })

  // Конфігурація мутації (спека #810 §5.12, «`cellsOf` бере скасованого»): після
  // `cancel` P клітинка M — її база B, тож передперевірка відмовляє без
  // `run`. Клітинка від скасованого P дала б `run` з V ≠ B — НТП (а).
  it("В18.cancel: the cell of a cancelled predecessor sends no run", async () => {
    resetJournalJudgements()
    for (const beforeWrite of [false, true])
      await runJournal(CANCEL_OVER_FOREIGN, beforeWrite)
    expect(
      judgementsOf("В18.cancel").demandingBy["НТП: немає run"] ?? 0
    ).toBeGreaterThan(0)
  })

  // Відмова `forbidden` на `run` (рядка вже немає) нічого не стирає: виклик
  // `run` лишається відмовою зі своїми діями.
  it("a run refused forbidden erases nothing", async () => {
    for (const beforeWrite of [false, true])
      await runJournal(
        [
          { t: "drain" },
          { t: "field", k: 0, field: "title", value: "b", base: "shown" },
          { t: "answer", pick: 0, how: "conflict" },
          { t: "tick" },
          { t: "command", k: 1, values: { title: "c" }, version: "shown" },
          { t: "command", k: 2, values: { title: "c" }, version: "shown" },
          {
            t: "act",
            back: 2,
            act: "overwrite",
            from: "now",
            source: "status",
          },
          { t: "answer", pick: 0, how: "ok" },
          { t: "act", back: 0, act: "retry", from: "now", source: "status" },
          { t: "remove", k: 2 },
          { t: "answer", pick: 0, how: "ok" },
        ],
        beforeWrite
      )
  })

  it("every stimulus has a directed scenario", () => {
    const named = new Set(Object.values(SCENARIO_STIMULI).flat())
    expect([...STIMULI, ...SUB_STIMULI].filter((s) => !named.has(s))).toEqual(
      []
    )
    expect(Object.keys(SCENARIO_STIMULI).sort()).toEqual(
      [...Object.keys(SCENARIOS), ...Object.keys(TAIL_SCENARIOS)].sort()
    )
    expect(Object.keys(SCENARIO_EXPECT).sort()).toEqual(
      Object.keys(SCENARIO_STIMULI).sort()
    )
  })
})

/**
 * Ж1–Ж4 (`createWriteModel`) in the journal runner: header steps only, a
 * final drain and `judgeEnd`, then close.
 */
async function runHeader(steps: readonly Step[], beforeWrite: boolean) {
  const judges = journalJudges()
  // НВП — це Ж3: кожна його перевірка — судження над міченими викликами.
  const model = journalWriteModel((calls) => judges.credit(calls, "НВП (Ж3)"))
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
  }
  model.closed()
  expect(model.violations).toEqual([])
  expect(judges.violations).toEqual([])
  judges.finish()
  return run
}

const HEADER_STEPS = JOURNAL_STEPS.map((steps) =>
  steps.filter((s) => s.t !== "line")
)

describe("journal model: Ж1–Ж4 on header steps", () => {
  // Ж1–Ж4 судять лише прогони з шапкою (дельту рядка `WriteAction` не знає):
  // закріплений прогін бачить кожен стан Ж3 і прогони, де Ж4 судив межу.
  it(
    "the pinned header run judges every Ж3 state and Ж4 at the journal limit",
    async () => {
      resetWriteCounters()
      resetJournalJudgements()
      bindChecks.count = 0
      let limitRuns = 0
      await fc.assert(
        fc.asyncProperty(HEADER_STEPS, fc.boolean(), async (steps, bw) => {
          const before = writeCounters.journalFull
          await modelRun(runHeader(steps, bw))
          if (writeCounters.journalFull > before) limitRuns++
        }),
        { seed: PINNED_SEED, numRuns: RUNS, ...interruptWithin(BUDGET_MS) }
      )
      expectBaseCounts("header steps", RUNS, {
        ...judgementCounts(),
        ...writeCounts(),
      })
      expect(limitRuns).toBeGreaterThan(0)
      expect(unseenJournalStates()).toEqual([])
      // Твердження прив'язки `run` → виклик справді звіряло обидві прив'язки.
      expect(bindChecks.count).toBeGreaterThan(0)
      expect(unknownOverBound(journalJudgements.units)).toEqual([])
      for (const s of NVP_STEPS)
        expect(
          judgementsOf(s).demandingBy["НВП (Ж3)"] ?? 0,
          `${s}: no judgement of НВП (Ж3)`
        ).toBeGreaterThan(0)
    },
    BUDGET_MS
  )

  // Позначка (§5.12): Ж1–Ж4 судять `markDeletion` з її `mark` — Ж2
  // версію й позначку на фейку, Ж3 її спроби в журналі ядра.
  it(
    "the pinned header run with marks judges markDeletion",
    async () => {
      resetWriteCounters()
      await fc.assert(
        fc.asyncProperty(
          MARK_STEPS.map((steps) => steps.filter((s) => s.t !== "line")),
          fc.boolean(),
          (steps, bw) => modelRun(runHeader(steps, bw)).then(() => undefined)
        ),
        { seed: PINNED_SEED, numRuns: RUNS, ...interruptWithin(BUDGET_MS) }
      )
      expectBaseCounts("header steps with marks", RUNS, writeCounts())
      expect(writeCounters.settledOk.markDeletion).toBeGreaterThan(0)
    },
    BUDGET_MS
  )

  it.each(Object.entries(MARK_SCENARIOS))(
    "Ж1–Ж4 hold on the markDeletion scenario %s",
    async (_name, steps) => {
      for (const beforeWrite of [false, true])
        await runHeader(steps, beforeWrite)
    }
  )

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

  // К3 без вигляду: перечитування «рядка немає» стирає чергу ключа, і слот
  // зникає без переходу в `removed` — Ж3 бачить стирання з цієї відповіді.
  it("Ж3 sees a queue an answer «no row» erased on a key no view holds", async () => {
    await runHeader(
      [
        { t: "drain" },
        { t: "mount", on: false },
        { t: "field", k: 2, field: "title", value: "b", base: "shown" },
        { t: "answer", pick: 0, how: "conflict" },
        { t: "mount", on: true },
        { t: "act", back: 0, act: "cancel", from: "old", source: "status" },
        { t: "mount", on: false },
        { t: "field", k: 2, field: "title", value: "a", base: "shown" },
        { t: "act", back: 1, act: "overwrite", from: "now", source: "status" },
        { t: "act", back: 0, act: "retry", from: "now", source: "status" },
        { t: "holdReads", on: false },
        { t: "remove", k: 2 },
      ],
      false
    )
  })

  // Твердження прив'язки (§5.11): на нинішньому коді обидві прив'язки
  // збігаються, тож його бачить лише підмінена прив'язка раннера — `run`, чий
  // `call` вказує на інший виклик.
  it("the binding assertion names a run the runner bound to another call", async () => {
    const model = journalWriteModel()
    const swapped = new WeakMap<HeldRun, HeldRun>()
    const run = await createJournalRun({
      beforeWrite: false,
      hooks: [
        (facts) => {
          const h = model.hooks(facts)
          const other = (r: HeldRun): HeldRun => {
            const known = swapped.get(r)
            if (known !== undefined) return known
            // Інший виклик — у мить читання: на `arrive` його ще може не бути.
            const s = new Proxy(r, {
              get: (t, p) =>
                p === "call"
                  ? facts.calls.find((c) => c !== t.call)
                  : Reflect.get(t, p),
            })
            swapped.set(r, s)
            return s
          }
          return {
            ...h,
            arrive: (r) => h.arrive?.(other(r)),
            answered: (r) => h.answered?.(other(r)),
          }
        },
      ],
    })
    try {
      for (const step of [
        { t: "drain" },
        { t: "field", k: 0, field: "title", value: "b", base: "shown" },
        { t: "field", k: 1, field: "title", value: "b", base: "shown" },
        { t: "answer", pick: 0, how: "ok" },
      ] satisfies Step[])
        await run.step(step)
    } finally {
      await run.close()
    }
    expect(
      model.violations.some((v) => v.includes("the write model bound call"))
    ).toBe(true)
  })

  // Слот К3 зникає й без відповіді «рядка немає» (вигляд відпущено): це не
  // стирання, черга ключа лишається.
  it("Ж3: a slot gone without an answer «no row» erases nothing", async () => {
    await runHeader(
      [
        { t: "drain" },
        { t: "mount", on: false },
        { t: "field", k: 2, field: "title", value: "b", base: "shown" },
        { t: "answer", pick: 0, how: "conflict" },
        { t: "mount", on: true },
        { t: "act", back: 0, act: "cancel", from: "old", source: "status" },
        { t: "mount", on: false },
        { t: "field", k: 2, field: "title", value: "a", base: "shown" },
        { t: "tick" },
      ],
      false
    )
  })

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

describe("journal model: markDeletion (field-refusal spec §5.12)", () => {
  it.each(Object.entries(MARK_SCENARIOS))(
    "the judges hold on the scenario %s",
    async (_name, steps) => {
      for (const beforeWrite of [false, true])
        await runJournal(steps, beforeWrite)
    }
  )

  it(
    "the judges hold on random steps with marks",
    async () => {
      await fc.assert(
        fc.asyncProperty(MARK_STEPS, fc.boolean(), (steps, beforeWrite) =>
          modelRun(runJournal(steps, beforeWrite)).then(() => undefined)
        ),
        { numRuns: RUNS, ...interruptWithin(BUDGET_MS) }
      )
    },
    BUDGET_MS
  )

  // Позначка губить намір користувача, якщо дії хибні: кожна клітинка
  // рядка `markDeletion` має вимогливе судження дії, яку код може дати.
  it(
    "the pinned run with marks judges every cell of the row markDeletion",
    async () => {
      resetJournalJudgements()
      await fc.assert(
        fc.asyncProperty(MARK_STEPS, fc.boolean(), (steps, beforeWrite) =>
          modelRun(runJournal(steps, beforeWrite)).then(() => undefined)
        ),
        { seed: PINNED_SEED, numRuns: RUNS, ...interruptWithin(BUDGET_MS) }
      )
      expectBaseCounts("steps with marks", RUNS, judgementCounts())
      expect(
        MARK_CELLS.filter((c) => journalJudgements.cells[c] === 0)
      ).toEqual([])
      expect(unknownOverBound(journalJudgements.units)).toEqual([])
    },
    BUDGET_MS
  )
})

describe("journal model: the sequences А1–А3 (field-refusal spec §5.14)", () => {
  const both = async (steps: readonly Step[]) => {
    resetJournalJudgements()
    for (const beforeWrite of [false, true])
      await runJournal(steps, beforeWrite)
  }

  it("А1: НТП (б) condemns the write over the foreign value; ЗП-5 excuses it", async () => {
    await both(SCENARIOS.ownAgainst!)
    expect(judgementsOf("А1").excused["ЗП-5"] ?? 0).toBeGreaterThan(0)
    expect(judgementsOf("А1").demandingBy["НТП (а)"] ?? 0).toBeGreaterThan(0)
  })

  it("А2: І-поле judges the refusals a purge erased", async () => {
    await both(TAIL_SCENARIOS.purgeTwo!)
    expect(judgementsOf("А2").demandingBy["І-поле"] ?? 0).toBeGreaterThan(0)
  })

  it("А3: a stale-client refusal offers only cancel", async () => {
    await both(TAIL_SCENARIOS.staleClient!)
    expect(judgementsOf("А3").demandingBy["таблиця дій"] ?? 0).toBeGreaterThan(
      0
    )
  })
})

// Кредит кроку: мітка «подія після» бере лише судження з кроку
// мітки й пізніше; мітка «причина» — лише судження над тією самою спробою
// виклику, що її поставила, також зроблені раніше.
describe("journal model: a step credits only its own judgements", () => {
  const judged = (subjects: readonly object[]) =>
    ({
      judge: "НТП (а)",
      subjects,
      kind: "demanding",
      cell: undefined,
    }) as const
  const call = {}
  const [first, second] = [{}, {}]
  const made = (at: number, attempt: object) => ({
    judgement: judged([call]),
    at,
    attempts: new Map([[call, attempt]]),
  })

  it("an event mark credits a judgement from its step on", () => {
    const marks = new Map([["В15" as const, [{ at: 3, attempt: first }]]])
    expect([...creditsOf(made(2, first), () => marks)]).toEqual([])
    expect([...creditsOf(made(3, first), () => marks)]).toEqual(["В15"])
  })

  it("a cause mark credits a judgement over its own attempt, before it too", () => {
    const marks = new Map([["В22" as const, [{ at: 3, attempt: first }]]])
    expect([...creditsOf(made(1, first), () => marks)]).toEqual(["В22"])
    expect([...creditsOf(made(5, second), () => marks)]).toEqual([])
  })

  // Відповідь після `COMMIT`, що не зібралась, доходить з `applied` (журнал «Сервер» §5.3):
  // стан `unknown` (В5) судиться вимогливо, як і обрив. Поза SCENARIOS:
  // новий сценарій зсунув би закріплений прогін генератора.
  it("В5: a delivered command.internal applied is judged unknown", async () => {
    resetJournalJudgements()
    await runJournal(
      [
        { t: "drain" },
        { t: "field", k: 0, field: "title", value: "b", base: "shown" },
        { t: "answer", pick: 0, how: "applied" },
      ],
      false
    )
    expect(judgementsOf("В5").demanding).toBeGreaterThan(0)
  })

  // `run` нової спроби `retry` приходить у самій дії: його судження дроту —
  // над новою спробою, тож відмова першої (В1) його не бере.
  it("В1: the wire of the retry's run is not the refused attempt's", async () => {
    const refused: readonly Step[] = [
      { t: "drain" },
      { t: "field", k: 0, field: "title", value: "b", base: "shown" },
      { t: "answer", pick: 0, how: "failed" },
    ]
    const wire = () => judgementsOf("В1").demandingBy["НТП (а)"] ?? 0
    resetJournalJudgements()
    await runJournal(refused, false)
    const own = wire()
    expect(own).toBeGreaterThan(0)
    resetJournalJudgements()
    await runJournal([...refused, ...SCENARIOS.retry!.slice(3)], false)
    expect(judgementsOf("В8").demandingBy["НТП (а)"] ?? 0).toBeGreaterThan(0)
    expect(wire()).toBe(own)
  })
})

// Від'ємні перевірки предикатів кроків: розширений предикат мітить і ці
// послідовності.
describe("journal model: a step predicate is no wider than its step", () => {
  const f = (k: number, value: string): Step => ({
    t: "field",
    k,
    field: "title",
    value,
    base: "shown",
  })

  it("В7.reread: a held read of another key does not hold the key", async () => {
    resetJournalJudgements()
    await runJournal(
      [
        { t: "drain" },
        f(0, "b"),
        { t: "answer", pick: 0, how: "failed" },
        { t: "tick" },
        { t: "holdReads", on: true },
        { t: "mount", on: true },
        f(0, "c"),
      ],
      false
    )
    expect(judgementsOf("В6").judged).toBeGreaterThan(0)
    expect(judgementsOf("В7.reread").judged).toBe(0)
  })

  // Ядро звільняє ключ за строком перечитування (`REREAD_TIMEOUT_MS`), хоч
  // фейк ще тримає саме читання: після строку ключ вільний — В6, не В7, і
  // ЗП-3 (зайнятий ключ) не вибачає І-поле.
  it("В7.reread: the re-read holds the key only until its deadline", async () => {
    resetJournalJudgements()
    await runJournal(
      [
        { t: "drain" },
        { t: "holdReads", on: true },
        f(0, "b"),
        { t: "answer", pick: 0, how: "failed" },
        { t: "tick" },
        f(0, "c"),
        { t: "tick" },
      ],
      false
    )
    expect(judgementsOf("В6").demanding).toBeGreaterThan(0)
    expect(judgementsOf("В7.reread").judged).toBe(0)
  })

  it("А1: no step when P had settled before M was called", async () => {
    resetJournalJudgements()
    await runJournal(
      [
        { t: "drain" },
        // P не покриває M (дві поля проти одного): P лишається відмовою.
        { t: "fields", k: 0, values: { title: "b", notes: "y" } },
        { t: "answer", pick: 0, how: "conflict" },
        { t: "tick" },
        { t: "command", k: 0, values: { title: "c" }, version: "shown" },
        { t: "answer", pick: 0, how: "ok" },
      ],
      false
    )
    expect(judgementsOf("А1").judged).toBe(0)
  })

  it("А3: no step when the row is gone and the server answers forbidden", async () => {
    resetJournalJudgements()
    const run = await runJournal(
      [
        { t: "drain" },
        f(0, "b"),
        { t: "remove", k: 0 },
        { t: "answer", pick: 0, how: "stale" },
      ],
      false
    )
    expect(run.runs.map((r) => r.outcome)).toEqual(["command.forbidden"])
    expect(judgementsOf("А3").judged).toBe(0)
  })

  it("overwrite is taken only from a one-field mutation with a base", async () => {
    const run = await runJournal(
      [
        { t: "drain" },
        f(0, "b"),
        f(1, "b"),
        f(2, "b"),
        { t: "command", k: 0, values: { title: "c" }, version: "shown" },
        { t: "answer", pick: 0, how: "ok" },
        { t: "answer", pick: 0, how: "ok" },
        { t: "answer", pick: 0, how: "ok" },
        { t: "repeat" },
        { t: "answer", pick: 0, how: "conflict" },
        { t: "act", back: 0, act: "overwrite", from: "now", source: "status" },
      ],
      false
    )
    const repeated = run.calls.find((c) => c.method === "repeat")
    expect(repeated?.baseValues).toBeUndefined()
    // Знімок, з якого модель узяла дію, — `conflict` (після `close` статус
    // уже інший).
    const snaps = repeated!.snapshots
    expect(snaps[snaps.length - 1]?.status.state).toBe("conflict")
    expect(run.calls.filter((c) => c.method === "overwrite")).toEqual([])
  })
})

// Тимчасово для #865 (`journal-counter-base.ts`): за іншої кількості прогонів
// числа інші, звірки немає, і це видно як пропущений тест.
describe("journal model: the counter base of the pinned runs", () => {
  it.skipIf(RUNS !== BASE_RUNS)("every pinned run was compared", () => {
    expectAllCompared()
  })
})
