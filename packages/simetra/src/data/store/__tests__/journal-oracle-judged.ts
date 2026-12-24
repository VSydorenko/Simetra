import { DataError } from "../../errors"
import { statusSourceOf } from "../mutation-status"
import { mutationOf } from "./core-support"
import type { Mutation, Values } from "../types"
import {
  emptyUnits,
  erasureClassifier,
  answeredKeys,
  type UnknownCause,
} from "./journal-facts"
import { expectedBases, handedOver } from "./journal-base"
import {
  ACTION_CELLS,
  JOURNAL_EXCEPTIONS,
  JUDGES,
  confirmedCells,
  judgeAction,
  judgeActions,
  judgeCovered,
  judgeFull,
  judgeReplaced,
  judgeNoRun,
  judgeNoop,
  judgeSurface,
  judgeWire,
  judgeWrite,
  serverOf,
  type ActionCell,
  type JournalException,
  type JudgeName,
  type JudgedAction,
  type JudgedCall,
  type JudgedState,
  type JudgedWrite,
} from "./journal-invariants"
import {
  credited,
  verdictOf,
  withSubject,
  type Counted,
  type Fired,
} from "./journal-verdict"
import { KEYS } from "./journal-oracle-keys"
import {
  factOf,
  type ActionSnapshot,
  type CallMethod,
  type CallRecord,
  type JournalFacts,
  type JournalHooks,
} from "./journal-oracle-runner"
import type { Act } from "./journal-oracle-steps"
import {
  STIMULI,
  SUB_STIMULI,
  countAct,
  countAnswer,
  countCall,
  countErase,
  countRunArrived,
  countStatuses,
  type StepTag,
  type Stimulus,
  type SubStimulus,
} from "./journal-oracle-tags"
import { fateAfter, retryAfter } from "./write-fate-judge"

/*
 * Судді журналу в раннері журналу (спека #810 §5.8): адаптер історії раннера
 * (`CallRecord`) до `JudgedCall`, виклик суддів `journal-invariants.ts` у
 * мить кожного факту й лічильники суджень за кроками. Лічильник
 * кроку — судження оракула над суб'єктами, яких предикат кроку
 * (`journal-oracle-tags.ts`) мітить, а не стимул.
 */

/** What a judgement counted for a step: every one, the demanding ones, and each exception. */
export interface StepJudgements {
  judged: number
  demanding: number
  /** The demanding judgements of each judge. */
  demandingBy: Partial<Record<JudgeName, number>>
  excused: Partial<Record<JournalException, number>>
}

/**
 * The demanding judges of each step (the plan's table «Кроки й вердикт»,
 * НВП aside: it is Ж3 of the header property): each gives the step a
 * demanding judgement in the pinned run, so a judge switched off is seen.
 */
/**
 * The judges each exception excuses (its §5.13 row seen by each): each pair
 * fires in the pinned run, so a judge that stops failing on old code is seen.
 */
export const EXCEPTION_JUDGES: Readonly<
  Record<JournalException, readonly JudgeName[]>
> = {
  "ЗП-4": ["таблиця дій", "прив'язка"],
}

export const STEP_VERDICTS: Readonly<
  Record<Stimulus, readonly JudgeName[]> &
    Partial<Record<SubStimulus, readonly JudgeName[]>>
