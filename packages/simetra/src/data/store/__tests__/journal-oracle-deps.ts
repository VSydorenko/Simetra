import { coreInternals, inspectCore } from "../core"
import { DEFAULT_CORE_LIMITS, type Mutation } from "../types"
import { TASK, mutationOf } from "./core-support"
import { isNoop } from "./journal-base"
import { keyReadsOf, queueErasures } from "./journal-facts"
import {
  createWriteModel,
  type ArrivedRun,
  type ModelAttempt,
  type RereadDeps,
  type WriteCall,
} from "./journal-model"
import { JOURNAL_MAX } from "./journal-oracle-keys"
import {
  factOf,
  type ActionSnapshot,
  type CallRecord,
  type HeldRun,
  type JournalFacts,
  type JournalHooks,
} from "./journal-oracle-runner"
import type { Act } from "./journal-oracle-steps"
import { heardRun } from "./write-fate-judge"

/*
 * Ж1–Ж4 (`createWriteModel`) у раннері журналу
 * (спека #810 §5.8): адаптер його `deps` і моментів моделі запису до хуків раннера,
 * так само, як `core-model.ts` (`invoke`, `actOn`, `answerRun`, перевірка
 * кроку). `deps`, що читають сховище чи діагностику ядра (`stored`,
 * `removed`, `mutations`, `keyReads`), — вхід Ж1–Ж4, як у `core-model.ts`.
 * Лише шапка: дельту рядка `WriteAction` не знає (ця властивість її не
 * генерує, а виклик дельти тут — порушення).
 */

/** What `rereadOf` reads from a journal run: Ж4 and the step В7 share it. */
export const rereadDeps = (facts: JournalFacts): RereadDeps => {
  const ref = facts.fake.index.byRef.get(TASK)!
  return {
    // Годинник моделі — фальшиві таймери vitest (`tick` рухає й `Date`).
    now: () => Date.now(),
    keyReads: (k, from) => keyReadsOf(facts.fake, ref, k, from),
    limiterFree: () => facts.fake.inFlight < DEFAULT_CORE_LIMITS.readParallel,
    // Об'єкт позначено stale-client відмовою сервера (ядро шле її лише так).
    staleClient: () =>
      facts.runs.some((r) => r.outcome === "command.stale-client"),
  }
}

/** Ж1–Ж4 over one journal run: its hooks, and the violations they saw. */
export interface JournalWriteModel {
  readonly hooks: (facts: JournalFacts) => JournalHooks
  /** Every violation Ж1–Ж4 saw, with the step it was seen at. */
  readonly violations: string[]
  /** Ж3 after the final drain: no call queued or in flight (`judgeEnd`). */
  readonly end: () => void
  /** Ж3 after `close`: every attempt settled, none `ok` (`judgeJournal`). */
  readonly closed: () => void
}

/** The binding assertions made (`run` → call, both bound): the pinned run makes them. */
export const bindChecks = { count: 0 }

