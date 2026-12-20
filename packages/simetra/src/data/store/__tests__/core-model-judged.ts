import { expect } from "vitest"
import { DataError } from "../../errors"
import type { JournalInspection } from "../overlay"
import type { FakeSource } from "../testing/fake-source"
import type { Key, MutationStatus, RowView, Values } from "../types"
import { TASK } from "./core-support"
import { KEYS } from "./core-model-steps"
import {
  FREE,
  HELD,
  anyHold,
  emptyUnits,
  erasureClassifier,
  keyAnswer,
  keyReadHeld,
  unknownOverBound,
  type KeyAnswer,
  type KeyHold,
  type RefusedAt,
  type UnknownCause,
} from "./journal-facts"
import {
  JOURNAL_EXCEPTIONS,
  JUDGES,
  judgeAction,
  judgeActions,
  judgeCovered,
  judgeFull,
  judgeNoRun,
  judgeReplaced,
  judgeSurface,
  judgeWire,
  judgeWrite,
  serverOf,
  type JournalException,
  type JudgeName,
  type JudgedCall,
  type JudgedState,
} from "./journal-invariants"
import { verdictOf } from "./journal-verdict"
import type {
  ArrivedRun,
  WriteAction,
  WriteCall,
  createWriteModel,
} from "./journal-model"
import { judgedRetry } from "./write-fate-judge"

/*
 * Судді журналу (`journal-invariants.ts`) у профілі запису раннера ядра
 * (Б0 #864, варіант Б): один суддя, дві історії. Цей адаптер перекладає
 * історію моделі запису (`WriteCall` з `createWriteModel`) у `JudgedCall`;
 * раннер журналу робить те саме у `journal-oracle-judged.ts`. Факти — лише
 * записи моделі, публічні статуси й рядки виглядів і фейк сервера; ні
 * полів ядра, ні діагностики журналу судді не читають. Випадкових чисел
 * адаптер не споживає й нових мікрозадач не ставить: закріплені сиди раннера
 * ядра не зсуваються.
 */

type WriteModel = ReturnType<typeof createWriteModel>

/**
 * Which judges the core runner calls, type-complete over `JUDGES`: a judge
 * whose input the core runner's history lacks is off with the named limit,
 * never silently filtered. `partly` — on, without the branch the limit names.
 */
export const CORE_JUDGES = {
  "НТП (а)": "on",
  "НТП (б)": {
    partly:
      "only a call with a base (CAS by value): the core runner keeps no journal of fake writes with their author, so НТП (б) of a call without a base (the author and the version, ЗП-5) is judged only in the journal runner",
  },
  Б2: "on",
  "І-поле": "on",
  "І-поле: виклик": "on",
  "таблиця дій": "on",
  "прив'язка": {
    partly:
      "the core runner takes every action from the status of the moment (`writeAct`), so only the fresh-snapshot branch is judged; a stale snapshot and `overwrite` as an action are the journal runner's",
  },
  "одна поверхня": "on",
  "НТП: немає run": "on",
  "НТП: дія без run": "on",
  "НВП (Ж3)": {
    off: "Ж3 itself judges the core runner (`writes.judgeJournal`); the step credit of НВП is the journal runner's",
  },
} as const satisfies Record<
  JudgeName,
  "on" | { readonly partly: string } | { readonly off: string }
>

/**
 * The write actions of the core runner as the judges see them: a closed
 * table (a new action does not compile without its row). `fields: false` —
 * the call writes no field cell: `covers` of a call without values is vacuous
 * («та сама дія», спека #810 §5.4), so it stays out of the field judges (НТП, І-поле,
 * the `before` of a field call) and is judged only by the action table,
 * «одна поверхня» and «немає run».
 */
const JUDGED_ACTION = {
  update: { method: "update", fields: true },
  markDeletion: { method: "markDeletion", fields: false },
  create: { method: "update", fields: false },
} as const satisfies Record<
  WriteAction,
  { readonly method: JudgedCall["method"]; readonly fields: boolean }