> = {
  В1: ["таблиця дій"],
  В2: ["таблиця дій"],
  В3: ["НТП: немає run"],
  В4: ["НТП (а)", "одна поверхня"],
  В5: ["таблиця дій"],
  В6: ["І-поле"],
  В7: ["НТП (а)"],
  В8: ["прив'язка", "НТП (а)"],
  В9: ["прив'язка", "НТП: дія без run"],
  В10: ["прив'язка", "НТП: дія без run"],
  В11: ["прив'язка", "НТП (а)"],
  В12: ["прив'язка"],
  // `held`: дія зі статусу іншої спроби чи заміненої відмови нічого не робить.
  "В12.attempt": ["прив'язка"],
  "В12.replaced": ["прив'язка"],
  В13: ["НТП (а)"],
  В14: ["І-поле"],
  В15: ["І-поле"],
  В16: ["І-поле", "таблиця дій"],
  В17: ["І-поле"],
  // Стара база за успішним попередником — `conflict` без `run`.
  В18: ["НТП (б)", "НТП: немає run"],
  // Гілка скасованого попередника: клітинка — база, НТП (а) вимоглива.
  "В18.cancel": ["НТП (а)"],
  // `noop`: нічого не йде й у журнал не стає, тож судити є лише Б2.
  В19: ["Б2"],
  В20: ["прив'язка", "НТП: дія без run"],
  В21: ["НТП (б)", "НТП: немає run"],
  В22: ["НТП (а)"],
  // Базу передано: очікуване клітинки відрізняється від даного викликачем.
  "В22.base": ["НТП (а)"],
  В23: ["І-поле"],
  А1: ["НТП (а)"],
  А2: ["І-поле"],
  А3: ["таблиця дій"],
}

const ALL_TAGS: readonly StepTag[] = [...STIMULI, ...SUB_STIMULI]

/**
 * Which judgements a mark of each step counts (the plan's table «Кроки й
 * вердикт»), a closed table: a new step does not compile without its row.
 *
 * - `event` — the mark follows an event (a call or an action made, a refusal
 *   erased, overwritten, its predecessor cancelled or dismissed): only a
 *   judgement made at the step of the mark or later is about the event.
 * - `cause` — the mark is the outcome of an attempt of the call (its refusal
 *   settled, its `run` answered or arrived): only a judgement over that same
 *   attempt counts, also one made before the mark (the wire of its `run`),
 *   never one over another attempt of the call.
 */
export const STEP_CREDIT = {
  В1: "cause",
  В2: "cause",
  В3: "cause",
  В4: "cause",
  В5: "cause",
  В6: "event",
  В7: "event",
  В8: "event",
  В9: "event",
  В10: "event",
  В11: "event",
  В12: "event",
  В13: "event",
  В14: "event",
  В15: "event",
  В16: "event",
  В17: "event",
  В18: "event",
  В19: "event",
  В20: "event",
  В21: "event",
  В22: "cause",
  В23: "event",
  А1: "cause",
  А2: "event",
  А3: "cause",
  "В7.reread": "event",
  "В14.write": "event",
  "В14.overwrite": "event",
  "В7.inflight": "event",
  "В12.attempt": "event",
  "В12.server": "event",
  "В12.replaced": "event",
  "В12.inflight": "event",
  "В15.purge": "event",
  "В15.removed": "event",
  "В18.cancel": "event",
  "В18.unknown": "event",
  "В20.none": "event",
  "В20.now": "event",
  "В21.cancel": "event",
  "В22.base": "event",
} as const satisfies Readonly<Record<StepTag, "event" | "cause">>

/**
 * A judgement as the pipeline gave it: the step it was made in and the
 * identity of the current attempt of each call among its subjects.
 */
export interface Made {
  readonly judgement: Counted | Fired
  readonly at: number
  readonly attempts: ReadonlyMap<object, object | undefined>
}
/** A mark of a subject: the step it was set in and the subject's attempt then. */
export interface Mark {
  readonly at: number
  readonly attempt: object | undefined
}

declare const creditable: unique symbol
/**
 * A step that counts a judgement. Only `creditsOf` makes one, after it
 * compares the judgement with the mark (the step, or the attempt): a counter
 * of a step takes nothing else.
 */
export type Credit = StepTag & { readonly [creditable]: true }

/** The counter of a step a judgement reaches: only through a `Credit`. */
const stepCounter = (
  steps: Record<StepTag, StepJudgements>,
  credit: Credit
): StepJudgements => steps[credit as StepTag]

