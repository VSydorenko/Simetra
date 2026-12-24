import fc from "fast-check"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { statusSourceOf, trackedMutation } from "../mutation-status"
import { interruptWithin, modelRun, settleRuns } from "./core-support"
import {
  resetWriteCounters,
  unseenJournalStates,
  writeCounters,
} from "./journal-model"
import { bindChecks, journalWriteModel } from "./journal-oracle-deps"
import { K1 } from "./journal-oracle-keys"
import {
  createJournalRun,
  type HeldRun,
  type CallRecord,
} from "./journal-oracle-runner"
import { runHeader, runJournal } from "./journal-oracle-runs"
import {
  JOURNAL_STEPS,
  SCENARIOS,
  SCENARIO_STIMULI,
  TAIL_SCENARIOS,
  type Step,
} from "./journal-oracle-steps"
import { silentRereads, unknownOverBound } from "./journal-facts"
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
  resetJournalJudgements,
} from "./journal-oracle-judged"
import { MARK_SCENARIOS, MARK_STEPS } from "./journal-oracle-mark"
import { STIMULI, SUB_STIMULI } from "./journal-oracle-tags"
import {
  budgetFor,
  propertyRun,
  searching,
} from "../../../../test/property-run"

/*
 * Модель журналу (спека #810 §5.8, §5.14) над нинішнім `overlay.ts`:
 * судді `journal-invariants.ts` на кожному кроці, розбіжність нинішнього коду
 * — лише мітка `JOURNAL_EXCEPTIONS`. Закріплений прогін дає кожному кроку
 * В1–В23 і А1–А3 судження, зокрема вимогливе, і кожна мітка переліку
 * спрацьовує. Ж1–Ж4 судять окрему властивість лише з шапкою.
 */

const BUDGET_MS = 300_000
const RUNS = 100
const PROPERTY_BUDGET_MS = budgetFor(BUDGET_MS, RUNS, 4)
/** The pinned seed of a run that counts the judgements. */
const PINNED_SEED = 1
/** The pinned seed of its twin without counters: 1 would repeat the same run. */
const PLAIN_SEED = 2
/**
 * One property of this file. Its runs draw no randomness of their own
 * (`pinned-randomness.test.ts`), so the seed alone replays them.
 */
const journalModelRun = (property: string, seed: number) => ({
  ...propertyRun(`journal-model/${property}`, { seed, runs: RUNS }),
  ...interruptWithin(PROPERTY_BUDGET_MS),
})

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(async () => {
  await settleRuns()
  vi.useRealTimers()
})

/** A line delta settled as a refusal, then a purge of its owner: the cell «line erased». */
const LINE_ERASED: readonly Step[] = [
  { t: "drain" },
  { t: "line", line: 0, field: "qty", value: 3 },
  { t: "answer", pick: 0, how: "failed" },
  { t: "purge", k: 0 },
]

/**
 * В18 on the cancelled branch with a foreign write: P, covered only in part,
 * refused with V = `b`, a foreign write of V, M with the base B = `t1` ≠ V,
 * `cancel` P.
 */
const CANCEL_OVER_FOREIGN: readonly Step[] = [
  { t: "drain" },
  { t: "holdReads", on: true },
  { t: "fields", k: 0, values: { title: "b", notes: "y" } },
  { t: "field", k: 0, field: "title", value: "c", base: "row" },
  { t: "answer", pick: 0, how: "failed" },
  { t: "foreign", k: 0, field: "title", value: "b" },
  { t: "act", back: 1, act: "cancel", from: "now", source: "status" },
  { t: "holdReads", on: false },
  { t: "answer", pick: 0, how: "ok" },
  { t: "answer", pick: 0, how: "ok" },
]

/**
 * В14 over a free key: the refusal of K1 and two live calls fill the journal,
 * and a changed value over the refusal takes its place, then is refused too.
 */
const FULL_OVER_FREE: readonly Step[] = [
  { t: "drain" },
  { t: "field", k: 0, field: "title", value: "b", base: "shown" },
  { t: "answer", pick: 0, how: "failed" },
  { t: "tick" },
  { t: "command", k: 1, values: { title: "c" }, version: "shown" },
  { t: "command", k: 2, values: { title: "c" }, version: "shown" },
  { t: "field", k: 0, field: "title", value: "c", base: "shown" },
  { t: "answer", pick: 2, how: "failed" },
]

