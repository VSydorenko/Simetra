import { coreInternals, inspectCore } from "../core"
import { DEFAULT_CORE_LIMITS, type Key, type Mutation } from "../types"
import { TASK, mutationOf } from "./core-support"
import { noRowKey } from "./journal-facts"
import {
  createWriteModel,
  type ArrivedRun,
  type ModelAttempt,
  type WriteCall,
} from "./journal-model"
import { JOURNAL_MAX, KEYS } from "./journal-oracle-keys"
import {
  type ActionSnapshot,
  type CallRecord,
  type HeldRun,
  type JournalFacts,
  type JournalHooks,
} from "./journal-oracle-runner"
import type { Act } from "./journal-oracle-steps"
import { heardRun } from "./write-fate-judge"

/*
 * Ж1–Ж4 (`createWriteModel`) у раннері журналу (Б0 #864, рішення архітекторки
 * «варіант Б»): адаптер його `deps` і моментів моделі запису до хуків раннера,
 * так само, як `core-model.ts` (`invoke`, `actOn`, `answerRun`, перевірка
 * кроку). `deps`, що читають сховище чи діагностику ядра (`storedScope`,
 * `removed`, `mutations`, `keyReads`), — вхід Ж1–Ж4, як у `core-model.ts`.
 * Лише шапка: дельту рядка `WriteAction` не знає (ця властивість її не
 * генерує, а виклик дельти тут — порушення).
 */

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
    // Об'єкт позначено stale-client відмовою сервера (ядро шле її лише так).
    let staled = false
    const writes = createWriteModel({
      storedScope: (k) => taskRows().get(k)?.scope,
      logLength: () => facts.fake.log.length,
      closed: () => closed,
      serverRow: (k, at) => facts.fake.row(TASK, k, at),
      violation: (message) => violations.push(`async: ${message}`),
      write: true,
      beforeWrite: facts.beforeWrite,
      index: facts.fake.index,
      now: () => Date.now(),
      journalMax: JOURNAL_MAX,
      rowsOf: (k) => {
        const row = facts.rowOf(k)
        return row === undefined ? [] : [row]
      },
      mutations: () => inspect.mutations(),
      journalSize: () => inspect.serviceSizes().journal,
      // Як `core-model.ts`: читання задачі одним ключем — картка за `id` чи
      // список рівно з цим ключем.
      keyReads: (k, from) => {
        const ref = taskObject().ref
        return facts.fake.log.slice(from).flatMap((entry) => {
          const q = entry.query as
            | {
                object?: { kind: string; name: string }
                id?: unknown
                where?: { op?: unknown; value?: unknown }
              }
            | undefined
          if (
            q?.object?.kind !== ref.kind ||
            q.object.name !== ref.name ||
            "tabularSection" in q
          )
            return []
          const value = q.where?.value
          const byKey =
            q.id === k ||
            (q.where?.op === "in" &&
              Array.isArray(value) &&
              value.length === 1 &&
              value[0] === k)
          return byKey
            ? [entry.response !== undefined || entry.error !== undefined]
            : []
        })
      },
      limiterFree: () => facts.fake.inFlight < DEFAULT_CORE_LIMITS.readParallel,
      removed: (k) => taskRows().get(k)?.removed !== undefined,
      staleClient: () => staled,
    })
    model = writes

    const made = new Map<CallRecord, WriteCall>()
    const attemptOf = new Map<CallRecord, ModelAttempt>()
    const arrivedOf = new Map<HeldRun, ArrivedRun>()
    /** The attempt a `retry` of the call is about to start. */
    const retrying = new Map<CallRecord, ModelAttempt>()
    const wasRemoved = new Set<Key>()
    let stored = new Set<Key>()

    const track = (c: CallRecord, attempt: ModelAttempt, m: Mutation) => {
      writes.track(attempt, m)
      writes.started(made.get(c)!)
    }

    /**
     * The action the snapshot's closure takes still applies (the core's
     * `held`): the call's current attempt is the snapshot's, and its status
     * offers the action. Otherwise the closure does nothing, and the model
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
      return now?.id === snap.status.id && now[what] !== undefined
    }

    /**
     * The keys a read answered «no row» since the last check (`noRowKey`: a
     * card, or a list of that one key) — an input of Ж1–Ж4, not of the
     * judges. The cursor stops at the first read not answered yet.
     */
    // Лишається входом Ж1–Ж4, хоч судді стирання беруть лише з класифікатора:
    // `core-model.ts` бачить перехід у `removed` на кожній перевірці, а раннер
    // журналу — ні (слот без власника зникає без `removed`), тож стирання
    // черги відповіддю «рядка немає» Ж3 дізнається лише звідси. Хибна
    // здогадка тут дає червоне Ж3 (стерто в моделі, не в журналі ядра), а не
    // зелене: вхід не послаблює суд.
    let logSeen = 0
    const noRowSince = () => {
      const keys = new Set<Key>()
      const log = facts.fake.log
      let i = logSeen
      for (; i < log.length && log[i]!.response !== undefined; i++) {
        const k = noRowKey(log[i]!)
        const key = KEYS.find((x) => x === k)
        if (key !== undefined) keys.add(key)
      }
      logSeen = i
      return keys
    }

    /** The bookkeeping of erasure at a check, as `core-model.ts` (`removed`, store keys). */
    const noteErasures = () => {
      const rows = taskRows()
      const now = new Set<Key>()
      for (const k of KEYS) {
        const e = rows.get(k)
        if (e === undefined) continue
        now.add(k)
        if (e.removed === undefined) {
          wasRemoved.delete(k)
          continue
        }
        if (!wasRemoved.has(k)) writes.eraseKeys([k])
        wasRemoved.add(k)
        writes.mayErase(k)
        writes.removedSlot(k)
      }
      // Слот зник зі сховища (як `core-model.ts`: `mayErase`). Коли за цю
      // перевірку фейк відповів на читання ключа «рядка немає», слот зник
      // цією відповіддю, і вона стерла чергу ключа — ключ без власника слота
      // `removed` не тримає, тож переходу модель не побачить.
      const noRow = noRowSince()
      for (const k of stored)
        if (!now.has(k)) {
          if (noRow.has(k)) writes.eraseKeys([k])
          writes.mayErase(k)
        }
      stored = now
    }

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
            values: c.values,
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
        if (run.outcome === "command.stale-client") staled = true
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
        heardRun(bound.attempt, run.committed === true, run.lost !== true)
        bound.answer = run.outcome
        bound.reason = run.reason
        bound.attempt.answer = run.outcome
        if (run.outcome === "ok" && !bound.attempt.cancelled && !closed)
          bound.attempt.runVersion = facts.fake.row(
            TASK,
            bound.attempt.key
          )!.version
      },
      erase: (k, how) => {
        if (how !== "purge") return
        // Надгробок ключа (як `core-model.ts`): відповідь польоту значень не
        // пише, а журнал стирає поля.
        for (const c of made.values())
          for (const a of c.attempts)
            if (a.result === undefined && a.key === k) a.purged = true
        writes.eraseKeys([k])
      },
      step: (_step, index) => {
        label = `step ${index}`
        writes.bind()
        noteErasures()
        writes.judgeJournal(flag)
        // Ж3 судив кожен записаний виклик: кредит НВП — лише коли вони є.
        if (made.size > 0) judged?.([...made.keys()])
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