/** Whether a mark counts a judgement over its subject, by `STEP_CREDIT`. */
const counts = (step: StepTag, made: Made, subject: object, mark: Mark) =>
  STEP_CREDIT[step] === "event"
    ? made.at >= mark.at
    : mark.attempt !== undefined && made.attempts.get(subject) === mark.attempt

/** The steps a judgement counts for: its subjects' marks, by `STEP_CREDIT`. */
export function creditsOf(
  made: Made,
  marksOf: (s: object) => ReadonlyMap<StepTag, readonly Mark[]> | undefined
) {
  const credits = new Set<Credit>()
  for (const s of made.judgement.subjects)
    for (const [t, marks] of marksOf(s) ?? [])
      if (marks.some((mark) => counts(t, made, s, mark)))
        credits.add(t as Credit)
  return credits
}

const emptyCounters = () => ({
  steps: Object.fromEntries(
    ALL_TAGS.map((t) => [
      t,
      { judged: 0, demanding: 0, demandingBy: {}, excused: {} },
    ])
  ) as Record<StepTag, StepJudgements>,
  /** Each exception that excused a judgement, over all steps. */
  fired: Object.fromEntries(JOURNAL_EXCEPTIONS.map((e) => [e, 0])) as Record<
    JournalException,
    number
  >,
  /** Each exception by the judge whose judgement it excused. */
  firedBy: Object.fromEntries(JOURNAL_EXCEPTIONS.map((e) => [e, {}])) as Record<
    JournalException,
    Partial<Record<JudgeName, number>>
  >,
  /** The judgements of each judge. */
  judges: Object.fromEntries(JUDGES.map((j) => [j, 0])) as Record<
    JudgeName,
    number
  >,
  /** The demanding judgements of each judge (passed without an exception). */
  demanding: Object.fromEntries(JUDGES.map((j) => [j, 0])) as Record<
    JudgeName,
    number
  >,
  /** The refusals each judge judged demanding and unknown (the bound's unit). */
  units: emptyUnits(JUDGES),
  /** The demanding judgements of the action table by its cell (§5.12). */
  cells: Object.fromEntries(ACTION_CELLS.map((c) => [c, 0])) as Record<
    ActionCell,
    number
  >,
  /** The judgements not made, by judge and cause of §5.11: a fact was unknown. */
  unknown: Object.fromEntries(JUDGES.map((j) => [j, {}])) as Record<
    JudgeName,
    Partial<Record<UnknownCause, number>>
  >,
})

/** The judgement counters of the journal model; reset before a property. */
export let journalJudgements = emptyCounters()
export function resetJournalJudgements() {
  journalJudgements = emptyCounters()
}

/** The method of the runner as the judges see it: a closed table (a new method does not compile without its row). */
const JUDGED_METHOD = {
  field: "update",
  fields: "update",
  command: "update",
  overwrite: "update",
  repeat: "update",
  line: "line",
  markDeletion: "markDeletion",
} as const satisfies Record<CallMethod, JudgedCall["method"]>

const IN_FLIGHT: ReadonlySet<string> = new Set(["queued", "pending"])

/**
 * The steps whose verdict names НВП (the plan's table «Кроки й вердикт»):
 * НВП is Ж3, which judges only the header property, so each of them gets a
 * judgement of Ж3 there. В21 (line deltas only) has no НВП by §5.8; В19 is a
 * local `noop`, never in the journal Ж3 judges (Б2 judges it).
 */
export const NVP_STEPS: readonly Stimulus[] = [
  "В1",
  "В2",
  "В3",
  "В4",
  "В5",
  "В6",
  "В7",
  "В8",
  "В9",
  "В10",
  "В11",
  "В12",
  "В13",
  "В14",
  "В15",
  "В18",
  "В20",
  "В22",
  "В23",
  "А1",
  "А2",
]

