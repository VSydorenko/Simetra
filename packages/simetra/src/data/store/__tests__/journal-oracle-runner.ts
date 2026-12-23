import {
  CommandFailure,
  operationFromWire,
  type CommandError,
  type Operation,
} from "simetra/model"
import { vi } from "vitest"
import { DataError } from "../../errors"
import { createCore, type CoreSession } from "../core"
import { statusSourceOf } from "../mutation-status"
import { createCoreSource, createReadLimiter, type ServerPort } from "../source"
import { createFakeSource, type FakeSource } from "../testing/fake-source"
import { staleKernel } from "../testing/server-transport"
import {
  DEFAULT_CORE_LIMITS,
  type Key,
  type Mutation,
  type MutationResult,
  type MutationStatus,
  type RowView,
  type SectionLine,
  type Values,
  type ViewHandle,
} from "../types"
import { REREAD_TIMEOUT_MS } from "../writer"
import {
  TASK,
  settle,
  taskValues,
  mutationOf,
  isValued,
  type AnyMutationStatus,
} from "./core-support"
import {
  JOURNAL_MAX,
  K1,
  K2,
  K3,
  KEYS,
  L1,
  L2,
  LINES,
  LINE_VALUES,
  OBJECTS,
  VALUES,
  type Field,
  type LineField,
} from "./journal-oracle-keys"
import { changedOf } from "./journal-base"
import { markCall } from "./journal-oracle-mark"
import { wireFate, type RunFact } from "./write-fate-judge"
import type { Act, AnswerHow, BaseMode, Step } from "./journal-oracle-steps"

/*
 * Раннер моделі журналу (спека #810 §5.8 «Кроки моделі журналу»):
 * справжнє ядро над `createFakeSource`, модель — викликач записувача.
 * Кожен `run` утримано окремо, відповідь — у будь-якому порядку.
 * Раннер не судить: він збирає публічні факти (виклики, `MutationStatus`,
 * `RowView`, `Mutation.settled`, утримані `run` з дротом, відповіді й журнал
 * записів фейка з автором) для суддів (`journal-oracle-judged.ts`). Поля ядра раннер не читає.
 */

export const EPOCH = "e".repeat(64)

/**
 * The write methods of the model as a caller; `markDeletion` has no
 * field cells (`journal-oracle-mark.ts`).
 */
export type CallMethod = HeaderMethod | "line" | "markDeletion"
type HeaderMethod = "field" | "fields" | "command" | "overwrite" | "repeat"

/**
 * What a view showed the model with one status of a mutation: the action
 * snapshot. `server` of `overwrite` is the field of `row` in it.
 */
export interface ActionSnapshot {
  readonly call: CallRecord
  readonly status: AnyMutationStatus
  /** The row of the key in the view the model reads the key from; `undefined` — none. */
  readonly row: RowView | undefined
  /** The line of a line call in the section view at that moment. */
  readonly line: SectionLine | undefined
  readonly step: number
}

/** One call of the write API the model made, with what it gave. */
export interface CallRecord {
  readonly seq: number
  readonly method: CallMethod
  readonly key: Key
  /** The line of an `updateLine`. */
  readonly line?: Key
  /** `ownerVersion` of the section view at an `updateLine`: the version its caller saw. */
  readonly ownerVersion?: number
  /** The fields the call changes: those equal to its base are out (`changedOf`). */
  readonly values: Values
  /** What the caller of a header `update` gave, before the discard. */
  readonly given?: Values
  readonly baseValues: Values | undefined
  /** The mark of a `markDeletion`; `undefined` for the other methods. */
  readonly mark?: boolean
  /** `expectedVersion` of a header `update`; a line delta has none. */
  readonly expectedVersion: number | undefined
  /** `overwrite`: the snapshot the model took the action from. */
  readonly from?: ActionSnapshot
  /** The step index of the call. */
  readonly step: number
  /**
   * The other calls of the key and their host state at the moment of the
   * call (before it): the queue as the public statuses show it.
   */
  readonly before: ReadonlyMap<CallRecord, MutationStatus["state"]>
  /** The journal size by public statuses at the moment of the call. */
  readonly journalAt: number
  /** The mutation of the current attempt (the call's, then each `retry`'s). */
  mutation?: Mutation
  /** Every attempt's mutation: the call's, then each `retry`'s. */
  readonly attempts: Mutation[]
  /** A caller error the call threw synchronously. */
  thrown?: unknown
  /** What `settled` of each attempt resolved with, by its mutation. */
  readonly results: Map<Mutation, MutationResult>
  /** `settled` of an attempt rejected (it never must, Ж1). */
  rejected?: unknown
  /** Each status object seen after a step, with the row the view showed. */
  readonly snapshots: ActionSnapshot[]
  /** The `run`s that arrived while this call was the `pending` one of its key. */
  readonly runs: HeldRun[]
}

