import type { FakeReadLog, FakeSource } from "../testing/fake-source"
import {
  DEFAULT_CORE_LIMITS,
  type Key,
  type MutationStatus,
  type RowView,
  type Values,
} from "../types"
import { keysOf } from "./core-support"

/*
 * Судді оракула журналу (спека #810 §5.8, Б0 #864): НТП (а) і (б), Б2, І-поле,
 * таблиця дій з прив'язкою до знімка (§5.3, §5.12) і «одна поверхня» (Б3).
 * Ж1–Ж4 (НВП — це Ж3) лишаються в `journal-model.ts`. Один модуль на обидва
 * раннери: кожен перекладає свою історію в `JudgedCall` одним адаптером.
 * Очікуване судді беруть лише з історії викликача, публічних фактів
 * (`MutationStatus`, `RowView`) і журналу записів фейка; ні ядра, ні його
 * діагностики вони не читають.
 *
 * Розбіжність нинішнього коду — лише мітка із закритого переліку
 * `JOURNAL_EXCEPTIONS` (рядки ЗП §5.13), і лише коли умова шляху над записами
 * моделі збігається з рядком; решта суджень того самого кроку вимоглива.
 */

/** A row of §5.13: the old behaviour B0 keeps as an oracle exception and #813 removes. */
export type JournalException = "ЗП-1" | "ЗП-2" | "ЗП-3" | "ЗП-4" | "ЗП-5"

/**
 * The closed list of old-code exceptions of the journal oracle, each a row
 * of §5.13. A label off the list is a demanding judgement: removing a row
 * turns its branch of the oracle on while the path condition stays. The label
 * type stands apart from the list, so the list can become empty.
 */
export const JOURNAL_EXCEPTIONS: readonly JournalException[] = [
  "ЗП-1",
  "ЗП-2",
  "ЗП-3",
  "ЗП-4",
  "ЗП-5",
]

/** Whether an old-code exception still excuses a judgement: only a label on the list does. */
export const excused = (
  label: JournalException | undefined
): label is JournalException =>
  label !== undefined && JOURNAL_EXCEPTIONS.includes(label)

/** The judges of this module. */
export const JUDGES = [
  "НТП (а)",
  "НТП (б)",
  "Б2",
  "І-поле",
  "І-поле: виклик",
  "таблиця дій",
  "прив'язка",
  "одна поверхня",
  "НТП: немає run",
  "НТП: дія без run",
  // Ж3 моделі запису (`journal-model.ts`) у властивості з шапкою: лічильники
  // кроків рахують його перевірки над міченими викликами.
  "НВП (Ж3)",
] as const
export type JudgeName = (typeof JUDGES)[number]

/**
 * One judgement: it passes or fails; a failure is excused only by a label of
 * `JOURNAL_EXCEPTIONS` whose path condition (`path`) the records match.
 * `subjects` — the calls and action events the judgement is about: the
 * counters of their steps count it (Р-864-4).
 */
export type Verdict = (
  judge: JudgeName,
  subjects: readonly object[],
  pass: boolean,
  why: () => string,
  path?: () => JournalException | undefined
) => void

export type JudgedState = MutationStatus["state"]

/**
 * A call of the write API as the judges see it — what the caller gave and the
 * public facts of it. Each runner fills it from its own history by one
 * adapter (the journal runner from `CallRecord`, the core runner from
 * `WriteCall`).
 */
