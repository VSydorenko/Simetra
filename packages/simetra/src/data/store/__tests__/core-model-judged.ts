import { expect } from "vitest"
import { DataError } from "../../errors"
import type { FakeSource } from "../testing/fake-source"
import type { Key, MutationStatus, RowView, Values } from "../types"
import { TASK } from "./core-support"
import { KEYS } from "./core-model-steps"
import {
  JOURNAL_EXCEPTIONS,
  JUDGES,
  excused,
  judgeAction,
  judgeActions,
  judgeCovered,
  judgeFull,
  judgeNoRun,
  judgeReplaced,
  judgeSurface,
  judgeWire,
  judgeWrite,
  keyReadHeld,
  noRowKey,
  serverOf,
  type JournalException,
  type JudgeName,
  type JudgedCall,
  type JudgedState,
  type Verdict,
} from "./journal-invariants"
import type {
  ArrivedRun,
  WriteAction,
  WriteCall,
  createWriteModel,
} from "./journal-model"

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
 * («та сама дія», §5.4), so it stays out of the field judges (НТП, І-поле,
 * the `before` of a field call) and is judged only by the action table,
 * «одна поверхня» and «немає run».
 */
const JUDGED_ACTION = {
  update: { method: "update", fields: true },
  markDeletion: { method: "update", fields: false },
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
})

/** The judgement counters of the core runner (Р-864-4); reset before a property. */
export let coreJournalJudgements = emptyCounters()
export function resetCoreJournalJudgements() {
  coreJournalJudgements = emptyCounters()
}

/** Each judge on (or partly on) gave a demanding judgement in the pinned write run. */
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
}

/** What the adapter reads from the core runner. */
export interface CoreJudgesDeps {
  readonly fake: FakeSource
  readonly closed: () => boolean
  /** The rows of the subscribed task views, one lookup per view. */
  readonly views: () => readonly (readonly RowView[])[]
  /** A violation seen outside the check of a step. */
  readonly violation: (message: string) => void
}

/** The hooks of the judges in the core runner. */
export interface CoreJudges {
  /** Wraps the write model: a call, its start, a `run`, an action, an erasure. */
  readonly watch: (model: WriteModel) => WriteModel
  /** The server answered a `run` bound to a call (before the core hears it). */
  readonly heard: (call: WriteCall | undefined, answer: string) => void
  /** The fake wrote an own `run` of the call (`ok`, or `unavailable` after the commit). */
  readonly wrote: (run: ArrivedRun | undefined) => void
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

  const verdict: Verdict = (judge, _subjects, pass, why, path) => {
    const counters = coreJournalJudgements
    if (pass) {
      counters.judged[judge]++
      counters.demanding[judge]++
      return
    }
    const label = path?.()
    if (excused(label)) {
      counters.judged[judge]++
      counters.fired[label]++
      return
    }
    report(`${judge}: ${why()}`)
  }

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
  const erasedAt = new Map<WriteCall, number>()
  const recounted = new Map<WriteCall, Set<JudgedCall>>()
  const firstState = new Map<
    WriteCall,
    { state: JudgedState | undefined; full: boolean; journal: boolean }
  >()
  /** The read log length when the server last refused a `run` of each call. */
  const refusedAt = new Map<WriteCall, number>()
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

  /** The other calls of the key at a call (or any moment): host state and whether in the journal. */
  const busyKey = (key: Key, except: WriteCall | undefined) =>
    calls.some(
      (p) =>
        p !== except &&
        p.key === key &&
        (IN_FLIGHT.has(statusOf(p)?.state ?? "") ||
          (refusedAt.has(p) && keyReadHeld(deps.fake, key, refusedAt.get(p)!)))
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
      erasedAt: () => erasedAt.get(c),
      refused: () => {
        const result = current(c).result
        return result !== undefined && !result.ok
      },
      attemptRuns: () => current(c).runs.map((r) => r.answer),
    }
  }

  /** `cancel` recounts the cells of the successors that wait (the model's `recounted`). */
  const syncRecounted = () => {
    for (const c of calls)
      for (const p of c.recounted)
        if (judged.has(p)) recounted.get(c)?.add(j(p))
  }

  /**
   * Стирання — ті самі факти, що вже живлять `eraseKeys`/`eraseScope` моделі
   * запису (purge ключа й пари, прохід прав, перехід у `removed`), і
   * відповідь «рядка немає» на ключ `removed` (`scanNoRow`): позначаються
   * виклики ключа, що зараз у журналі. Прапорця `erased` моделі суддя не
   * читає: його ставить і діагностика ядра (`syncErasable`).
   */
  const markErased = (keys: Iterable<Key>) => {
    const hit = new Set(keys)
    for (const c of calls)
      if (hit.has(c.key) && inJournal(c) && !erasedAt.has(c))
        erasedAt.set(c, stepIndex)
  }

  /**
   * Відповідь фейка «рядка немає» на читання ключа, чий рядок вигляд показує
   * `removed` (сховище його тримало), знову стирає чергу ключа (§6.5) — те
   * саме закрите джерело, що й у раннері журналу (`noRowKey`). Вона стирає
   * лише виклики, зроблені до неї: сканування йде до кожного виклику й
   * наприкінці кроку.
   */
  const answered = new Set<object>()
  const scanNoRow = () => {
    for (const r of deps.fake.log) {
      if (r.response === undefined || answered.has(r)) continue
      answered.add(r)
      const k = noRowKey(r)
      const key = calls.find((c) => c.key === k)?.key
      if (key !== undefined && rowOf(key)?.state === "removed")
        markErased([key])
    }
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
        scanNoRow()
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
      eraseKeys: (keys) => {
        const list = [...keys]
        markErased(list)
        wm.eraseKeys(list)
      },
      eraseScope: (scope) => {
        // Пара стирає черги ключів, чия мутація з полями (у журналі, ще не
        // стерта) стартувала в цьому скоупі чи невідомому (`eraseScope`).
        markErased(
          calls
            .filter((c) => {
              const at = current(c).startScope
              return (
                inJournal(c) &&
                !erasedAt.has(c) &&
                (at === undefined || at === scope)
              )
            })
            .map((c) => c.key)
        )
        wm.eraseScope(scope)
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
      refusedAt.set(call, deps.fake.log.length)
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

  const step = (fail: (message: string) => void) => {
    report = (message) => pending.push(message)
    scanNoRow()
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

  return { watch, heard, wrote, step }
}