>

const emptyCounters = () => ({
  /** Every judgement of each judge. */
  judged: Object.fromEntries(JUDGES.map((j) => [j, 0])) as Record<
    JudgeName,
    number
  >,
  /** The demanding ones (passed without an exception). */
  demanding: Object.fromEntries(JUDGES.map((j) => [j, 0])) as Record<
    JudgeName,
    number
  >,
  /** Each exception that excused a judgement. */
  fired: Object.fromEntries(JOURNAL_EXCEPTIONS.map((e) => [e, 0])) as Record<
    JournalException,
    number
  >,
  /** The judgements not made, by judge and cause of §5.11 of spec #810: a fact was unknown. */
  unknown: Object.fromEntries(JUDGES.map((j) => [j, {}])) as Record<
    JudgeName,
    Partial<Record<UnknownCause, number>>
  >,
  /** The refusals each judge judged demanding and unknown (the bound's unit). */
  units: emptyUnits(JUDGES),
  /** The classifier's known facts the self-test compared with the core's journal. */
  classified: { erased: 0, kept: 0 },
})

/** The judgement counters of the core runner (Р-864-4); reset before a property. */
export let coreJournalJudgements = emptyCounters()
export function resetCoreJournalJudgements() {
  coreJournalJudgements = emptyCounters()
}

/**
 * Each judge on (or partly on) gave a demanding judgement in the pinned write
 * run, no judge has more unknown judgements than demanding ones (spec #810 §5.11), and
 * the self-test compared both known values of the classifier.
 */
export function assertCoreJournalJudged() {
  for (const [judge, mode] of Object.entries(CORE_JUDGES) as [
    JudgeName,
    (typeof CORE_JUDGES)[JudgeName],
  ][])
    if (typeof mode === "string" || "partly" in mode)
      expect(
        coreJournalJudgements.demanding[judge],
        `the journal judge ${judge} gave no demanding judgement in the core runner (pinned)`
      ).toBeGreaterThan(0)
  expect(unknownOverBound(coreJournalJudgements.units, CORE_UNBOUNDED)).toEqual(
    []
  )
  expect(coreJournalJudgements.classified.erased).toBeGreaterThan(0)
  expect(coreJournalJudgements.classified.kept).toBeGreaterThan(0)
}

/**
 * The judges the bound «unknown ≤ demanding» (spec #810 §5.11) does not hold for in the
 * core runner, each with its named limit (a line for the PR body).
 */
export const CORE_UNBOUNDED: readonly JudgeName[] = [
  // Таблиця дій тут судить лише відомий факт стирання: purge пари й прохід
  // прав (Н-5), відповіді на ключі без вигляду (Н-3) і списки (Н-2) лишають
  // відмов «лише невідомо» більше, ніж суджених. Головний гейт таблиці —
  // раннер журналу: кожна клітинка §5.12 спеки #810 там має вимогливе судження.
  "таблиця дій",
]

/** What the adapter reads from the core runner. */
export interface CoreJudgesDeps {
  readonly fake: FakeSource
  readonly closed: () => boolean
  /** The rows of the subscribed task views, one lookup per view. */
  readonly views: () => readonly (readonly RowView[])[]
  /**
   * The core's journal diagnostics: only the self-test of the classifier
   * judges against it (as Ж3), never an input of a judge.
   */
  readonly journal: () => readonly JournalInspection[]
  /** A violation seen outside the check of a step. */
  readonly violation: (message: string) => void
  /** The core's clock (ms): the deadline of the confirming re-read. */
  readonly now: () => number
}