/** The cells of the row `markDeletion` (§5.12): the property with marks judges them. */
const MARK_CELLS: readonly ActionCell[] = ACTION_CELLS.filter((c) =>
  c.startsWith("markDeletion ")
)

/**
 * What each directed scenario proves for its steps on its own: a demanding
 * judgement, or a label of §5.13 that must fire — where the step's demanding
 * judge (НВП) judges only the header property, which the scenario runner
 * does not run (`staleReplaced`: `overwrite` from an old snapshot, ЗП-4).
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
  fullOver: "demanding",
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
  it.skipIf(searching)(
    "the judges hold on random steps",
    async () => {
      await fc.assert(journalProperty(), journalModelRun("steps", PLAIN_SEED))
    },
    PROPERTY_BUDGET_MS
  )

  // Судження кроку, а не стимул; кожен крок має й вимогливе
  // судження, кожна мітка переліку спрацювала.
  it(
    "the pinned run judges every step В1–В23, А1–А3, and fires every exception",
    async () => {
      resetJournalJudgements()
      await fc.assert(
        journalProperty(),
        journalModelRun("steps judged", PINNED_SEED)
      )
      if (searching) return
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
    PROPERTY_BUDGET_MS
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
        { t: "field", k: 0, field: "title", value: "a", base: "row" },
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
      ["ok", "a"],
      ["foreign", "b"],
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
  // наступника, що ще летить: цей уже осів відмовою до заміни. (Осілий `ok`
  // сам забирає попередника.)
  it("an unknown predecessor whose successor already settled gives no В18.unknown", async () => {
    resetJournalJudgements()
    const f = (value: string): Step => ({
      t: "field",
      k: 0,
      field: "title",
      value,
      base: "row",
    })
    const states: (string | undefined)[] = []
    await runJournal(
      [
        { t: "drain" },
        f("b"),
        f("c"),
        { t: "answer", pick: 0, how: "unavailable" },
        { t: "answer", pick: 0, how: "failed" },
        f("a"),
      ],
      false,
      () => ({
        call: (made) => {
          if (made.seq === 2) states.push(...made.before.values())
        },
      })
    )
    expect(states).toEqual(["unknown", "failed"])
    expect(judgementsOf("В18").judged).toBeGreaterThan(0)
    expect(judgementsOf("В17").judged).toBeGreaterThan(0)
    expect(judgementsOf("В18.unknown").judged).toBe(0)
  })

  // #1066, #1332: «Скасувати» зі знімка, стан якого вже минув. Мутація
  // лишається в журналі, і відмова сервера має де показатись.
  const cancel = (back: number, from: "now" | "old" = "now"): Step => ({
    t: "act",
    back,
    act: "cancel",
    from,
    source: "status",
  })
  const mark = (k: number): Step => ({ t: "mark", k, mark: false })
  const title: Step = {
    t: "field",
    k: 0,
    field: "title",
    value: "a",
    base: "shown",
  }
  it.each<[string, Step[], string]>([
    [
      "the row left `removed` by a purge",
      [
        { t: "remove", k: 0 },
        mark(0),
        { t: "purge", k: 0 },
        cancel(0),
        { t: "answer", pick: 0, how: "failed" },
      ],
      "failed",
    ],
    [
      "the refusal came after the snapshot",
      [
        { t: "remove", k: 0 },
        mark(0),
        { t: "answer", pick: 0, how: "failed" },
        cancel(0, "old"),
      ],
      "failed",
    ],
    [
      "#1066, seed 624625812",
      [
        mark(0),
        { t: "remove", k: 0 },
        mark(0),
        { t: "purge", k: 0 },
        title,
        title,
        cancel(3),
      ],
      "pending",
    ],
    [
      "#1332, seed 394220715",
      [
        { t: "remove", k: 1 },
        mark(1),
        { t: "purge", k: 1 },
        cancel(0),
        { t: "remove", k: 0 },
        { t: "look", k: 0 },
      ],
      "pending",
    ],
    [
      "#1332, seed 747823801",
      [
        mark(0),
        { t: "remove", k: 0 },
        { t: "purge", k: 0 },
        mark(1),
        { t: "answer", pick: 3, how: "ok" },
        title,
        cancel(2),
        title,
      ],
      "pending",
    ],
  ])(
    "a cancel of a passed snapshot changes nothing: %s",
    async (_, steps, state) => {
      let before: unknown
      let acted: CallRecord | undefined
      const seen: unknown[] = []
      await runHeader(steps, false, (facts) => ({
        act: (snap) => {
          acted = snap.call
          before = facts.statusOf(acted)
        },
        step: (s, index) => {
          if (s.t === "act") seen.push(facts.statusOf(acted!) === before)
          if (index === steps.length - 1)
            seen.push(facts.statusOf(acted!)?.state)
        },
      }))
      expect(seen).toEqual([true, state])
    }
  )

  // #1341, сид 1322425764. Відповідь «рядка немає» стирає чергу ключа, і стерту
  // відмову дельти забирає новіша позначка, що стоїть зі своєю. Між стиранням і
  // осіданням сусідньої правки суддя питав її базу, не бачивши стирання, і
  // вважав вихід дельти безпричинним.
  it("an erased refusal leaves for a newer refused mark that stays (#1341)", async () => {
    const states: (string | undefined)[][] = []
    const mark = (on: boolean): Step => ({ t: "mark", k: 0, mark: on })
    await runJournal(
      [
        { t: "remove", k: 0 },
        { t: "line", line: 0, field: "qty", value: 1 },
        mark(false),
        { t: "field", k: 1, field: "title", value: "a", base: "shown" },
        { t: "drain" },
        mark(true),
        { t: "answer", pick: 0, how: "failed" },
        mark(false),
        { t: "act", back: 0, act: "retry", from: "now", source: "status" },
        mark(false),
        mark(false),
      ],
      false,
      (facts) => ({
        act: () => {
          states.push(facts.calls.map((c) => facts.statusOf(c)?.state))
        },
      })
    )
    // Перша дія — «Скасувати» зливу над позначкою: доти її відмову видно.
    expect(states[0]).toEqual(["settled", "failed", "settled"])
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
          { t: "field", k: 0, field: "title", value: "c", base: "shown" },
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

  // К2 показує лише список, без `notes`, тож новіша стартує з перечитування
  // бази. Його відповідь «рядка немає» стирає чергу й тим самим `commit` осідає
  // новішу без `run`; стерту відмову вона забирає, бо вже стартувала.
  it("an erased refusal leaves for a started edit that sends no run", async () => {
    for (const beforeWrite of [false, true]) {
      const run = await runJournal(
        [
          { t: "drain" },
          { t: "command", k: 1, values: { title: "b" }, version: "shown" },
          { t: "answer", pick: 0, how: "failed" },
          { t: "holdReads", on: true },
          { t: "field", k: 1, field: "notes", value: "x", base: "shown" },
          { t: "remove", k: 1 },
          { t: "holdReads", on: false },
        ],
        beforeWrite
      )
      const [refused, newer] = run.calls.slice(-2)
      expect(statusSourceOf(refused!.mutation!)!.status().state).toBe("settled")
      expect(newer!.runs).toEqual([])
      expect(await newer!.mutation!.settled).toMatchObject({
        ok: false,
        error: { code: "data.mutation-erased" },
      })
    }
  })

  // Дельта стартувала й чекає ТЧ: стирання осідає її без `run`, та відмову вона
  // забирає (сид 1896527718, стиснуто).
  it("an erased refusal leaves for a started delta that waits for its section", async () => {
    for (const beforeWrite of [false, true]) {
      const run = await runJournal(
        [
          { t: "field", k: 0, field: "title", value: "b", base: "shown" },
          { t: "answer", pick: 0, how: "failed" },
          { t: "holdReads", on: true },
          { t: "line", line: 0, field: "qty", value: 1 },
          { t: "purge", k: 0 },
        ],
        beforeWrite
      )
      const [refused, delta] = run.calls.slice(-2)
      expect(statusSourceOf(refused!.mutation!)!.status().state).toBe("settled")
      expect(delta!.runs).toEqual([])
    }
  })

  // Стерта відмова виходить на своєму осіданні, а новіша, що її забрала,
  // випадає тим самим кроком. Без миті осідання суддя застав би журнал уже без
  // новішої й назвав би вихід безпідставним.
  it("a refusal leaves at its settle, before an erasure of the same step", async () => {
    const run = await runJournal(
      [
        { t: "answer", pick: 0, how: "ok" },
        { t: "refresh" },
        { t: "line", line: 0, field: "qty", value: 1 },
        { t: "field", k: 0, field: "title", value: "a", base: "shown" },
        { t: "remove", k: 0 },
        { t: "field", k: 0, field: "title", value: "a", base: "shown" },
        { t: "answer", pick: 0, how: "stale" },
      ],
      false
    )
    expect(run.calls).toHaveLength(3)
  })

  // Запис поверх відмови за повної межі: закріплений сид майже весь В14.write
  // дає зайнятим ключем, тож І-поле над вільним — звідси.
  it("В14.write: at the journal limit a changed value takes the place of the refusal it covers", async () => {
    resetJournalJudgements()
    for (const beforeWrite of [false, true]) {
      const run = await runJournal(FULL_OVER_FREE, beforeWrite)
      expect(run.calls.at(-1)!.journalAt).toBe(3)
      expect(run.runs.at(-1)!.call).toBe(run.calls.at(-1))
    }
    const { demandingBy, excused } = judgementsOf("В14.write")
    expect(demandingBy["І-поле: виклик"] ?? 0).toBeGreaterThan(0)
    expect(demandingBy["І-поле"] ?? 0).toBeGreaterThan(0)
    expect(excused).toEqual({})
  })

  // Після `cancel` P клітинка M — її база B, тож передперевірка відмовляє без
  // `run`. Клітинка від скасованого P дала б `run` з V ≠ B — НТП (а).
  it("В18.cancel: the cell of a cancelled predecessor sends no run", async () => {
    resetJournalJudgements()
    for (const beforeWrite of [false, true]) {
      const run = await runJournal(CANCEL_OVER_FOREIGN, beforeWrite)
      expect(run.runs.map((r) => r.call?.seq)).toEqual([0])
      expect(run.fake.row("Catalog.Task", K1)!.values.title).toBe("b")
    }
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
        journalModelRun("header judged", PINNED_SEED)
      )
      if (searching) return
      expect(limitRuns).toBeGreaterThan(0)
      expect(unseenJournalStates()).toEqual([])
      // Твердження прив'язки `run` → виклик справді звіряло обидві прив'язки.
      expect(bindChecks.count).toBeGreaterThan(0)
      // Вимогливе судження, де очікуване відрізняється від даного викликачем:
      // базу передано, відмова вийшла на осіданні, версію зрушено (і ланцюгом)
      // чи лишено — за причиною.
      const { baseHanded, leftOnSettle, versionMoved, versionChained } =
        writeCounters
      // Епохи версій цей раннер не перемикає: причину `epoch` судить модель ядра.
      const { epoch, ...kept } = writeCounters.versionKept
      expect(epoch).toBe(0)
      expect(
        Object.entries({
          baseHanded,
          leftOnSettle,
          versionMoved,
          versionChained,
          ...kept,
        }).filter(([, count]) => count === 0)
      ).toEqual([])
      expect(silentRereads(writeCounters.rereads)).toEqual([])
      expect(unknownOverBound(journalJudgements.units)).toEqual([])
      for (const s of NVP_STEPS)
        expect(
          judgementsOf(s).demandingBy["НВП (Ж3)"] ?? 0,
          `${s}: no judgement of НВП (Ж3)`
        ).toBeGreaterThan(0)
    },
    PROPERTY_BUDGET_MS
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
        journalModelRun("header marks", PINNED_SEED)
      )
      if (searching) return
      expect(writeCounters.settledOk.markDeletion).toBeGreaterThan(0)
    },
    PROPERTY_BUDGET_MS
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

  // За один `drain` команда осідає відмовою, відповідь «рядка немає» стирає
  // чергу, стара відмова виходить під командою, і лише тоді злив скасовує саму
  // команду (сид -841232781, стиснуто).
  it("Ж3: an erased refusal left for a command the same step then cancels", async () => {
    for (const beforeWrite of [false, true])
      await runHeader(
        [
          { t: "field", k: 0, field: "title", value: "b", base: "shown" },
          { t: "answer", pick: 0, how: "failed" },
          { t: "command", k: 0, values: { title: "a" }, version: "shown" },
          { t: "holdReads", on: true },
          { t: "remove", k: 0 },
        ],
        beforeWrite
      )
  })

  // Те саме, коли команда — `unknown`: злив знімає її показ, а не скасовує.
  it("Ж3: an erased refusal left for an unknown command the same step then dismisses", async () => {
    for (const beforeWrite of [false, true])
      await runHeader(
        [
          { t: "field", k: 0, field: "title", value: "b", base: "shown" },
          { t: "answer", pick: 0, how: "failed" },
          { t: "command", k: 0, values: { title: "a" }, version: "shown" },
          { t: "answer", pick: 0, how: "unavailable" },
          { t: "holdReads", on: true },
          { t: "remove", k: 0 },
        ],
        beforeWrite
      )
  })

  // Долі стертої `unknown` людина ще не бачила: скасування новішої її не
  // забирає, показ знімає лише сама людина.
  it("І-поле: the cancel of a newer mutation leaves an older erased unknown in the journal", async () => {
    const steps: readonly Step[] = [
      { t: "field", k: 0, field: "title", value: "b", base: "shown" },
      { t: "answer", pick: 0, how: "unavailable" },
      { t: "command", k: 0, values: { title: "a" }, version: "shown" },
      { t: "answer", pick: 0, how: "failed" },
      { t: "purge", k: 0 },
      { t: "act", back: 0, act: "cancel", from: "now", source: "status" },
    ]
    for (const beforeWrite of [false, true]) {
      const seen: unknown[] = []
      await runJournal(steps, beforeWrite, (facts) => ({
        step: () => seen.push(facts.calls.map((c) => facts.statusOf(c)?.state)),
      }))
      expect(seen.slice(-2)).toEqual([
        ["unknown", "failed"],
        ["unknown", "settled"],
      ])
      await runHeader(steps, beforeWrite)
    }
  })

  // Відмовлений межею виклик у чергу не стає, тож Ж4 ключа не судить: рахунок
  // перечитування від нього назвав би доведеним те, чого ніхто не перевірив.
  it.each([
    { by: "refused journal-full", others: [1, 2], full: 1, judged: 0 },
    { by: "admitted", others: [1], full: 0, judged: 1 },
  ])(
    "Ж4: a call $by over an open re-read counts $judged judgements of it",
    async ({ others, full, judged }) => {
      resetWriteCounters()
      await runHeader(
        [
          { t: "drain" },
          { t: "holdReads", on: true },
          { t: "field", k: 0, field: "title", value: "b", base: "shown" },
          { t: "answer", pick: 0, how: "failed" },
          ...others.map((k) => ({
            t: "command" as const,
            k,
            values: { title: "c" },
            version: "shown" as const,
          })),
          { t: "command", k: 0, values: { notes: "z" }, version: "shown" },
        ],
        false
      )
      expect(writeCounters.journalFull).toBe(full)
      const { closed, pending, unsure } = writeCounters.rereads.call
      expect(closed + pending + unsure).toBe(judged)
    }
  )

  // Ядро, що ставить у чергу виклик вільного ключа й запускає його згодом,
  // решти суддів не порушує: порядок і поступ черги правильні. Підмінено лише
  // стан, який виклик бачить одразу після повернення.
  it("Ж4: a call queued on a free key is a violation of its own", async () => {
    const model = journalWriteModel()
    const seen: string[] = []
    const run = await createJournalRun({
      beforeWrite: false,
      hooks: [
        (facts) => {
          const h = model.hooks(facts)
          return {
            ...h,
            called: (c) => {
              const mutation = c.mutation!
              const real = statusSourceOf(mutation)!
              seen.push(real.status().state)
              let returned = false
              c.mutation = trackedMutation(mutation.id, mutation.settled, {
                status: () =>
                  returned
                    ? real.status()
                    : { id: mutation.id, state: "queued" },
                subscribe: (listener) => real.subscribe(listener),
              })
              h.called?.(c)
              returned = true
              c.mutation = mutation
            },
          }
        },
      ],
    })
    try {
      for (const step of [
        { t: "drain" },
        { t: "field", k: 0, field: "title", value: "b", base: "shown" },
        { t: "answer", pick: 0, how: "ok" },
        { t: "drain" },
      ] satisfies Step[])
        await run.step(step)
    } finally {
      await run.close()
    }
    // Ключ справді вільний: справжнє ядро почало спробу у виклику.
    expect(seen).toEqual(["pending"])
    expect(model.violations).toEqual([
      expect.stringContaining("Ж4: queued on a free key"),
    ])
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

  it.skipIf(searching)(
    "Ж1–Ж4 hold on random header steps",
    async () => {
      await fc.assert(
        fc.asyncProperty(HEADER_STEPS, fc.boolean(), (steps, beforeWrite) =>
          modelRun(runHeader(steps, beforeWrite)).then(() => undefined)
        ),
        journalModelRun("header", PLAIN_SEED)
      )
    },
    PROPERTY_BUDGET_MS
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

  it.skipIf(searching)(
    "the judges hold on random steps with marks",
    async () => {
      await fc.assert(
        fc.asyncProperty(MARK_STEPS, fc.boolean(), (steps, beforeWrite) =>
          modelRun(runJournal(steps, beforeWrite)).then(() => undefined)
        ),
        journalModelRun("marks", PLAIN_SEED)
      )
    },
    PROPERTY_BUDGET_MS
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
        journalModelRun("marks judged", PINNED_SEED)
      )
      if (searching) return
      expect(
        MARK_CELLS.filter((c) => journalJudgements.cells[c] === 0)
      ).toEqual([])
      expect(unknownOverBound(journalJudgements.units)).toEqual([])
    },
    PROPERTY_BUDGET_MS
  )
})

describe("journal model: the sequences А1–А3 (field-refusal spec §5.14)", () => {
  const both = async (steps: readonly Step[]) => {
    resetJournalJudgements()
    for (const beforeWrite of [false, true])
      await runJournal(steps, beforeWrite)
  }

  // І-1: відмова P версії не рухає — `run` M несе версію викликача, сервер
  // відмовляє, і чуже значення ціле (#863).
  // Позначка — єдина, чию версію черга взагалі рухає: лише в неї модель
  // судить причину «попередник відмовлений».
  it.each([
    { based: true, successor: "command" },
    { based: false, successor: "command" },
    { based: true, successor: "mark" },
    { based: false, successor: "mark" },
  ])(
    "А1: behind a refused predecessor (with a base: $based) the $successor sends the caller's version and is refused",
    async ({ based, successor }) => {
      const steps = SCENARIOS.ownAgainst!.map((s): Step => {
        if (s.t === "command" && successor === "mark")
          return { t: "mark", k: 0, mark: true }
        return s.t === "field" && s.value === "b" && !based
          ? { t: "command", k: 0, values: { title: "b" }, version: "shown" }
          : s
      })
      resetWriteCounters()
      resetJournalJudgements()
      for (const beforeWrite of [false, true]) {
        const run = await runHeader(steps, beforeWrite)
        const [p, m] = run.calls.slice(-2)
        expect(p!.runs.map((r) => r.outcome)).toEqual(["command.conflict"])
        expect(
          m!.runs.map((r) => [
            r.outcome,
            (r.operation as { expectedVersion?: number }).expectedVersion,
          ])
        ).toEqual([["command.conflict", m!.expectedVersion]])
        expect(run.fake.row("Catalog.Task", K1)!.values.title).toBe("b")
      }
      expect(writeCounters.versionKept.refused).toBe(
        successor === "mark" ? 2 : 0
      )
      if (based && successor === "command")
        expect(judgementsOf("А1").demandingBy["НТП (а)"] ?? 0).toBeGreaterThan(
          0
        )
    }
  )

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
  // фейк ще тримає саме читання: після строку ключ вільний — В6, не В7.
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