export interface JudgedCall {
  /** The runner's record of the call: the step tags hang on it. */
  readonly subject: object
  readonly seq: number
  readonly key: Key
  /** A header `update` (with or without `baseValues`), or a line delta. */
  readonly method: "update" | "line"
  /** The line of a delta. */
  readonly line: Key | undefined
  readonly values: Values
  readonly base: Values | undefined
  /** The version the caller saw: `expectedVersion` (НТП (б) of a call without a base). */
  readonly seen: number | undefined
  /** The step of the call. */
  readonly step: number
  /** The other calls of the key at the call: host state, and whether in the journal. */
  readonly before: ReadonlyMap<
    JudgedCall,
    { readonly state: JudgedState; readonly inJournal: boolean }
  >
  /** The key was busy at the call: a call of it in flight, or a read of it held. */
  readonly busyAt: boolean
  /** Predecessors whose `cancel` took effect while this call waited (`queued`). */
  readonly recounted: ReadonlySet<JudgedCall>
  /** It joined the journal (not refused before it, not a local noop). */
  readonly accepted: () => boolean
  /** Refused `data.journal-full` before the journal. */
  readonly full: () => boolean
  readonly status: () => MutationStatus | undefined
  /** In the journal now: in flight, or a refusal with the journal's actions. */
  readonly inJournal: () => boolean
  /** The step its fields were erased at (`purge`, `removed`) while it was in the journal. */
  readonly erasedAt: () => number | undefined
  /** Its last attempt settled with a refusal (the server's or a local one). */
  readonly refused: () => boolean
  /** What the server answered each `run` of its current attempt (`undefined` — not yet). */
  readonly attemptRuns: () => readonly (string | undefined)[]
}

/**
 * The confirming re-read of a refusal holds the key (§7.1 «Черга ключа»): the
 * fake holds a read of the key it received at log index `from` (the refusal)
 * or later; or the read limiter is full and no read of exactly that key (a
 * card by `id`, a list of that key alone — the form of the re-read) reached
 * the fake since: the re-read waits in the limiter. One predicate for both
 * runners: the step В7 and the path of ЗП-3 (a busy key).
 */
export const keyReadHeld = (
  fake: Pick<FakeSource, "pending" | "log" | "inFlight">,
  key: Key,
  from: number
) => {
  const keysIn = (query: FakeReadLog["query"]) => {
    const q = query as { id?: unknown } | undefined
    return q?.id !== undefined ? [q.id] : keysOf(query)
  }
  return (
    fake.pending.some(
      (r) => keysIn(r.query).includes(key) && fake.log.indexOf(r.log) >= from
    ) ||
    (fake.inFlight >= DEFAULT_CORE_LIMITS.readParallel &&
      !fake.log.slice(from).some((r) => {
        const keys = keysIn(r.query)
        return keys.length === 1 && keys[0] === key
      }))
  )
}

/**
 * The key a fake read answered «no row» for — a card by `id`, or a list of
 * exactly that key; `undefined` — another read or not answered «no row». The
 * one source of erasure besides `purge` (§6.5): an adapter marks the queue of
 * the key erased when its row the view shows is `removed` — the store held it.
 */
export const noRowKey = (r: FakeReadLog): unknown => {
  if (
    r.response === undefined ||
    !("rows" in r.response) ||
    r.response.rows.length > 0
  )
    return undefined
  const q = r.query as { id?: unknown } | undefined
  const keys = keysOf(r.query)
  return q?.id ?? (keys.length === 1 ? keys[0] : undefined)
}

const IN_FLIGHT: ReadonlySet<string> = new Set(["queued", "pending"])
const REFUSAL: ReadonlySet<string> = new Set(["failed", "conflict", "unknown"])

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const show = (v: unknown) => JSON.stringify(v ?? null)

/** The same cell kind: the header, or the same line of a delta. */
const sameCell = (a: JudgedCall, b: JudgedCall) =>
  a.method === b.method && a.line === b.line

/** A refusal held in the journal now (§6.5): `failed` with `cancel`, `conflict`, `unknown`. */
export const refusalInJournal = (c: JudgedCall) =>
  REFUSAL.has(c.status()?.state ?? "") && c.inJournal()

/** The one-field header `update` with `baseValues`: the autosave write (§5.3). */
export const oneFieldBased = (c: JudgedCall) =>
  c.method === "update" &&
  c.base !== undefined &&
  Object.keys(c.values).length === 1

/**
 * The carrier of the cell in the queue at the call (`cellsOf` of the old
 * code, §5.13 ЗП-1, ЗП-5): the nearest predecessor in flight at the call
 * that carries the cell, whose `cancel` did not take effect while the call
 * waited, and whose fields were not erased before the call.
 */