/** The hooks of the judges in the core runner. */
export interface CoreJudges {
  /** Wraps the write model: a call, its start, a `run`, an action, an erasure. */
  readonly watch: (model: WriteModel) => WriteModel
  /** The server answered a `run` bound to a call (before the core hears it). */
  readonly heard: (call: WriteCall | undefined, answer: string) => void
  /** The fake wrote an own `run` of the call (`ok`, or `unavailable` after the commit). */
  readonly wrote: (run: ArrivedRun | undefined) => void
  /** The model purged the keys (`purgeKey`): their queues are erased. */
  readonly purge: (keys: readonly Key[]) => void
  /** The model purged a pair, or a rights snapshot denies it (Н-5). */
  readonly purgeScope: (scope: string) => void
  /** The end of a step: the judges over the journal; a violation fails the step. */
  readonly step: (fail: (message: string) => void) => void
}

const IN_FLIGHT: ReadonlySet<string> = new Set(["queued", "pending"])
const REFUSAL: ReadonlySet<string> = new Set(["failed", "conflict", "unknown"])

export function coreJournalJudges(deps: CoreJudgesDeps): CoreJudges {
  let model: WriteModel | undefined
  const m = () => model!
  let stepIndex = 0
  const pending: string[] = []
  let report: (message: string) => void = deps.violation

  const verdict = verdictOf({
    count: (judgement) => {
      const counters = coreJournalJudgements
      const { judge } = judgement
      const unit = judgement.subjects[0]
      if (judgement.kind === "unknown") {
        const by = counters.unknown[judge]
        by[judgement.cause] = (by[judgement.cause] ?? 0) + 1
        if (unit !== undefined) counters.units[judge].unknown.add(unit)
        return
      }
      counters.judged[judge]++
      counters.demanding[judge]++
      if (unit !== undefined) counters.units[judge].demanding.add(unit)
    },
    fired: ({ judge, label }) => {
      coreJournalJudgements.judged[judge]++
      coreJournalJudgements.fired[label]++
    },
    violation: (message) => report(message),
  })

  const current = (c: WriteCall) => c.attempts[c.attempts.length - 1]!
  const statusOf = (c: WriteCall) => m().statusOf(current(c))
  /** In the journal by the public status: live, or a refusal with the actions of the journal. */
  const inJournal = (c: WriteCall) => {
    const s = statusOf(c)
    if (s === undefined) return false
    if (IN_FLIGHT.has(s.state)) return true
    if (s.state === "conflict" || s.state === "unknown") return true
    return s.state === "failed" && s.cancel !== undefined
  }

  const calls: WriteCall[] = []
  const judged = new Map<WriteCall, JudgedCall>()
  const j = (c: WriteCall) => judged.get(c)!
  const fields = (c: WriteCall) => JUDGED_ACTION[c.action].fields
  const erasure = erasureClassifier<WriteCall>({
    calls: () => calls,
    keyOf: (c) => c.key,
    inJournal: (c) => inJournal(c),
    step: () => stepIndex,
  })
  const recounted = new Map<WriteCall, Set<JudgedCall>>()
  const firstState = new Map<
    WriteCall,
    { state: JudgedState | undefined; full: boolean; journal: boolean }
  >()
  /** When the server last refused a `run` of each call: the read log length and the clock. */
  const refusedAt = new Map<WriteCall, RefusedAt>()
  /** The `run`s that reached the port, in arrival order, and whether the wire was judged. */
  const arrivals: { run: ArrivedRun; judged: boolean }[] = []
  /** Actions of the step, judged at its end. */
  let acted: {
    readonly event: object
    readonly call: WriteCall
    readonly what: "retry" | "cancel" | "dismiss"
    readonly statusAt: MutationStatus | undefined
    readonly attemptsAt: number
    readonly arrivedAt: number
    readonly server: { value: unknown } | undefined
    readonly carrier: boolean
  }[] = []

  /** The key at a call: another call of it in flight, or the re-read of its refusal (`keyReadHeld`). */
  const busyKey = (key: Key, except: WriteCall | undefined): KeyHold =>
    anyHold(
      calls
        .filter((p) => p !== except && p.key === key)
        .map((p) =>
          IN_FLIGHT.has(statusOf(p)?.state ?? "")
            ? HELD
            : refusedAt.has(p)
              ? keyReadHeld(deps.fake, key, refusedAt.get(p)!, deps.now())
              : FREE
        )
    )

  const adapt = (c: WriteCall): JudgedCall => {
    const before = new Map<
      JudgedCall,
      { state: JudgedState; inJournal: boolean }
    >()
    // Поля виклику судяться лише над попередниками з полями: позначка й
    // `create` клітинки не дають і відмови поля не покривають.
    if (fields(c))
      for (const p of calls) {
        if (p === c || p.key !== c.key || !fields(p)) continue
        const state = statusOf(p)?.state
        if (state !== undefined)
          before.set(j(p), { state, inJournal: inJournal(p) })
      }
    const own = new Set<JudgedCall>()
    recounted.set(c, own)
    return {
      subject: c,
      seq: c.seq,
      // Ключ власного `create` ядро дає з першим `run`.
      get key() {
        return c.key
      },
      method: JUDGED_ACTION[c.action].method,
      line: undefined,
      values: c.values,
      base: c.baseValues,
      seen: c.expectedVersion,
      step: stepIndex,
      before,
      busyAt: busyKey(c.key, c),
      recounted: own,
      accepted: () => {
        const first = firstState.get(c)
        const s = first?.state
        return (
          s !== undefined &&
          (IN_FLIGHT.has(s) ||
            s === "conflict" ||
            s === "unknown" ||
            first!.journal)
        )
      },
      full: () => firstState.get(c)?.full === true,
      status: () => statusOf(c),
      inJournal: () => inJournal(c),
      erased: () => erasure.of(c),
      refused: () => {
        const result = current(c).result
        return result !== undefined && !result.ok
      },
      attemptRuns: () => current(c).runs.map((r) => r.answer),
      retryable: () => {
        const { result } = current(c)
        return (
          result?.ok === false && judgedRetry(current(c), result.error.code)
        )
      },
    }
  }

  /** `cancel` recounts the cells of the successors that wait (the model's `recounted`). */
  const syncRecounted = () => {
    for (const c of calls)
      for (const p of c.recounted)
        if (judged.has(p)) recounted.get(c)?.add(j(p))
  }

  /**
   * Події миті для класифікатора стирання (`erasureClassifier`):
   * публічні статуси викликів, рядки виглядів ключів і відповіді фейка за
   * ключами. Рішення «стерто» — лише класифікатора; миті — до кожного
   * виклику й дії та наприкінці кроку, бо стирання стосується лише
   * викликів, зроблених до нього.
   */
  const answered = new Set<object>()
  const observe = () => {
    if (deps.closed()) return
    const answers: KeyAnswer[] = []
    for (const r of deps.fake.log) {
      if (r.response === undefined || answered.has(r)) continue
      answered.add(r)
      const a = keyAnswer(deps.fake, r)
      if (a !== undefined) answers.push(a)
    }
    // Усі ключі з першої миті: перехід у `removed` — від показаного раніше.
    const keys = new Set([
      ...KEYS,
      ...m().ownKeys(),
      ...calls.map((c) => c.key),
    ])
    erasure.observe({
      statuses: new Map(calls.map((c) => [c, statusOf(c)])),
      rows: new Map([...keys].map((k) => [k, rowOf(k)])),
      answers,
      // Скоуп у сховищі з публічних фактів: `org` рядка на фейку й у
      // вигляді; ключа без рядка у вигляді сховище могло не тримати —
      // скоуп старту невідомий.
      scopes: new Map(
        [...keys].map((k) => {
          const row = rowOf(k)
          return [
            k,
            [
              deps.fake.row(TASK, k)?.values.org as string | undefined,
              row === undefined ||
              row.state === "removed" ||
              row.state === "hidden"
                ? undefined
                : (row.values.org as string | undefined),
            ],
          ]
        })
      ),
    })
  }

  /** The first status of a call, the replacement and the journal limit at it. */
  const started = (made: WriteCall) => {
    const status = statusOf(made)
    const full =
      status?.error instanceof DataError &&
      status.error.code === "data.journal-full"
    firstState.set(made, {
      state: status?.state,
      full,
      // `failed` з «Скасувати» — відмова, що лягла в журнал.
      journal: status?.state === "failed" && status.cancel !== undefined,
    })
    if (deps.closed() || !fields(made)) return
    const call = j(made)
    // Заміна в мить виклику: відмова, що була в журналі, осіла без дії
    // користувача.
    const replaced = [...call.before]
      .filter(
        ([p, at]) =>
          REFUSAL.has(at.state) &&
          at.inJournal &&
          p.status()?.state === "settled"
      )
      .map(([p]) => p)
    judgeReplaced(call, replaced, verdict)
    judgeFull(call, verdict)
  }

  const watch = (wm: WriteModel): WriteModel => {
    model = wm
    const startedOnce = new Set<WriteCall>()
    return {
      ...wm,
      call: (attempt, given) => {
        observe()
        const made = wm.call(attempt, given)
        // Попередники фіксуються до того, як ядро побачить виклик.
        judged.set(made, adapt(made))
        calls.push(made)
        return made
      },
      started: (made) => {
        wm.started(made)
        if (startedOnce.has(made)) return
        startedOnce.add(made)
        started(made)
      },
      arrive: (request) => {
        const run = wm.arrive(request)
        arrivals.push({ run, judged: false })
        return run
      },
      retrying: (made) => {
        act(made, "retry")
        return wm.retrying(made)
      },
      cancel: (made) => {
        act(made, "cancel")
        wm.cancel(made)
        syncRecounted()
      },
      dismiss: (made) => {
        act(made, "dismiss")
        wm.dismiss(made)
      },
    }
  }

  const rowOf = (key: Key) => {
    for (const rows of deps.views()) {
      const row = rows.find((r) => r.key === key)
      if (row !== undefined) return row
    }
    return undefined
  }

  /** An action the model takes from the status of the moment (`writeAct`). */
  const act = (c: WriteCall, what: "retry" | "cancel" | "dismiss") => {
    observe()
    const field = fields(c) ? Object.keys(c.values)[0] : undefined
    acted.push({
      event: {},
      call: c,
      what,
      statusAt: statusOf(c),
      attemptsAt: c.attempts.length,
      arrivedAt: arrivals.length,
      server: field === undefined ? undefined : serverOf(rowOf(c.key), field),
      carrier:
        field !== undefined &&
        !calls.some(
          (n) =>
            n.seq > c.seq &&
            n.key === c.key &&
            fields(n) &&
            Object.hasOwn(n.values, field) &&
            inJournal(n)
        ),
    })
  }

  const heard = (call: WriteCall | undefined, answer: string) => {
    // Мить відмови сервера, до перечитування підтвердження, яке вона ставить.
    if (call !== undefined && answer !== "ok")
      refusedAt.set(call, { from: deps.fake.log.length, at: deps.now() })
  }

  const wrote = (run: ArrivedRun | undefined) => {
    const call = run?.bound?.call
    // НТП (б) без бази (автор і версія) — лише в раннері журналу (`CORE_JUDGES`).
    if (call === undefined || !fields(call) || call.baseValues === undefined)
      return
    if (deps.closed()) return
    const op = run!.operation as { values?: Values; expectedValues?: Values }
    // Версія рядка — мить годинника фейка: рядок на мить перед записом —
    // значення клітинки, поверх якого він ліг.
    const version = deps.fake.row(TASK, call.key)?.version ?? 0
    const prior = deps.fake.row(TASK, call.key, version - 1)
    judgeWrite(
      [
        {
          key: call.key,
          version,
          own: j(call),
          fields: Object.keys(op.values ?? {}),
          cells: [],
          prior: (f) => prior?.values[f],
          ...(op.expectedValues === undefined
            ? {}
            : { expected: op.expectedValues }),
        },
      ],
      0,
      verdict
    )
  }

  /**
   * Самотест класифікатора (спека #810 §5.11): відоме «стерто» чи «не стерто» виклику,
   * що є в журналі ядра, дорівнює `erased` діагностики. «Невідомо» не
   * обмежене. Це суд класифікатора, як Ж3, а не вхід очікуваного.
   */
  const selfTest = () => {
    const byId = new Map(deps.journal().map((m) => [m.id, m]))
    for (const c of calls) {
      const m = byId.get(current(c).id)
      const fact = erasure.of(c)
      if (m === undefined || fact.kind === "unknown") continue
      const erased = fact.kind === "erased"
      coreJournalJudgements.classified[erased ? "erased" : "kept"]++
      if (m.erased !== erased)
        report(
          `the erasure classifier: call ${c.seq} ${erased ? "erased" : "kept"}, the core's journal ${m.erased ? "erased" : "kept"}`
        )
    }
  }

  const purge = (keys: readonly Key[]) => {
    if (deps.closed()) return
    for (const k of keys) erasure.purge(k)
  }

  const purgeScope = (scope: string) => {
    if (deps.closed()) return
    observe()
    erasure.purgeScope(scope)
  }

  const step = (fail: (message: string) => void) => {
    report = (message) => pending.push(message)
    observe()
    selfTest()
    syncRecounted()
    // Дріт: кожен прив'язаний `run` судиться раз.
    for (const a of arrivals) {
      const call = a.run.bound?.call
      if (a.judged || call === undefined) continue
      a.judged = true
      if (!fields(call)) continue
      const op = a.run.operation as
        { values?: Values; expectedValues?: Values } | undefined
      judgeWire(
        j(call),
        { values: op?.values ?? {}, expected: op?.expectedValues },
        verdict
      )
    }
    for (const a of acted) {
      const status = statusOf(a.call)
      const effect =
        a.what === "retry"
          ? a.call.attempts.length > a.attemptsAt
          : status !== a.statusAt
      judgeAction(
        {
          subject: a.event,
          call: j(a.call),
          what: a.what,
          // Дія — зі статусу цієї миті, який її пропонує.
          held: true,
          state: a.statusAt?.state ?? "settled",
          then: a.server,
          now: a.server,
          carrier: a.carrier,
          effect,
          made: undefined,
          sent: arrivals
            .slice(a.arrivedAt)
            .some((r) => r.run.bound?.call === a.call),
        },
        verdict
      )
    }
    acted = []
    const all = calls.map(j)
    judgeCovered(calls.filter(fields).map(j), verdict)
    // Кожен вигляд — свій показ рядка; виклики ключа, якого не показує жоден
    // вигляд, таблиця судить без рядка (порожній «вигляд» наприкінці).
    const views = deps.views()
    const shown = (key: Key) =>
      views.some((rows) => rows.some((r) => r.key === key))
    for (const rows of [...views, undefined]) {
      const rowOfView = (key: Key) => rows?.find((r) => r.key === key)
      judgeActions(
        all.filter((c) =>
          rows === undefined ? !shown(c.key) : rowOfView(c.key) !== undefined
        ),
        rowOfView,
        verdict
      )
      if (rows !== undefined)
        judgeSurface(all, [...KEYS, ...m().ownKeys()], rowOfView, verdict)
    }
    judgeNoRun(all, verdict)
    stepIndex++
    report = deps.violation
    const first = pending.splice(0)[0]
    if (first !== undefined) fail(first)
  }

  return { watch, heard, wrote, purge, purgeScope, step }
}