/** A `run` the server port received; held until a step answers it. */
export interface HeldRun {
  readonly seq: number
  readonly request: Parameters<ServerPort["run"]>[0]
  /** The logical operation; `undefined` — the wire does not decode. */
  readonly operation: Operation | undefined
  readonly key: Key | undefined
  /** The call of the key whose public status was `pending` when it arrived. */
  readonly call: CallRecord | undefined
  readonly step: number
  /** How the model answered it. */
  how?: AnswerHow
  /** What the core heard: `ok` or the refusal code. */
  outcome?: "ok" | CommandError["code"]
  /** The refusal reason the core heard (`fields`, `version`). */
  reason?: string
  /** The fake wrote it (`ok`, or `unavailable` after the commit). */
  committed?: boolean
  /** The row version its own phase wrote (a hook may write a later one). */
  version?: number
  /** Its answer never reached the core: the core holds `unknown`. */
  lost?: boolean
}

/** What the model's server did with an answered `run`: the one mapping to the fate judge's fact. */
export const factOf = (run: HeldRun): RunFact => ({
  applied: run.committed === true,
  delivered: run.lost !== true,
})

/** What the views showed after a step: the public rows and lines. */
export interface Frame {
  readonly step: number
  /** The row of each key in the view the model reads it from. */
  readonly rows: ReadonlyMap<Key, RowView | undefined>
  /** The lines of the section view of K1. */
  readonly lines: readonly SectionLine[] | undefined
}

/** A write of the fake server (НТП (б): the author of the last write of a field). */
export interface ServerWrite {
  readonly key: Key
  /** The row version after the write. */
  readonly version: number
  /** An own `run` of this journal, or a foreign write the model made on the fake. */
  readonly author: HeldRun | "foreign"
  /** The header fields it wrote; a line write — `{}`. */
  readonly values: Values
  /** The section lines it wrote (a line delta or a foreign line change). */
  readonly lines?: readonly Values[]
  /** The line cells a foreign line change wrote (НТП (б) for a delta). */
  readonly cells?: readonly { readonly line: Key; readonly field: string }[]
  /** An own write: the row and lines of the fake just before it (НТП (б) by value). */
  readonly prior?: Readonly<{ values: Values; lines: readonly Values[] }>
  /** A foreign deletion of the row. */
  readonly removed?: true
  readonly step: number
}

/**
 * What the runner tells its observers — the stimulus counters and the judges
 * of task 2 — at the moment of each fact: a call before the core sees it (as
 * `createWriteModel` needs), a `run` on arrival, an answer, an action before
 * it, an erasure before it, the end of a step.
 */
export interface JournalHooks {
  readonly call?: (call: CallRecord) => void
  readonly called?: (call: CallRecord) => void
  readonly arrive?: (run: HeldRun) => void
  readonly answered?: (run: HeldRun) => void
  readonly act?: (
    snapshot: ActionSnapshot,
    act: Act,
    source: "status" | "row"
  ) => void
  /** `retry` returned a new attempt of the call (a new mutation, same call). */
  readonly retried?: (call: CallRecord, mutation: Mutation) => void
  readonly erase?: (key: Key, how: "purge" | "removed") => void
  readonly step?: (step: Step, index: number) => void
  /** Right before the runtime closes. */
  readonly closing?: () => void
}

export interface JournalRunOptions {
  /** The fake judges the version of tasks (`beforeWrite`): the version path. */
  readonly beforeWrite: boolean
  /** The observers of the run, built over its facts. */
  readonly hooks?: readonly ((facts: JournalFacts) => JournalHooks)[]
}

const sameValue = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

export type JournalRun = Awaited<ReturnType<typeof createJournalRun>>