export const carrierAt = (call: JudgedCall, field: string) =>
  [...call.before]
    .filter(
      ([p, at]) =>
        IN_FLIGHT.has(at.state) &&
        sameCell(p, call) &&
        Object.hasOwn(p.values, field) &&
        !call.recounted.has(p) &&
        !((p.erasedAt() ?? Infinity) < call.step)
    )
    .map(([p]) => p)
    .sort((a, b) => b.seq - a.seq)[0]

/**
 * «Що покрито» (§5.4): `newer` covers the refusal `older` — newer by call
 * order, the same action and line; an erased refusal by any newer call;
 * else every field of `older` is among the values of `newer`, and a refusal
 * with a base only by an `update` with a base.
 */
export const covers = (newer: JudgedCall, older: JudgedCall) => {
  if (newer.seq <= older.seq || newer.key !== older.key) return false
  if (older.erasedAt() !== undefined) return true
  return (
    sameCell(newer, older) &&
    Object.keys(older.values).every((f) => Object.hasOwn(newer.values, f)) &&
    (older.base === undefined || newer.base !== undefined)
  )
}

// ── НТП (а) і Б2: дріт `run` ──

/**
 * НТП (а) (§5.8, Р-864-3): the `run` of a header call with a base carries
 * `expectedValues` of each field equal to the caller's base (for `overwrite`
 * — `server` of its snapshot, its base). Old code: the cell of the carrier
 * in the queue (ЗП-1). Б2 (§5.2): a field equal to its base is never sent;
 * old code always sends it (ЗП-2).
 */
export function judgeWire(
  call: JudgedCall,
  run: { readonly values: Values; readonly expected: Values | undefined },
  verdict: Verdict
) {
  if (call.method !== "update" || call.base === undefined) return
  const base = call.base
  for (const f of Object.keys(run.values)) {
    const expected = run.expected?.[f]
    verdict(
      "НТП (а)",
      [call.subject],
      run.expected !== undefined &&
        Object.hasOwn(run.expected, f) &&
        same(expected, base[f]),
      () =>
        `call ${call.seq} ${f}: expectedValues ${show(expected)}, the caller's base ${show(base[f])}`,
      () => {
        const carrier = carrierAt(call, f)
        return carrier !== undefined && same(expected, carrier.values[f])
          ? "ЗП-1"
          : undefined
      }
    )
    verdict(
      "Б2",
      [call.subject],
      !same(run.values[f], base[f]),
      () =>
        `call ${call.seq} ${f}: sent ${show(run.values[f])}, equal to its base`,
      // Старий код шле поле, рівне базі, завжди (ЗП-2, «Було»).
      () => "ЗП-2"
    )
  }
}

// ── НТП (б): наслідок на фейку ──

/** A write of the fake server: an own `run` of a call, or a foreign change. */
export interface JudgedWrite {
  readonly key: Key
  /** The row version after the write. */
  readonly version: number
  /** The call of an own write (its `run` committed); `undefined` — foreign. */
  readonly own: JudgedCall | undefined
  /** The header fields it wrote. */
  readonly fields: readonly string[]
  /** The line cells it wrote. */
  readonly cells: readonly { readonly line: Key; readonly field: string }[]
  /** An own write: the value of its cell on the fake just before it. */
  readonly prior?: (field: string) => unknown
  /** An own header write: `expectedValues` its `run` sent. */
  readonly expected?: Values
}

const touches = (w: JudgedWrite, call: JudgedCall, field: string) =>
  call.method === "line"
    ? w.cells.some((c) => c.line === call.line && c.field === field)
    : w.fields.includes(field)

/**
 * НТП (б) (§5.8, Р-864-3): the consequence on the fake. A call with a base
 * (`update`, `updateLine`, `overwrite`) — CAS by value (ADR-0170): its write
 * is condemned when the cell on the fake just before it differs from the
 * caller's base. Old code: the cell from a carrier in the queue whose value
 * the fake held (ЗП-1). A call without a base — by the author: the last write
 * of the field before it was a foreign one after the caller's
 * `expectedVersion`, not equal values (in А1 the foreign write sets the very
 * value P carries). Old code: the cell from a predecessor that settled
 * refused (ЗП-5, А1).
 */
