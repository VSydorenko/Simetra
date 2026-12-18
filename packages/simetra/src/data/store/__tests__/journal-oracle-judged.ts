import { DataError } from "../../errors"
import type { Key, Values } from "../types"
import { keysOf } from "./core-support"
import {
  JOURNAL_EXCEPTIONS,
  JUDGES,
  excused,
  judgeAction,
  judgeActions,
  judgeCovered,
  judgeFull,
  judgeReplaced,
  judgeNoRun,
  judgeSurface,
  judgeWire,
  judgeWrite,
  serverOf,
  type JournalException,
  type JudgeName,
  type JudgedAction,
  type JudgedCall,
  type JudgedState,
  type JudgedWrite,
  type Verdict,
} from "./journal-invariants"
import {
  KEYS,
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
  heldReread,
  type StepTag,
  type Stimulus,
  type SubStimulus,
} from "./journal-oracle-tags"

/*
 * Судді журналу в раннері журналу (Б0 #864): адаптер історії раннера
 * (`CallRecord`) до `JudgedCall`, виклик суддів `journal-invariants.ts` у
 * мить кожного факту й лічильники суджень за кроками (Р-864-4). Лічильник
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
  "ЗП-1": ["НТП (а)", "НТП (б)"],
  "ЗП-2": ["Б2"],
  "ЗП-3": ["І-поле", "І-поле: виклик"],
  "ЗП-4": ["таблиця дій", "прив'язка"],
  "ЗП-5": ["НТП (б)"],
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
  В18: ["НТП (б)"],
  // Гілка скасованого попередника: клітинка — база, НТП (а) вимоглива.
  "В18.cancel": ["НТП (а)"],
  В19: ["НТП (б)"],
  В20: ["прив'язка", "НТП: дія без run"],
  В21: ["НТП (б)"],
  В22: ["НТП (а)"],
  В23: ["І-поле"],
  А1: ["НТП (а)"],
  А2: ["І-поле"],
  А3: ["таблиця дій"],
}

const ALL_TAGS: readonly StepTag[] = [...STIMULI, ...SUB_STIMULI]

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
})

/** The judgement counters of the journal model (Р-864-4); reset before a property. */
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
} as const satisfies Record<CallMethod, JudgedCall["method"]>

const IN_FLIGHT: ReadonlySet<string> = new Set(["queued", "pending"])