/** The public facts the runner gives the judges (and the stimulus counters). */
export interface JournalFacts {
  /** The fake judges the version of tasks: the version path. */
  readonly beforeWrite: boolean
  readonly fake: FakeSource
  /** The core: Ж1–Ж4 judge its journal diagnostics, as in `core-model.ts`. */
  readonly core: CoreSession
  /** Every call the model made, in order. */
  readonly calls: readonly CallRecord[]
  /** Every `run` the port received, in order. */
  readonly runs: readonly HeldRun[]
  /** Every write of the fake: own `run`s and foreign writes, in order. */
  readonly writes: readonly ServerWrite[]
  /** What the views showed after each step. */
  readonly frames: readonly Frame[]
  /** The `run`s not answered yet. */
  readonly held: () => readonly HeldRun[]
  /** The host status of the call's current attempt. */
  readonly statusOf: (call: CallRecord) => AnyMutationStatus | undefined
  /** The row of the key in the view the model reads it from. */
  readonly rowOf: (key: Key) => RowView | undefined
  /** The line in the section view of K1. */
  readonly lineOf: (line: Key) => SectionLine | undefined
  /** In the journal by the public status (live, or a refusal with journal actions). */
  readonly inJournal: (call: CallRecord) => boolean
  /** The value the view shows for the field; `undefined` — none shown. */
  readonly shownValue: (key: Key, field: string) => unknown
  /** The index of the step running now. */
  readonly step: () => number
}