export function judgeWrite(
  writes: readonly JudgedWrite[],
  at: number,
  verdict: Verdict
) {
  const own = writes[at]!
  const call = own.own!
  for (const f of Object.keys(call.values)) {
    if (call.base !== undefined) {
      const base = call.base[f]
      const prior = own.prior?.(f)
      verdict(
        "НТП (б)",
        [call.subject],
        same(prior, base),
        () =>
          `call ${call.seq} ${call.line ?? ""} ${f}: an own write at ${own.version} over ${show(prior)} on the fake, the caller's base ${show(base)}`,
        () => {
          const carrier = carrierAt(call, f)
          const cell = own.expected?.[f]
          return carrier !== undefined &&
            same(carrier.values[f], prior) &&
            (call.method === "line" || same(cell, carrier.values[f]))
            ? "ЗП-1"
            : undefined
        }
      )
      continue
    }
    let last: JudgedWrite | undefined
    for (let i = at - 1; i >= 0 && last === undefined; i--)
      if (writes[i]!.key === own.key && touches(writes[i]!, call, f))
        last = writes[i]
    const unseen =
      last !== undefined &&
      last.own === undefined &&
      (call.seen === undefined || last.version > call.seen)
    verdict(
      "НТП (б)",
      [call.subject],
      !unseen,
      () =>
        `call ${call.seq} ${f}: an own write at ${own.version} over a foreign write at ${last?.version}, the caller saw ${call.seen}`,
      () => {
        const carrier = carrierAt(call, f)
        return call.method === "update" &&
          carrier !== undefined &&
          carrier.refused()
          ? "ЗП-5"
          : undefined
      }
    )
  }
}

// ── І-поле (§5.4) ──

/**
 * І-поле after a step: no refusal in the journal is covered by another call
 * of the journal, live or settled. Old code (ЗП-3) replaces only at the call
 * on a free key: a covering call made while the key was busy, while the
 * refusal was still in flight (it settled after, В22), or before the refusal
 * was erased (А2), leaves it in place.
 */
export function judgeCovered(calls: readonly JudgedCall[], verdict: Verdict) {
  for (const older of calls) {
    if (!refusalInJournal(older)) continue
    const covering = calls.filter((m) => m.accepted() && covers(m, older))
    verdict(
      "І-поле",
      [older.subject, ...covering.map((m) => m.subject)],
      covering.length === 0,
      () =>
        `call ${older.seq} (${older.status()?.state}) stays covered by ${covering.map((m) => m.seq).join(",")}`,
      () =>
        covering.every((m) => {
          const at = m.before.get(older)
          return (
            m.busyAt ||
            at === undefined ||
            IN_FLIGHT.has(at.state) ||
            (older.erasedAt() ?? -Infinity) >= m.step
          )
        })
          ? "ЗП-3"
          : undefined
    )
  }
}

/**
 * І-поле at a call: a refusal the call took out of the journal (old code:
 * `place` on a free key) must be one it covers. Old code replaces a refusal
 * with a base by a call without one too (ЗП-3).
 */
export function judgeReplaced(
  call: JudgedCall,
  replaced: readonly JudgedCall[],
  verdict: Verdict
) {
  for (const older of replaced)
    verdict(
      "І-поле: виклик",
      [older.subject, call.subject],
      covers(call, older),
      () =>
        `call ${call.seq} replaced call ${older.seq}, which it does not cover`,
      // ЗП-3 (В6): старий код замінює й відмову з базою викликом без бази —
      // лише ту, чиї поля той виклик несе, у тій самій клітинці.
      () =>
        older.base !== undefined &&
        call.base === undefined &&
        sameCell(call, older) &&
        Object.keys(older.values).every((f) => Object.hasOwn(call.values, f))
          ? "ЗП-3"
          : undefined
    )
}

/**
 * Межа журналу (§5.4): a call that covers a refusal in the journal does not
 * grow it, so it is never refused `data.journal-full`. Old code replaces only
 * on a free key, so a covering call on a busy key grows the journal (ЗП-3).
 */