/**
 * The steps whose verdict names НВП (the plan's table «Кроки й вердикт»):
 * НВП is Ж3, which judges only the header property, so each of them gets a
 * judgement of Ж3 there. В21 (line deltas only) has no НВП by §5.8.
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
  "В19",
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
  const records: {
    subjects: readonly object[]
    judge: JudgeName
    label: JournalException | undefined
  }[] = []
  const tags = new WeakMap<object, Set<StepTag>>()
  /** The action events of each call (the subjects of В8–В12, В20, В23). */
  const eventsOf = new WeakMap<object, object[]>()
  const tag = (subject: object, step: StepTag) => {
    const set = tags.get(subject) ?? new Set<StepTag>()
    set.add(step)
    tags.set(subject, set)
  }
  let at = "setup"

  const verdict: Verdict = (judge, subjects, pass, why, path) => {
    if (pass) {
      records.push({ subjects, judge, label: undefined })
      return
    }
    const label = path?.()
    if (excused(label)) {
      records.push({ subjects, judge, label })
      return
    }
    violations.push(`${at}: ${judge}: ${why()}`)
  }

  const hooks = (facts: JournalFacts): JournalHooks => {
    const judged = new Map<CallRecord, JudgedCall>()
    const erasedAt = new Map<CallRecord, number>()
    const recounted = new Map<CallRecord, Set<JudgedCall>>()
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
    const fieldOf = (c: CallRecord) =>
      c.method === "line" ? undefined : Object.keys(c.values)[0]
    const adapt = (c: CallRecord): JudgedCall => {
      const before = new Map<
        JudgedCall,
        { state: JudgedState; inJournal: boolean }
      >()
      for (const [p, state] of c.before)
        before.set(j(p), { state, inJournal: facts.inJournal(p) })
      const own = new Set<JudgedCall>()
      recounted.set(c, own)
      return {
        subject: c,
        seq: c.seq,
        key: c.key,
        method: JUDGED_METHOD[c.method],
        line: c.line,
        values: c.values,
        base: c.baseValues,
        seen: c.expectedVersion,
        step: c.step,
        before,
        busyAt:
          [...c.before.values()].some((s) => IN_FLIGHT.has(s)) ||
          facts.calls.some((p) => p.key === c.key && heldReread(facts, p)),
        recounted: own,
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
        erasedAt: () => erasedAt.get(c),
        refused: () => {
          const m = c.attempts[c.attempts.length - 1]
          const result = m === undefined ? undefined : c.results.get(m)
          return result !== undefined && !result.ok
        },
        attemptRuns: () =>
          c.runs.slice(attemptFrom.get(c) ?? 0).map((r) => r.outcome),
      }
    }
    /** Calls whose first status was a refusal held in the journal (`failed` with `cancel`). */
    const acceptedFailed = new Set<CallRecord>()

    const all = () => facts.calls.map(j)
    /** The action event of the call's last `retry` that took effect. */
    const retryOf = new Map<CallRecord, object>()
    /** The index in `runs` of a call where its current attempt (`retry`) began. */
    const attemptFrom = new Map<CallRecord, number>()
    /** Marks erased the calls of the key in the journal now (`purge`, an answer «no row»). */
    const markErased = (k: Key) => {
      for (const c of facts.calls)
        if (c.key === k && facts.inJournal(c) && !erasedAt.has(c))
          erasedAt.set(c, facts.step())
    }
    /**
     * Стирання відоме лише з відповіді «рядка немає» на читання ключа (картка
     * чи список рівно з цим ключем), який вигляд показує `removed`, чи на
     * його `run` (§6.5): кожна така відповідь стирає чергу ключа знову. Вона
     * стирає лише виклики, зроблені до неї, — тож сканування йде до кожного
     * виклику й наприкінці кроку.
     */
    const answered = new Set<object>()
    const scanNoRow = () => {
      for (const r of facts.fake.log) {
        if (r.response === undefined || answered.has(r)) continue
        answered.add(r)
        if (!("rows" in r.response) || r.response.rows.length > 0) continue
        const q = r.query as { id?: unknown } | undefined
        const keys = keysOf(r.query)
        const k = q?.id ?? (keys.length === 1 ? keys[0] : undefined)
        // Відповідь стирає чергу лише рядка, який сховище тримало: вигляд
        // ключа тепер показує його `removed`.
        const key = KEYS.find((x) => x === k)
        if (key !== undefined && facts.rowOf(key)?.state === "removed")
          markErased(key)
      }
    }

    return {
      call: (made) => {
        at = `step ${facts.step()} call ${made.seq}`
        scanNoRow()
        judged.set(made, adapt(made))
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
        judgeReplaced(j(made), replaced, verdict)
        judgeFull(j(made), verdict)
        // Дія `overwrite` раннера — цей виклик.
        if (made.from !== undefined)
          for (const a of acted)
            if (a.snap === made.from && a.what === "overwrite") {
              a.made = made
              // Виклик `overwrite` — суб'єкт кроку його дії (НТП (а) його `run`).
              for (const t of tags.get(a.event) ?? []) tag(made, t)
            }
      },
      arrive: (run) => {
        at = `step ${facts.step()} run ${run.seq}`
        countRunArrived(facts, run, tag)
        if (run.call === undefined) return
        const op = run.operation as
          { values?: Values; expectedValues?: Values } | undefined
        // `run` спроби `retry` судиться й на кроці її дії (В8).
        const retry = retryOf.get(run.call)
        judgeWire(
          j(run.call),
          { values: op?.values ?? {}, expected: op?.expectedValues },
          retry === undefined
            ? verdict
            : (judge, subjects, ...rest) =>
                verdict(judge, [...subjects, retry], ...rest)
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
            ...(w.author === "foreign"
              ? {}
              : {
                  expected: (
                    w.author.operation as
                      { expectedValues?: Values } | undefined
                  )?.expectedValues,
                }),
          })
        }
        if (run.committed !== true || run.call === undefined) return
        let i = facts.writes.length - 1
        while (i >= 0 && facts.writes[i]!.author !== run) i--
        if (i >= 0) judgeWrite(writes, i, verdict)
      },
      act: (snap, what, source) => {
        const event = {}
        const c = snap.call
        eventsOf.set(c, [...(eventsOf.get(c) ?? []), event])
        countAct(facts, snap, what, event, tag)
        const surface =
          source === "row" && snap.row?.mutation?.id === snap.status.id
            ? snap.row.mutation
            : snap.status
        const now = facts.statusOf(c)
        const held =
          what === "overwrite"
            ? now?.id === snap.status.id && now.state === "conflict"
            : surface[what] !== undefined &&
              now?.id === snap.status.id &&
              now[what] !== undefined
        const field = fieldOf(c)
        // Скасування попередника, поки наступник чекає черги, знімає його
        // клітинку (як `rebaseQueued`).
        if (what === "cancel" && held)
          for (const n of facts.calls)
            if (
              n.key === c.key &&
              n.before.has(c) &&
              facts.statusOf(n)?.state === "queued"
            )
              recounted.get(n)!.add(j(c))
        // Нова спроба `retry` шле свої `run` після цієї миті.
        if (what === "retry" && held) {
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
      retried: (c) => {
        for (const a of acted)
          if (a.snap.call === c && a.what === "retry") {
            a.retried = true
            retryOf.set(c, a.event)
          }
      },
      erase: (k, how) => {
        at = `step ${facts.step()} ${how}`
        countErase(facts, k, how, tag)
        if (how === "purge") markErased(k)
      },
      step: (_s, index) => {
        at = `step ${index}`
        countStatuses(facts, tag)
        scanNoRow()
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
        judgeNoRun(calls, verdict)
      },
    }
  }

  const finish = () => {
    const counters = journalJudgements
    for (const r of records) {
      counters.judges[r.judge]++
      if (r.label !== undefined) {
        counters.fired[r.label]++
        const by = counters.firedBy[r.label]
        by[r.judge] = (by[r.judge] ?? 0) + 1
      }
      const steps = new Set<StepTag>()
      for (const s of r.subjects)
        for (const t of tags.get(s) ?? []) steps.add(t)
      for (const t of steps) {
        const c = counters.steps[t]
        c.judged++
        if (r.label === undefined) {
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
      records.push({
        subjects: [c, ...(eventsOf.get(c) ?? [])],
        judge,
        label: undefined,
      })
  }

  return { hooks, violations, finish, credit }
}