/** The runner over a fresh core and fake; call `close` at the end. */
export async function createJournalRun(options: JournalRunOptions) {
  // Спостерігачі будуються над фактами прогону, коли ті вже є.
  let observers: JournalHooks[] = []
  const notify = <E extends keyof JournalHooks>(
    event: E,
    ...args: Parameters<NonNullable<JournalHooks[E]>>
  ) => {
    for (const o of observers)
      (o[event] as ((...a: typeof args) => void) | undefined)?.(...args)
  }
  const fake: FakeSource = createFakeSource({
    objects: OBJECTS,
    epoch: EPOCH,
    ...(options.beforeWrite ? { beforeWrite: [TASK] } : {}),
  })
  const taskId = fake.index.byRef.get(TASK)!.id
  let stepIndex = 0
  const calls: CallRecord[] = []
  const runs: HeldRun[] = []
  const held: {
    run: HeldRun
    resolve: (v: unknown) => void
    reject: (e: unknown) => void
  }[] = []
  const writes: ServerWrite[] = []
  const frames: Frame[] = []
  /** Values the model looked at (`look`): the base of a caller who saw them earlier. */
  const seen = new Map<Key, Values>()
  /** The last header call refused `data.journal-full`: `repeat` gives it again. */
  let lastFull: CallRecord | undefined
  let holdingReads = false
  /** The call inside its `update`: a `run` sent synchronously belongs to it. */
  let sending: CallRecord | undefined

  const server: ServerPort = {
    run(request) {
      const decoded = operationFromWire(fake.index, request.operation)
      const operation = decoded.ok ? decoded.value : undefined
      const k =
        operation !== undefined && "id" in operation
          ? (operation.id as Key | undefined)
          : undefined
      // Виклик, що ще не повернув мутацію, — сам відправник.
      const pending =
        k === undefined
          ? []
          : sending?.key === k
            ? [sending]
            : calls.filter((c) => c.key === k && stateOf(c) === "pending")
      const run: HeldRun = {
        seq: runs.length,
        request,
        operation,
        key: k,
        call: pending.length === 1 ? pending[0] : undefined,
        step: stepIndex,
      }
      run.call?.runs.push(run)
      runs.push(run)
      notify("arrive", run)
      return new Promise((resolve, reject) =>
        held.push({ run, resolve, reject })
      )
    },
    read: (items) => fake.server.read(items),
  }
  const core: CoreSession = createCore({
    subject: "u1",
    sortLanguage: "en-US",
    source: createCoreSource(
      () => fake.adapter,
      fake.index,
      createReadLimiter(DEFAULT_CORE_LIMITS.readParallel),
      server
    ),
    index: fake.index,
    log: () => {},
    limits: { journalMax: JOURNAL_MAX },
    now: () => Date.now(),
  })

  for (const k of KEYS) fake.insert(TASK, taskValues(Number(k.slice(-1))))
  fake.setLines(TASK, K1, "lines", [
    { ref: L1, qty: 1, comment: "a", title: "b" },
    { ref: L2, qty: 2, comment: "b", title: "b" },
  ])
  const subscribed: (() => void)[] = []
  const hold = (view: ViewHandle) => {
    subscribed.push(view.subscribe(() => {}))
    return view
  }
  const card = hold(core.view({ kind: "card", object: TASK, key: K1 }))
  const section = hold(
    core.view({ kind: "section", object: TASK, owner: K1, section: "lines" })
  )
  const list = hold(core.view({ kind: "keys", object: TASK, keys: [K2] }))
  /** A card of K3 the model may mount: then K3 has a row and an owner. */
  let card3: { view: ViewHandle; release: () => void } | undefined

  /** Timers of the scheduler and the fake's microtask answers. */
  const pump = async (rounds = 4) => {
    for (let i = 0; i < rounds; i++) {
      await vi.advanceTimersByTimeAsync(0)
      await settle(50)
    }
  }
  await pump()

  // ── Публічні факти ──

  const statusOf = (c: CallRecord): AnyMutationStatus | undefined =>
    c.mutation === undefined ? undefined : statusSourceOf(c.mutation)?.status()
  const stateOf = (c: CallRecord) => statusOf(c)?.state

  /** The row of the key in the view the model reads it from. */
  const rowOf = (k: Key): RowView | undefined => {
    const view = k === K1 ? card : k === K2 ? list : card3?.view
    return view?.getSnapshot().rows.find((r) => r.key === k)
  }
  const lineOf = (line: Key): SectionLine | undefined =>
    section.getSnapshot().section?.lines.find((l) => l.key === line)

  /** The shown value of a field; `undefined` — the view shows none. */
  const shownValue = (k: Key, field: string): unknown => {
    const row = rowOf(k)
    if (row === undefined || !isValued(row)) return undefined
    return Object.hasOwn(row.values, field) ? row.values[field] : undefined
  }
  /** The version the caller saw last: the shown row, else its last own sighting. */
  const lastVersion = new Map<Key, number>()
  const shownVersion = (k: Key) => {
    const row = rowOf(k)
    if (row !== undefined && isValued(row)) lastVersion.set(k, row.version)
    return lastVersion.get(k) ?? 1
  }

  /**
   * The base of a field as a caller gives it: `shown` — the value the field
   * shows (its own unsaved edit in `RowView.fields`, else the row), as an edit
   * session takes it; `row` — the confirmed row under such an edit; a field the
   * view does not show (lazy `notes` of a list) — the fake row's value, as a
   * caller who read it elsewhere.
   */
  const baseOf = (
    k: Key,
    field: string,
    mode: "shown" | "row" | "seen"
  ): unknown => {
    if (mode === "seen" && seen.get(k)?.[field] !== undefined)
      return seen.get(k)![field]
    const row = rowOf(k)
    const own =
      mode === "shown" && isValued(row) ? row.fields[field] : undefined
    const shown = own === undefined ? shownValue(k, field) : own.value
    return shown !== undefined
      ? shown
      : (fake.row(TASK, k)?.values[field] ?? null)
  }

  /** In the journal by the public status: live, or a refusal with the actions of the journal. */
  const inJournal = (c: CallRecord) => {
    const s = statusOf(c)
    if (s === undefined) return false
    if (s.state === "queued" || s.state === "pending") return true
    if (s.state === "conflict" || s.state === "unknown") return true
    return s.state === "failed" && s.cancel !== undefined
  }

  /** Records the status and row of each call after a step, by identity. */
  const snapOf = (
    c: CallRecord,
    status: AnyMutationStatus
  ): ActionSnapshot => ({
    call: c,
    status,
    row: rowOf(c.key),
    line: c.line === undefined ? undefined : lineOf(c.line),
    step: stepIndex,
  })
  const snapshot = () => {
    for (const c of calls) {
      const status = statusOf(c)
      if (status === undefined) continue
      const now = snapOf(c, status)
      const last = c.snapshots[c.snapshots.length - 1]
      const kept = last?.status === status && last.row === now.row
      if (!kept || last.line !== now.line) c.snapshots.push(now)
    }
  }

  // ── Виклики моделі ──

  const watchSettled = (c: CallRecord, mutation: Mutation) =>
    void mutation.settled.then(
      (result) => void c.results.set(mutation, result),
      (error: unknown) => (c.rejected = error)
    )

  const record = (
    given: Omit<
      CallRecord,
      | "seq"
      | "step"
      | "before"
      | "journalAt"
      | "snapshots"
      | "runs"
      | "attempts"
      | "results"
    >,
    invoke: () => Mutation
  ): CallRecord => {
    const before = new Map<CallRecord, MutationStatus["state"]>()
    for (const c of calls)
      if (c.key === given.key) {
        const state = stateOf(c)
        if (state !== undefined) before.set(c, state)
      }
    const made: CallRecord = {
      ...given,
      seq: calls.length,
      step: stepIndex,
      before,
      journalAt: calls.filter(inJournal).length,
      snapshots: [],
      runs: [],
      attempts: [],
      results: new Map(),
    }
    notify("call", made)
    calls.push(made)
    sending = made
    try {
      made.mutation = invoke()
      made.attempts.push(made.mutation)
    } catch (error) {
      made.thrown = error
    } finally {
      sending = undefined
    }
    if (made.mutation !== undefined) watchSettled(made, made.mutation)
    notify("called", made)
    const status = statusOf(made)
    // `repeat` повторює запис шапки (В13); дельту рядка й позначку — ні.
    if (
      made.method !== "line" &&
      made.method !== "markDeletion" &&
      status?.error instanceof DataError &&
      status.error.code === "data.journal-full"
    )
      lastFull = made
    return made
  }

  const update = (
    method: CallMethod,
    k: Key,
    values: Values,
    baseValues: Values | undefined,
    expectedVersion: number,
    from?: ActionSnapshot
  ) =>
    record(
      {
        method,
        key: k,
        values: changedOf(values, baseValues),
        given: values,
        baseValues,
        expectedVersion,
        ...(from === undefined ? {} : { from }),
      },
      () =>
        core.update(TASK, k, values, {
          expectedVersion,
          ...(baseValues === undefined ? {} : { baseValues }),
        })
    )

  /** `update` with `baseValues` on one field (the autosave write). */
  const field = (k: Key, name: Field, value: unknown, base: BaseMode) => {
    const shown = baseOf(
      k,
      name,
      base === "row" || base === "same" ? "row" : "shown"
    )
    const given = base === "same" ? shown : value
    const fromSeen = base === "seen" && seen.get(k)?.[name] !== undefined
    return update(
      "field",
      k,
      { [name]: given },
      {
        [name]:
          base === "value" || base === "same"
            ? given
            : base === "seen"
              ? baseOf(k, name, "seen")
              : shown,
      },
      // Версія рядка, з якого взято базу (`look` її теж бачив).
      fromSeen ? Number(seen.get(k)!.version) : baseVersion(k, [name])
    )
  }

  // Версія рядка бази: показаного, а поля, якого вигляд не показує, — фейка.
  const baseVersion = (k: Key, names: readonly string[]) =>
    names.some((f) => shownValue(k, f) === undefined)
      ? (fake.row(TASK, k)?.version ?? shownVersion(k))
      : shownVersion(k)

  /** `update` with `baseValues` on several fields (not autosave: no field actions). */
  const fields = (k: Key, values: Values, row?: Field) =>
    update(
      "fields",
      k,
      values,
      Object.fromEntries(
        Object.keys(values).map((f) => [
          f,
          baseOf(k, f, f === row ? "row" : "shown"),
        ])
      ),
      baseVersion(k, Object.keys(values))
    )

  /** `update` without a base (a command, `perform update`): the version path. */
  const command = (k: Key, values: Values, version: "shown" | "first") =>
    update(
      "command",
      k,
      values,
      undefined,
      version === "first" ? 1 : shownVersion(k)
    )

  /** `updateLine` with `baseValues` (§5.2 Б1 for the delta: the cells of the call). */
  const lineUpdate = (line: Key, name: LineField, value: unknown) => {
    const shown = lineOf(line)?.values[name]
    const base = {
      [name]:
        shown !== undefined
          ? shown
          : (fake.linesOf(TASK, K1, "lines").find((l) => l.ref === line)?.[
              name
            ] ?? null),
    }
    return record(
      {
        method: "line",
        key: K1,
        line,
        ownerVersion: section.getSnapshot().section?.ownerVersion,
        values: { [name]: value },
        baseValues: base,
        expectedVersion: undefined,
      },
      () =>
        core.updateLine(
          TASK,
          K1,
          "lines",
          line,
          { [name]: value },
          {
            baseValues: base,
          }
        )
    )
  }

  // ── Дії: замикання статусу чи рядка, з якого модель їх узяла ──

  /**
   * The snapshot of the call the model acts from: the newest (`now`) or the
   * oldest (`old`) one whose status offers the action (`overwrite` —
   * `conflict`).
   */
  const snapshotFor = (c: CallRecord, from: "now" | "old", what: Act) => {
    const offers = c.snapshots.filter((snap) =>
      what === "overwrite"
        ? snap.status.state === "conflict"
        : snap.status[what] !== undefined
    )
    return from === "now" ? offers[offers.length - 1] : offers[0]
  }

  /**
   * `overwrite` as the caller (§5.3): `update` with base `server`
   * of the snapshot — the field of the row the snapshot showed — and its
   * version. Only a one-field `update` with a base in `conflict`, and only
   * with a known `server`; `undefined` — not such a refusal.
   */
  const overwriteOf = (snap: ActionSnapshot) => {
    const c = snap.call
    // Лише однополева мутація шапки з базою (§5.3): `repeat` може повторити
    // й виклик з кількома полями чи без бази.
    if (
      c.method === "line" ||
      c.baseValues === undefined ||
      Object.keys(c.values).length !== 1
    )
      return undefined
    if (snap.status.state !== "conflict") return undefined
    const [name] = Object.keys(c.values)
    const row = snap.row
    if (
      name === undefined ||
      row === undefined ||
      !isValued(row) ||
      !Object.hasOwn(row.values, name)
    )
      return undefined
    return { name, row, value: c.values[name], server: row.values[name] }
  }

  const act = (
    snap: ActionSnapshot,
    what: Act,
    source: "status" | "row"
  ): CallRecord | undefined => {
    const over = what === "overwrite" ? overwriteOf(snap) : undefined
    // Значення відмови вже на сервері: писати нічого, і `overwrite` діє як
    // `cancel` (спека відмови поля §5.3) — `update` був би `noop` і лишив би
    // відмову.
    if (over !== undefined && sameValue(over.value, over.server))
      return act(snap, "cancel", source)
    notify("act", snap, what, source)
    if (what === "overwrite")
      return over === undefined
        ? undefined
        : update(
            "overwrite",
            snap.call.key,
            { [over.name]: over.value },
            { [over.name]: over.server },
            over.row.version,
            snap
          )
    // Дія рядка — замикання `RowView.mutation` того самого знімка.
    const shown = mutationOf(snap.row)
    const actions =
      source === "row" && shown?.id === snap.status.id ? shown : snap.status
    const fn = actions[what]
    if (fn === undefined) return undefined
    if (what === "retry") {
      sending = snap.call
      let next: Mutation | undefined
      try {
        next = (fn as () => Mutation | undefined)()
      } finally {
        sending = undefined
      }
      if (next !== undefined) {
        snap.call.attempts.push(next)
        // `retry` — нова спроба того самого виклику: статус читається з неї.
        snap.call.mutation = next
        watchSettled(snap.call, next)
        // Модель запису (`journal-oracle-deps.ts`) бачить нову спробу одразу після `retry`.
        notify("retried", snap.call, next)
      }
      return undefined
    }
    ;(fn as () => void)()
    return undefined
  }

  // ── Відповіді сервера ──

  /** A foreign change on the fake: the model records the author (НТП (б)). */
  const foreign = (k: Key, values: Values) => {
    if (fake.row(TASK, k) === undefined) return
    const version = fake.edit(TASK, k, values)
    writes.push({ key: k, version, author: "foreign", values, step: stepIndex })
    return version
  }
  const foreignLine = (line: Key, values: Values) => {
    if (fake.row(TASK, K1) === undefined) return
    const lines = fake
      .linesOf(TASK, K1, "lines")
      .map((l) => (l.ref === line ? { ...l, ...values } : l))
    const version = fake.setLines(TASK, K1, "lines", lines)
    writes.push({
      key: K1,
      version,
      author: "foreign",
      values: {},
      lines,
      cells: Object.keys(values).map((field) => ({ line, field })),
      step: stepIndex,
    })
  }

  /** A value of the field that differs from `avoid` (a foreign change that conflicts). */
  const otherValue = (name: string, avoid: unknown[]): unknown => {
    const pool =
      (VALUES as Record<string, readonly unknown[]>)[name] ??
      (LINE_VALUES as Record<string, readonly unknown[]>)[name] ??
      []
    return (
      pool.find((v) => avoid.every((a) => !sameValue(a, v))) ??
      `foreign-${name}`
    )
  }

  /** The header fields and section lines a run writes (decoded wire). */
  const writtenOf = (run: HeldRun) => {
    const op = run.operation as
      | {
          values?: Values
          tabularSections?: Readonly<Record<string, readonly Values[]>>
        }
      | undefined
    return { values: { ...op?.values }, lines: op?.tabularSections?.lines }
  }

  const answer = async (pick: number, how: AnswerHow) => {
    if (held.length === 0) return
    const [taken] = held.splice(pick % held.length, 1)
    const { run, resolve, reject } = taken!
    run.how = how
    // Відмова з відкатом доходить із `not_applied`; без відповіді (`lost`)
    // рантайм дає `unknown` (`docs/architecture/client-write.md` «Помилки»).
    const refuse = (error: CommandError, lost = false) => {
      run.outcome = error.code
      run.reason = error.reason
      run.lost = lost
      notify("answered", run)
      reject(new CommandFailure({ ...error, fate: wireFate(factOf(run)) }))
    }
    // Рядка вже немає (чужий `remove`): сервер відмовляє, як `forbidden` у `core-model.ts`.
    if (run.key !== undefined && fake.row(TASK, run.key) === undefined)
      return refuse({ code: "command.forbidden" })
    const k = run.key
    if (how === "failed") return refuse({ code: "command.unavailable" })
    if (how === "unavailable")
      return refuse({ code: "command.unavailable" }, true)
    if (how === "stale") {
      staleKernel(fake, taskId)
      return refuse({ code: "command.stale-client" })
    }
    if (how === "conflict" && k !== undefined) {
      // Чужий запис полів `run` перед ним: CAS фейка відмовляє сам.
      const { values, lines } = writtenOf(run)
      if (lines !== undefined) {
        const line = fake.linesOf(TASK, k, "lines")[0]
        if (line !== undefined)
          foreignLine(line.ref as Key, {
            qty: otherValue("qty", [line.qty]),
          })
      } else {
        const row = fake.row(TASK, k)
        foreign(
          k,
          Object.fromEntries(
            Object.keys(values).map((f) => [
              f,
              otherValue(f, [values[f], row?.values[f]]),
            ])
          )
        )
      }
    }
    // Рядок фейка перед записом: НТП (б) судить виклик з базою за значенням.
    const prior = {
      values: { ...(k === undefined ? {} : fake.row(TASK, k)?.values) },
      lines: k === undefined ? [] : fake.linesOf(TASK, k, "lines"),
    }
    let value: unknown
    try {
      value = await fake.server.run(run.request)
    } catch (error) {
      if (error instanceof CommandFailure) return refuse(error.error)
      throw error
    }
    run.committed = true
    if (k !== undefined) {
      const { values, lines } = writtenOf(run)
      run.version = fake.row(TASK, k)!.version
      writes.push({
        key: k,
        version: run.version,
        author: run,
        values,
        prior,
        ...(lines === undefined ? {} : { lines }),
        step: stepIndex,
      })
    }
    // Обрив після `COMMIT`: запис є, ядро чує `unknown`.
    if (how === "committed")
      return refuse({ code: "command.unavailable" }, true)
    // Відповідь після `COMMIT` не зібралась: доходить `applied` (журнал «Сервер» §5.3).
    if (how === "applied") return refuse({ code: "command.internal" })
    // Хук пише той самий рядок після власної фази: у відповіді його бачать лише `changes`.
    if (how === "hook" && k !== undefined) {
      const version = foreign(k, {
        notes: otherValue("notes", [fake.row(TASK, k)!.values.notes]),
      })
      const answer = value as { readonly changes: readonly object[] }
      value = {
        ...answer,
        changes: [...answer.changes, { ...answer.changes[0], version }],
      }
    }
    run.outcome = "ok"
    notify("answered", run)
    resolve(value)
  }

  // ── Стирання ──

  const purge = (k: Key) => {
    notify("erase", k, "purge")
    core.commit((w) => w.purge(TASK, { keys: [k] }), core.token())
  }
  const remove = (k: Key) => {
    if (fake.row(TASK, k) === undefined) return
    notify("erase", k, "removed")
    fake.remove(TASK, k)
    writes.push({
      key: k,
      version: fake.clock,
      author: "foreign",
      values: {},
      removed: true,
      step: stepIndex,
    })
    for (const view of [card, list, card3?.view]) view?.refresh()
  }

  /** Answers every run `ok`, delivers reads, passes re-read limits, drops refusals. */
  const drain = async () => {
    for (let round = 0; round < 8; round++) {
      holdingReads = false
      fake.hold = undefined
      fake.deliverAll()
      // Відповідь осідає до наступної: `bind` моделі чує осідання попередника.
      while (held.length > 0) {
        await answer(0, "ok")
        await pump()
      }
      await pump()
      await vi.advanceTimersByTimeAsync(REREAD_TIMEOUT_MS + 1)
      await pump()
      let acted = false
      for (const c of calls) {
        const status = statusOf(c)
        if (status === undefined) continue
        const fn = status.cancel ?? status.dismiss
        if (fn === undefined) continue
        // Дія зливу — теж дія викликача: її чують спостерігачі (Ж1–Ж4).
        const what = fn === status.cancel ? "cancel" : "dismiss"
        notify("act", snapOf(c, status), what, "status")
        fn()
        acted = true
      }
      await pump()
      if (!acted && held.length === 0 && fake.pending.length === 0) return
    }
  }

  // ── Кроки ──

  const step = async (s: Step) => {
    switch (s.t) {
      case "field": {
        const k = KEYS[s.k % KEYS.length]!
        field(k, s.field, s.value, s.base)
        break
      }
      case "fields":
        fields(KEYS[s.k % KEYS.length]!, s.values, s.row)
        break
      case "command":
        command(KEYS[s.k % KEYS.length]!, s.values, s.version)
        break
      case "mark": {
        const k = KEYS[s.k % KEYS.length]!
        markCall(record, core, k, s.mark, shownVersion(k))
        break
      }
      case "line":
        lineUpdate(LINES[s.line % LINES.length]!, s.field, s.value)
        break
      case "repeat":
        if (lastFull !== undefined)
          update(
            "repeat",
            lastFull.key,
            lastFull.given ?? lastFull.values,
            lastFull.baseValues,
            lastFull.expectedVersion ?? shownVersion(lastFull.key)
          )
        break
      case "answer":
        await answer(s.pick, s.how)
        break
      case "foreign": {
        const k = KEYS[s.k % KEYS.length]!
        foreign(k, { [s.field]: s.value })
        break
      }
      case "foreignLine":
        foreignLine(LINES[s.line % LINES.length]!, { [s.field]: s.value })
        break
      case "look": {
        const k = KEYS[s.k % KEYS.length]!
        const row = rowOf(k)
        if (row !== undefined && isValued(row))
          seen.set(k, { ...fake.row(TASK, k)?.values, ...row.values })
        break
      }
      case "refresh":
        for (const view of [card, list, section, card3?.view]) view?.refresh()
        break
      case "holdReads":
        holdingReads = s.on
        if (s.on) fake.hold = () => true
        else {
          fake.hold = undefined
          fake.deliverAll()
        }
        break
      case "mount":
        if (s.on && card3 === undefined) {
          const view = core.view({ kind: "card", object: TASK, key: K3 })
          card3 = { view, release: view.subscribe(() => {}) }
        } else if (!s.on && card3 !== undefined) {
          card3.release()
          card3 = undefined
        }
        break
      case "tick":
        await vi.advanceTimersByTimeAsync(REREAD_TIMEOUT_MS + 1)
        break
      case "act": {
        if (calls.length === 0) break
        const c = calls[calls.length - 1 - (s.back % calls.length)]!
        const snap = snapshotFor(c, s.from, s.act)
        if (snap !== undefined) act(snap, s.act, s.source)
        break
      }
      case "drain":
        await drain()
        break
      case "purge":
        purge(KEYS[s.k % KEYS.length]!)
        break
      case "remove":
        remove(KEYS[s.k % KEYS.length]!)
        break
    }
    await pump()
    // Утримані читання не відповідають, поки модель не відпустить їх.
    if (holdingReads) fake.hold = () => true
    snapshot()
    frames.push({
      step: stepIndex,
      rows: new Map(KEYS.map((k) => [k, rowOf(k)])),
      lines: section.getSnapshot().section?.lines,
    })
    notify("step", s, stepIndex)
    stepIndex++
  }

  const close = async () => {
    for (const release of subscribed) release()
    card3?.release()
    notify("closing")
    core.close("disposed")
    for (const { reject } of held.splice(0))
      reject(
        new CommandFailure({ code: "command.unavailable", fate: "unknown" })
      )
    await pump()
  }

  const facts: JournalFacts = {
    beforeWrite: options.beforeWrite,
    fake,
    core,
    calls: calls as readonly CallRecord[],
    runs: runs as readonly HeldRun[],
    writes: writes as readonly ServerWrite[],
    frames: frames as readonly Frame[],
    /** The `run`s not answered yet. */
    held: () => held.map((h) => h.run),
    statusOf,
    rowOf,
    lineOf,
    inJournal,
    shownValue,
    step: () => stepIndex,
  }
  observers = (options.hooks ?? []).map((build) => build(facts))

  return { ...facts, facts, step, close }
}