export function judgeFull(call: JudgedCall, verdict: Verdict) {
  if (!call.full()) return
  const covered = [...call.before]
    .filter(([, at]) => REFUSAL.has(at.state) && at.inJournal)
    .map(([p]) => p)
    .filter((p) => covers(call, p))
  if (covered.length === 0) return
  verdict(
    "І-поле: виклик",
    [call.subject, ...covered.map((p) => p.subject)],
    false,
    () =>
      `call ${call.seq}: data.journal-full while it covers ${covered.map((p) => p.seq).join(",")}`,
    () => (call.busyAt ? "ЗП-3" : undefined)
  )
}

// ── Таблиця дій (§5.12) і «одна поверхня» (Б3) ──

type ActionName = "retry" | "cancel" | "dismiss" | "overwrite"

/** `server` (§5.3): the field of the row the view shows; none — not shown. */
export const serverOf = (row: RowView | undefined, field: string) =>
  row === undefined ||
  row.state === "removed" ||
  row.hidden === true ||
  !Object.hasOwn(row.values, field)
    ? undefined
    : { value: row.values[field] }

/**
 * The action table (§5.12) after a step, for each refusal held in the
 * journal: the status offers exactly the actions of its kind, state and
 * `server`. Old code (ЗП-4): no `overwrite` of a one-field mutation with a
 * base; `cancel` instead of `dismiss` for an erased refusal.
 */
export function judgeActions(
  calls: readonly JudgedCall[],
  rowOf: (key: Key) => RowView | undefined,
  verdict: Verdict
) {
  for (const c of calls) {
    if (!refusalInJournal(c)) continue
    const status = c.status()!
    const row = rowOf(c.key)
    const erased = c.erasedAt() !== undefined
    const [field] = Object.keys(c.values)
    const server =
      oneFieldBased(c) && field !== undefined ? serverOf(row, field) : undefined
    const want = new Set<ActionName>()
    if (erased) want.add("dismiss")
    else if (status.state === "failed") want.add("retry").add("cancel")
    else if (status.state === "conflict") {
      want.add("cancel")
      if (server !== undefined) want.add("overwrite")
    } else want.add("dismiss")
    // «Повторити» — лише над рядком не прихованим і не `removed` (§5.3); без
    // рядка у вигляді його не видно, тож тоді `retry` не судиться.
    const hiddenRow =
      row !== undefined && (row.state === "removed" || row.hidden === true)
    if (hiddenRow) want.delete("retry")
    const has = new Set<ActionName>(
      (["retry", "cancel", "dismiss"] as const).filter(
        (a) => status[a] !== undefined
      )
    )
    if (row === undefined && status.state === "failed" && !erased) {
      want.delete("retry")
      has.delete("retry")
    }
    const key = (s: Set<ActionName>) => [...s].sort().join(",")
    verdict(
      "таблиця дій",
      [c.subject],
      key(want) === key(has),
      () =>
        `call ${c.seq} ${status.state}${erased ? " erased" : ""}: actions ${key(has)}, the table ${key(want)}`,
      () => {
        const noOverwrite = new Set(want)
        noOverwrite.delete("overwrite")
        if (want.has("overwrite") && key(noOverwrite) === key(has))
          return "ЗП-4"
        return erased && key(has) === "cancel" ? "ЗП-4" : undefined
      }
    )
  }
}

/**
 * НТП (§5.8, В3): a refusal `conflict` held in the journal came from the
 * server's answer to its last `run`, or the attempt sent none — the start
 * pre-check refused it locally; a `run` the server answered otherwise never
 * turns into `conflict`.
 */
export function judgeNoRun(calls: readonly JudgedCall[], verdict: Verdict) {
  for (const c of calls) {
    if (c.status()?.state !== "conflict" || !c.inJournal()) continue
    const runs = c.attemptRuns()
    const last = runs[runs.length - 1]
    verdict(
      "НТП: немає run",
      [c.subject],
      runs.length === 0 || last === "command.conflict",
      () =>
        `call ${c.seq} conflict after runs answered ${runs.map(String).join(",")}`
    )
  }
}

/**
 * «Одна поверхня» (Б3) after a step: `RowView.mutation` of a key is the
 * mutation of a call's current attempt with its state (`queued` shows as
 * `pending`); a call settled by an action or replaced never shows there.
 */