/** The judges as an observer of one journal run, and what they saw. */
export interface JournalJudges {
  readonly hooks: (facts: JournalFacts) => JournalHooks
  /** Unexcused judgements: the oracle's verdict. */
  readonly violations: string[]
  /** Adds this run's judgements to `journalJudgements` by the steps tagged. */
  readonly finish: () => void
  /** A demanding judgement another judge made over these calls (Ж3 of the header property). */
  readonly credit: (calls: readonly object[], judge: JudgeName) => void
}

export function journalJudges(): JournalJudges {
  const violations: string[] = []
  /** What the pipeline gave the counters this run; `finish` adds it up. */
  const records: Made[] = []
  /** The marks of each subject: the step and the subject's attempt of each. */
  const tags = new WeakMap<object, Map<StepTag, Mark[]>>()
  /** The action events of each call (the subjects of В8–В12, В20, В23). */
  const eventsOf = new WeakMap<object, object[]>()
  /** The step running now (the runner's index); a judgement and a mark take it. */
  let stepNow = () => 0
  /** The identity of the current attempt of a call; `undefined` — not a call. */
  let attemptOf: (subject: object) => object | undefined = () => undefined
  const tagAt = (subject: object, step: StepTag, mark: Mark) => {
    const marks = tags.get(subject) ?? new Map<StepTag, Mark[]>()
    marks.set(step, [...(marks.get(step) ?? []), mark])
    tags.set(subject, marks)
  }
  const tag = (subject: object, step: StepTag) =>
    tagAt(subject, step, { at: stepNow(), attempt: attemptOf(subject) })
  const keep = (judgement: Counted | Fired) =>
    records.push({
      judgement,
      at: stepNow(),
      attempts: new Map(judgement.subjects.map((s) => [s, attemptOf(s)])),
    })
  let at = "setup"

  const verdict = verdictOf({
    count: keep,
    fired: keep,
    violation: (message) => violations.push(`${at}: ${message}`),
  })

  const hooks = (facts: JournalFacts): JournalHooks => {
    stepNow = () => facts.step()
    const judged = new Map<CallRecord, JudgedCall>()
    /**
     * The identity of each call's current attempt: a new one at the call and
     * at its `retry` that takes effect — in the action itself, before the
     * `run` of the new attempt arrives (the runner records its mutation only
     * after the action returns).
     */
    const attemptId = new Map<CallRecord, object>()
    attemptOf = (subject) => attemptId.get(subject as CallRecord)
    const erasure = erasureClassifier<CallRecord>({
      calls: () => facts.calls,
      keyOf: (c) => c.key,
      inJournal: (c) => facts.inJournal(c),
      step: () => facts.step(),
    })
    let closed = false
    const bases = expectedBases<JudgedCall>()
    const firstState = new Map<
      CallRecord,
      { state: JudgedState | undefined; full: boolean }
    >()
    const writes: JudgedWrite[] = []
    /** Actions of the step, judged at its end. */
    let acted: {
      event: object
      snap: ActionSnapshot
      what: Act
      held: boolean
      then: { value: unknown } | undefined
      now: { value: unknown } | undefined
      carrier: boolean
      statusAt: unknown
      retried: boolean
      /** The `run`s of the call before the action. */
      runsAt: number
      made?: CallRecord
    }[] = []

    const j = (c: CallRecord) => judged.get(c)!
    /** The calls whose attempt left `queued` for its start (a host's view). */
    const started = new Set<CallRecord>()
    /** The calls the user took out by an action that took effect. */
    const byUser = new Set<CallRecord>()
    const fieldOf = (c: CallRecord) =>
      c.method === "line" ? undefined : Object.keys(c.values)[0]
    const adapt = (c: CallRecord): JudgedCall => {
      const before = new Map<
        JudgedCall,
        { state: JudgedState; inJournal: boolean }
      >()
      for (const [p, state] of c.before)
        before.set(j(p), { state, inJournal: facts.inJournal(p) })
      const runs = () =>
        c.runs
          .slice(attemptFrom.get(c) ?? 0)
          .map((r) => (r.outcome === undefined ? undefined : factOf(r)))
      return {
        subject: c,
        seq: c.seq,
        key: c.key,
        method: JUDGED_METHOD[c.method],
        line: c.line,
        values: c.values,
        base: c.baseValues,
        // База — теж мить: `baseOf` відпускає відмови, що вийшли, тож стирання,
        // яке їх вивело, класифікатор мусить побачити раніше.
        expected: (f) => {
          observe()
          return bases.baseOf(j(c), f)
        },
        seen: c.expectedVersion,
        step: c.step,
        before,
        accepted: () => {
          const s = firstState.get(c)?.state
          return (
            s !== undefined &&
            (IN_FLIGHT.has(s) ||
              s === "conflict" ||
              s === "unknown" ||
              acceptedFailed.has(c))
          )
        },
        full: () => firstState.get(c)?.full === true,
        status: () => facts.statusOf(c),
        inJournal: () => facts.inJournal(c),
        left: () => bases.leftFor(j(c)),
        acted: () => byUser.has(c),
        erased: () => erasure.of(c),
        fate: () => fateAfter(runs()),
        started: () => started.has(c),
        attemptRuns: () =>
          c.runs.slice(attemptFrom.get(c) ?? 0).map((r) => r.outcome),
        retryable: () => {
          const m = c.attempts[c.attempts.length - 1]
          const result = m === undefined ? undefined : c.results.get(m)
          return result?.ok === false && retryAfter(runs(), result.error.code)
        },
      }
    }
    /** Calls whose first status was a refusal held in the journal (`failed` with `cancel`). */
    const acceptedFailed = new Set<CallRecord>()

    const all = () => facts.calls.map(j)
    /** The action event of the call's last `retry` that took effect. */
    const retryOf = new Map<CallRecord, object>()
    /** The index in `runs` of a call where its current attempt (`retry`) began. */
    const attemptFrom = new Map<CallRecord, number>()
    /**
     * Події миті для класифікатора стирання (`erasureClassifier`):
     * публічні статуси викликів, рядки виглядів ключів і відповіді фейка за
     * ключами. Рішення «стерто» — лише класифікатора; миті — до кожного
     * виклику й дії та наприкінці кроку, бо стирання стосується лише
     * викликів, зроблених до нього.
     */
    const answered = answeredKeys(facts.fake)
    const observe = () => {
      if (closed) return
      erasure.observe({
        statuses: new Map(facts.calls.map((c) => [c, facts.statusOf(c)])),
        rows: new Map(KEYS.map((k) => [k, facts.rowOf(k)])),
        answers: answered(),
        readsInFlight: facts.fake.pending.length > 0,
      })
    }

    /** The settle of an attempt is a moment: its refusal leaves for a newer call before a later read erases that one. */
    const settles = (mutation: Mutation) =>
      void mutation.settled.then(() => {
        observe()
        bases.sync()
      })

    return {
      call: (made) => {
        at = `step ${facts.step()} call ${made.seq}`
        observe()
        attemptId.set(made, {})
        judged.set(made, adapt(made))
        bases.calling(j(made))
        countCall(facts, made, tag)
      },
      called: (made) => {
        const status = facts.statusOf(made)
        const full =
          status?.error instanceof DataError &&
          status.error.code === "data.journal-full"
        firstState.set(made, { state: status?.state, full })
        if (status?.state === "failed" && status.cancel !== undefined)
          acceptedFailed.add(made)
        if (made.mutation !== undefined) {
          const source = statusSourceOf(made.mutation)
          const seen = () => {
            if (source?.status().state === "pending") started.add(made)
          }
          seen()
          source?.subscribe(seen)
          settles(made.mutation)
        }
        bases.called(j(made).accepted())
        // Заміна в мить виклику: відмова, що була в журналі, осіла без дії
        // користувача.
        const replaced = [...made.before]
          .filter(
            ([p, state]) =>
              (state === "failed" ||
                state === "conflict" ||
                state === "unknown") &&
              j(made).before.get(j(p))!.inJournal &&
              facts.statusOf(p)?.state === "settled"
          )
          .map(([p]) => j(p))
        judgeNoop(j(made), verdict)
        judgeReplaced(j(made), replaced, verdict)
        judgeFull(j(made), verdict)
        // Дія `overwrite` раннера — цей виклик.
        if (made.from !== undefined)
          for (const a of acted)
            if (a.snap === made.from && a.what === "overwrite") {
              a.made = made
              // Виклик `overwrite` — суб'єкт кроку його дії (НТП (а) його `run`).
              for (const [t, marks] of tags.get(a.event) ?? [])
                for (const mark of marks)
                  tagAt(made, t, { at: mark.at, attempt: attemptOf(made) })
            }
      },
      arrive: (run) => {
        at = `step ${facts.step()} run ${run.seq}`
        countRunArrived(facts, run, tag)
        if (run.call === undefined) return
        const op = run.operation as
          { values?: Values; expectedValues?: Values } | undefined
        // «Базу передано»: лише коли очікуване відрізняється від даного.
        const call = j(run.call)
        if (
          call.method === "update" &&
          Object.keys(call.values).some((f) =>
            handedOver(call, call.expected(f), f)
          )
        )
          tag(run.call, "В22.base")
        // `run` спроби `retry` судиться й на кроці її дії (В8).
        const retry = retryOf.get(run.call)
        judgeWire(
          call,
          { values: op?.values ?? {}, expected: op?.expectedValues },
          retry === undefined ? verdict : withSubject(verdict, retry)
        )
      },
      answered: (run) => {
        at = `step ${facts.step()} answer ${run.seq}`
        countAnswer(facts, run, tag)
        // Журнал записів фейка — у суддів його вигляд; власний запис судиться,
        // щойно ліг.
        for (const w of facts.writes.slice(writes.length)) {
          const by = w.author === "foreign" ? undefined : w.author.call
          const line = by?.line
          writes.push({
            key: w.key,
            version: w.version,
            own: by === undefined ? undefined : j(by),
            fields: Object.keys(w.values),
            cells:
              w.author === "foreign"
                ? (w.cells ?? [])
                : line === undefined
                  ? []
                  : Object.keys(by!.values).map((field) => ({ line, field })),
            ...(w.prior === undefined
              ? {}
              : {
                  prior: (f: string) =>
                    line === undefined
                      ? w.prior!.values[f]
                      : w.prior!.lines.find((l) => l.ref === line)?.[f],
                }),
          })
        }
        if (run.committed !== true || run.call === undefined) return
        let i = facts.writes.length - 1
        while (i >= 0 && facts.writes[i]!.author !== run) i--
        if (i >= 0) judgeWrite(writes, i, verdict)
      },
      act: (snap, what, source) => {
        observe()
        const event = {}
        const c = snap.call
        eventsOf.set(c, [...(eventsOf.get(c) ?? []), event])
        countAct(facts, snap, what, event, tag)
        const shown = mutationOf(snap.row)
        const surface =
          source === "row" && shown?.id === snap.status.id ? shown : snap.status
        const now = facts.statusOf(c)
        const held =
          what === "overwrite"
            ? now?.id === snap.status.id && now.state === "conflict"
            : surface[what] !== undefined &&
              now?.id === snap.status.id &&
              now.state === snap.status.state &&
              now[what] !== undefined
        const field = fieldOf(c)
        if ((what === "cancel" || what === "dismiss") && held) {
          bases.acted(j(c))
          byUser.add(c)
        }
        if (what === "retry" && held) bases.retrying(j(c))
        // Нова спроба `retry` шле свої `run` після цієї миті.
        if (what === "retry" && held) {
          attemptId.set(c, {})
          attemptFrom.set(c, c.runs.length)
          // `run` нової спроби йде синхронно в самій дії — до хука `retried`.
          retryOf.set(c, event)
        }
        acted.push({
          event,
          snap,
          what,
          held,
          then: field === undefined ? undefined : serverOf(snap.row, field),
          now:
            field === undefined
              ? undefined
              : serverOf(facts.rowOf(c.key), field),
          carrier:
            field !== undefined &&
            !facts.calls.some(
              (n) =>
                n.seq > c.seq &&
                n.key === c.key &&
                n.method !== "line" &&
                Object.hasOwn(n.values, field) &&
                facts.inJournal(n)
            ),
          statusAt: now,
          retried: false,
          runsAt: c.runs.length,
        })
      },
      retried: (c, mutation) => {
        settles(mutation)
        for (const a of acted)
          if (a.snap.call === c && a.what === "retry") {
            a.retried = true
            retryOf.set(c, a.event)
          }
        bases.retried()
      },
      erase: (k, how) => {
        at = `step ${facts.step()} ${how}`
        countErase(facts, k, how, tag)
        if (how === "purge" && !closed) erasure.purge(k)
      },
      // Після `close` ядро осідає `data.mutation-erased` усе неосіле: це не
      // стирання черги.
      closing: () => {
        closed = true
      },
      step: (_s, index) => {
        at = `step ${index}`
        countStatuses(facts, tag)
        observe()
        bases.retried()
        for (const a of acted) {
          const c = a.snap.call
          const status = facts.statusOf(c)
          const effect =
            a.what === "retry"
              ? a.retried
              : a.what === "overwrite"
                ? (a.made !== undefined && j(a.made).accepted()) ||
                  (status !== a.statusAt && status?.state === "settled")
                : status !== a.statusAt
          const action: JudgedAction = {
            subject: a.event,
            call: j(c),
            what: a.what,
            held: a.held,
            state: a.snap.status.state,
            then: a.then,
            now: a.now,
            carrier: a.carrier,
            effect,
            made: a.made === undefined ? undefined : j(a.made),
            sent: c.runs.length > a.runsAt,
          }
          judgeAction(action, verdict)
        }
        acted = []
        const calls = all()
        judgeCovered(calls, verdict)
        judgeActions(calls, facts.rowOf, verdict)
        judgeSurface(calls, KEYS, facts.rowOf, verdict)
        judgeNoRun(
          calls,
          (c) =>
            confirmedCells(
              c,
              facts.rowOf(c.key),
              c.line === undefined ? undefined : facts.lineOf(c.line)
            ),
          verdict
        )
      },
    }
  }

  const finish = () => {
    const counters = journalJudgements
    for (const m of records) {
      const r = m.judgement
      const unit = r.subjects[0]
      if (r.kind === "unknown") {
        const by = counters.unknown[r.judge]
        by[r.cause] = (by[r.cause] ?? 0) + 1
        if (unit !== undefined) counters.units[r.judge].unknown.add(unit)
        continue
      }
      counters.judges[r.judge]++
      if (r.kind === "demanding") {
        counters.demanding[r.judge]++
        if (unit !== undefined) counters.units[r.judge].demanding.add(unit)
        if (r.cell !== undefined) counters.cells[r.cell]++
      } else {
        counters.fired[r.label]++
        const by = counters.firedBy[r.label]
        by[r.judge] = (by[r.judge] ?? 0) + 1
      }
      for (const t of creditsOf(m, (s) => tags.get(s))) {
        const c = stepCounter(counters.steps, t)
        c.judged++
        if (r.kind === "demanding") {
          c.demanding++
          c.demandingBy[r.judge] = (c.demandingBy[r.judge] ?? 0) + 1
        } else c.excused[r.label] = (c.excused[r.label] ?? 0) + 1
      }
    }
    records.length = 0
  }

  // Ж3 судить виклик і після дії над ним: судження йде й на крок дії.
  const credit = (calls: readonly object[], judge: JudgeName) => {
    for (const c of calls)
      keep(credited(judge, [c, ...(eventsOf.get(c) ?? [])]))
  }

  return { hooks, violations, finish, credit }
}