export function journalWriteModel(
  /** Each check of Ж3 over the calls it judged (the step counters of НВП). */
  judged?: (calls: readonly CallRecord[]) => void
): JournalWriteModel {
  const violations: string[] = []
  let model: ReturnType<typeof createWriteModel> | undefined
  let label = "setup"
  const flag = (message: string) => violations.push(`${label}: ${message}`)

  const hooks = (facts: JournalFacts): JournalHooks => {
    const internals = coreInternals(facts.core)
    const inspect = inspectCore(facts.core)
    const taskObject = () => internals.objects.get(TASK)!
    const taskRows = () => taskObject().rows
    let closed = false
    const writes = createWriteModel({
      stored: (k) => taskRows().get(k),
      epoch: () => inspect.versionEpochs().current,
      logLength: () => facts.fake.log.length,
      closed: () => closed,
      serverRow: (k, at) => facts.fake.row(TASK, k, at),
      violation: (message) => violations.push(`async: ${message}`),
      write: true,
      index: facts.fake.index,
      journalMax: JOURNAL_MAX,
      rowsOf: (k) => {
        const row = facts.rowOf(k)
        return row === undefined ? [] : [row]
      },
      mutations: () => inspect.mutations(),
      journalSize: () => inspect.serviceSizes().journal,
      ...rereadDeps(facts),
      dateErasures: () => erasures.check(),
      removed: (k) => taskRows().get(k)?.removed !== undefined,
    })
    model = writes

    const made = new Map<CallRecord, WriteCall>()
    const attemptOf = new Map<CallRecord, ModelAttempt>()
    const arrivedOf = new Map<HeldRun, ArrivedRun>()
    /** The attempt a `retry` of the call is about to start. */
    const retrying = new Map<CallRecord, ModelAttempt>()

    const track = (c: CallRecord, attempt: ModelAttempt, m: Mutation) => {
      writes.track(attempt, m)
      writes.started(made.get(c)!)
    }

    /**
     * The action the snapshot's closure takes still applies (the core's
     * `offered`): the call's current attempt is the snapshot's, in the state
     * the snapshot showed, and its status offers the action. Otherwise the closure does nothing, and the model
     * records nothing.
     */
    const applies = (
      snap: ActionSnapshot,
      what: Exclude<Act, "overwrite">,
      source: "status" | "row"
    ) => {
      const shown = mutationOf(snap.row)
      const surface =
        source === "row" && shown?.id === snap.status.id ? shown : snap.status
      if (surface[what] === undefined) return false
      const now = facts.statusOf(snap.call)
      return (
        now?.id === snap.status.id &&
        now.state === snap.status.state &&
        now[what] !== undefined
      )
    }

    const erasures = queueErasures({
      fake: facts.fake,
      slots: taskRows,
      queues: writes,
    })

    return {
      call: (c) => {
        if (c.method === "line") {
          flag(`call ${c.seq}: a line delta in the header-only property`)
          return
        }
        const attempt = writes.begin(c.key)
        attemptOf.set(c, attempt)
        made.set(
          c,
          writes.call(attempt, {
            key: c.key,
            // Позначку Ж2 судить за її `mark` (як `core-model.ts`).
            ...(c.method === "markDeletion"
              ? { action: "markDeletion", mark: c.mark }
              : { action: "update" }),
            values: c.given ?? c.values,
            baseValues: c.baseValues,
            expectedVersion: c.expectedVersion!,
          })
        )
      },
      called: (c) => {
        const attempt = attemptOf.get(c)
        if (attempt === undefined) return
        if (c.mutation === undefined) {
          writes.unsend()
          return
        }
        track(c, attempt, c.mutation)
        // Запис ключа, чий слот уже `removed`, ядро стирає одразу: модель
        // мітить його, як виклики ключа на перевірці (`mayErase`), поки він
        // ще неосілий.
        if (taskRows().get(c.key)?.removed !== undefined) writes.mayErase(c.key)
      },
      act: (snap, what, source) => {
        const c = made.get(snap.call)
        if (c === undefined || what === "overwrite") return
        if (!applies(snap, what, source)) return
        // Стирання до дії в тому самому кроці (`drain`): кого покрила мутація,
        // судять із нею, як у `core-model.ts`.
        if (what !== "retry") erasures.check()
        if (what === "retry") {
          retrying.set(snap.call, writes.begin(c.key))
          writes.retrying(c)
        } else if (what === "cancel") writes.cancel(c)
        else writes.dismiss(c)
      },
      retried: (c, m) => {
        const attempt = retrying.get(c)
        retrying.delete(c)
        if (attempt === undefined) return
        writes.retried(made.get(c)!, attempt)
        track(c, attempt, m)
      },
      arrive: (run) => arrivedOf.set(run, writes.arrive(run.request)),
      answered: (run) => {
        // Відповідь у тому самому кроці, що й `run` (злив): спершу прив'язка.
        writes.bind()
        const arrived = arrivedOf.get(run)
        if (arrived === undefined) return
        arrived.answered = true
        const bound = arrived.bound
        // Дві прив'язки `run` → виклик (`bind` моделі запису й `HeldRun.call`
        // раннера) мусять збігатися: судді й Ж1–Ж4 судять той самий виклик.
        const mine = run.call === undefined ? undefined : made.get(run.call)
        if (bound !== undefined && mine !== undefined) {
          bindChecks.count++
          if (bound.call !== mine)
            flag(
              `run ${run.seq}: the write model bound call ${bound.call.seq}, the runner call ${run.call!.seq}`
            )
        }
        if (bound === undefined || run.outcome === undefined) return
        heardRun(bound.attempt, factOf(run))
        bound.answer = run.outcome
        bound.reason = run.reason
        bound.attempt.answer = run.outcome
        if (run.outcome === "ok" && !bound.attempt.cancelled && !closed) {
          bound.attempt.runVersion = run.version
          bound.attempt.runEpoch = facts.fake.epoch
        }
      },
      erase: (k, how) => {
        if (how !== "purge") return
        // Надгробок ключа (як `core-model.ts`): відповідь польоту значень не
        // пише, а журнал стирає поля.
        for (const c of made.values())
          for (const a of c.attempts)
            if (a.result === undefined && a.key === k) a.purged = true
        erasures.purge([k])
      },
      step: (_step, index) => {
        label = `step ${index}`
        writes.bind()
        erasures.check()
        writes.judgeJournal(flag)
        // Ж3 судив кожен виклик журналу: кредит НВП — лише коли вони є.
        // Локальний `noop` у журнал не стає, тож Ж3 його не судить.
        const inJournal = [...made.keys()].filter(
          (c) => !isNoop({ values: c.values, base: c.baseValues })
        )
        if (inJournal.length > 0) judged?.(inJournal)
      },
      closing: () => {
        for (const c of made.values())
          for (const a of c.attempts)
            if (a.result === undefined) a.mustFail = true
        closed = true
      },
    }
  }

  return {
    hooks,
    violations,
    end: () => {
      label = "end"
      model?.judgeEnd(flag)
    },
    closed: () => {
      label = "close"
      model?.judgeJournal(flag)
    },
  }
}