export function judgeSurface(
  calls: readonly JudgedCall[],
  keys: readonly Key[],
  rowOf: (key: Key) => RowView | undefined,
  verdict: Verdict
) {
  for (const k of keys) {
    const shown = rowOf(k)?.mutation
    if (shown === undefined) continue
    const owner = calls.find((c) => c.key === k && c.status()?.id === shown.id)
    const state = owner?.status()?.state
    verdict(
      "одна поверхня",
      owner === undefined ? [] : [owner.subject],
      owner !== undefined &&
        state !== "settled" &&
        (state === shown.state ||
          (state === "queued" && shown.state === "pending")),
      () =>
        `${k}: the row shows ${shown.id} ${shown.state}, the call ${owner?.seq} status ${state}`
    )
  }
}

/** An action the model took from a snapshot (Р-864-2), as the binding judge sees it. */
export interface JudgedAction {
  readonly subject: object
  readonly call: JudgedCall
  readonly what: ActionName
  /** The snapshot's status is the call's current one and offers the action (`held`). */
  readonly held: boolean
  /** The snapshot's status state. */
  readonly state: JudgedState
  /** `server` of the snapshot and now (§5.3). */
  readonly then: { readonly value: unknown } | undefined
  readonly now: { readonly value: unknown } | undefined
  /** The call is still the carrier of its field: no newer call carrying it is in the journal. */
  readonly carrier: boolean
  /** The action changed the journal (a new attempt, a new mutation, the call left). */
  readonly effect: boolean
  /** The `update` an `overwrite` made, if it made one. */
  readonly made: JudgedCall | undefined
  /** A `run` of the call went to the transport after the action (in its step). */
  readonly sent: boolean
}

/**
 * Прив'язка до знімка (§5.3, §5.8 НТП: «дія зі старого знімка не змінює ні
 * журналу, ні транспорту»): an action acts only over what its snapshot
 * showed — the same attempt, and for `cancel` in `conflict` and `overwrite`
 * of a one-field mutation with a base the same `server`; `overwrite` only
 * over the carrier of the field. Old code (ЗП-4): no field actions, so
 * `cancel` is not bound to `server`, and `overwrite` is the caller's own
 * `update`, which always writes.
 */
export function judgeAction(a: JudgedAction, verdict: Verdict) {
  // НТП (§5.8): `cancel` і `dismiss`, що подіяли, транспорту не змінюють —
  // мутація пішла з журналу, її `run` більше не йде.
  if ((a.what === "cancel" || a.what === "dismiss") && a.effect)
    verdict(
      "НТП: дія без run",
      [a.subject, a.call.subject],
      !a.sent,
      () => `${a.what} of call ${a.call.seq} sent a run of it`
    )
  const field =
    a.call.base === undefined ? undefined : Object.keys(a.call.values)[0]
  const bound = oneFieldBased(a.call) && field !== undefined
  const sameServer = same(a.then?.value, a.now?.value) && !!a.then === !!a.now
  const expected =
    a.what === "overwrite"
      ? bound &&
        a.held &&
        a.state === "conflict" &&
        a.then !== undefined &&
        sameServer &&
        a.carrier
      : a.held &&
        !(a.what === "cancel" && bound && a.state === "conflict" && !sameServer)
  verdict(
    "прив'язка",
    [a.subject, a.call.subject],
    expected === a.effect,
    () =>
      `${a.what} of call ${a.call.seq} from a ${a.state} snapshot: ${a.effect ? "acted" : "did nothing"}, the snapshot ${a.held ? "held" : "not held"}, server ${show(a.then?.value)} → ${show(a.now?.value)}, carrier ${a.carrier}`,
    () => {
      if (
        a.effect &&
        !expected &&
        (a.what === "overwrite" || (a.what === "cancel" && a.held))
      )
        return "ЗП-4"
      // `overwrite` покриває відмову, тож журнал не росте (§5.4); старий код
      // замінює лише на вільному ключі й на зайнятому відмовляє межею (ЗП-3).
      return !a.effect && a.made?.full() === true && a.made.busyAt
        ? "ЗП-3"
        : undefined
    }
  )
}
