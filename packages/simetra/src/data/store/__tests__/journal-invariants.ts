import { readResultFromWire } from "simetra/model"
import { DataError } from "../../errors"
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
  pass: Tri,
  why: () => string,
  path?: () => JournalException | Unknown | undefined,
  /**
   * The cell of the action table (§5.12) the judgement proves: given only for
   * an action the current code can offer (`retry`, `cancel`, `dismiss`).
   */
  cell?: ActionCell
) => void

// ── Неспостережні факти (§5.11, Н-1…Н-5) ──

/**
 * A cause of an unobservable fact of the model (spec §5.11 «Неспостережні
 * факти оракула журналу»), a closed list: Н-1 — a repeated answer «no row» in
 * a `removed` episode; Н-2 — a list answer of several keys without the key;
 * Н-3 — a key no view shows; Н-4 — the confirming re-read waits in a full
 * read limiter; Н-5 — a purge of a pair or a rights pass erases queues by
 * the scope the store held at the start of the attempt.
 */
export type ErasureCause = "Н-1" | "Н-2" | "Н-3" | "Н-5"
export type HoldCause = "Н-4"
export type UnknownCause = ErasureCause | HoldCause
export const UNKNOWN_CAUSES: readonly UnknownCause[] = [
  "Н-1",
  "Н-2",
  "Н-3",
  "Н-4",
  "Н-5",
]

/**
 * A judgement the judge cannot make: a fact it rests on is unknown. The
 * verdict counts it by (judge, cause); it never passes and never excuses.
 */
export interface Unknown {
  readonly unknown: UnknownCause
}
/** A three-valued fact: known true, known false, or unknown. */
export type Tri = boolean | Unknown

export const isUnknown = (t: unknown): t is Unknown =>
  typeof t === "object" && t !== null && "unknown" in t
const and = (...ts: Tri[]): Tri =>
  ts.includes(false) ? false : (ts.find(isUnknown) ?? true)
const or = (...ts: Tri[]): Tri =>
  ts.includes(true) ? true : (ts.find(isUnknown) ?? false)

/**
 * Whether the fields of a call were erased (§6.5): `erased` at the step of
 * an exact cause, `kept`, or `unknown` since the step of a cause of §5.11.
 * Every judge branches on the kind: a collapse to «erased or not» is the
 * guess this type removes.
 */
export type Erasure =
  | { readonly kind: "erased"; readonly step: number }
  | { readonly kind: "kept" }
  | {
      readonly kind: "unknown"
      readonly cause: ErasureCause
      /** The step of the cause: before it the fields were known kept. */
      readonly step: number
    }

/** Whether the key is held for a call (§7.1 «Черга ключа»): `held`, `free`, or `unknown` (Н-4). */
export type KeyHold =
  | { readonly kind: "held" }
  | { readonly kind: "free" }
  | { readonly kind: "unknown"; readonly cause: HoldCause }

const KEPT: Erasure = { kind: "kept" }
export const HELD: KeyHold = { kind: "held" }
export const FREE: KeyHold = { kind: "free" }

const heldTri = (h: KeyHold): Tri =>
  h.kind === "held" ? true : h.kind === "free" ? false : { unknown: h.cause }

/** The key held by any of the holds: `held` wins over `unknown`, `unknown` over `free`. */
export const anyHold = (holds: Iterable<KeyHold>): KeyHold => {
  let out: KeyHold = FREE
  for (const h of holds) {
    if (h.kind === "held") return h
    if (h.kind === "unknown") out = h
  }
  return out
}

/** Erased now. */
const erasedNow = (e: Erasure): Tri => {
  switch (e.kind) {
    case "erased":
      return true
    case "kept":
      return false
    case "unknown":
      return { unknown: e.cause }
  }
}

/** Erased before the step: an unknown erasure is at its cause's step or never. */
const erasedBefore = (e: Erasure, step: number): Tri => {
  switch (e.kind) {
    case "erased":
      return e.step < step
    case "kept":
      return false
    case "unknown":
      return e.step < step ? { unknown: e.cause } : false
  }
}

/** Erased at the step or after it. */
const erasedSince = (e: Erasure, step: number): Tri => {
  switch (e.kind) {
    case "erased":
      return e.step >= step
    case "kept":
      return false
    case "unknown":
      return e.step >= step ? { unknown: e.cause } : false
  }
}

/** What a fake read answered for keys: the keys it asked (a card by `id`, a list by keys) and the keys its rows hold. */
export interface KeyAnswer {
  readonly asked: readonly Key[]
  readonly found: readonly Key[]
}

/**
 * The classifier of erasure (§6.5, §5.11): the one place that decides
 * whether the fields of a call were erased. Adapters only hand it the facts
 * of a moment — a purge of the model (of a key or of a pair), the public
 * statuses of the calls, the rows the views show, the scopes of the keys on
 * the fake, and the fake's answers by key; it decides:
 *
 * - `erased` only from exact causes: a `purge`, a call of the queue
 *   (`queued` at the last moment) settled `failed` with
 *   `data.mutation-erased` (the core settles a queued call at the erasure
 *   itself; a call in flight settles later, so its settling dates nothing;
 *   the caller's own `cancel` gives `settled`), the first transition of the
 *   key's view into `removed`;
 * - `unknown` only from Н-1…Н-3: an answer «no row» while the key's episode
 *   `removed` already went on (the core erases again only when the answer
 *   passed the epoch gate), a list of several keys without the key (the core
 *   may erase without the view going `removed`), an answer «no row» for a key
 *   no view shows; Н-5: a purge of a pair (or a rights pass denying it)
 *   erases the queues whose attempt started in that scope by the store, so a
 *   call whose key could have had that scope since the call (the fake's
 *   scope of it was that one, or there was no row) is unknown;
 * - `kept` otherwise.
 *
 * A fact is sticky: an erasure stays at its step, and an unknown stays
 * unknown even when an exact cause follows (which of the two erased is not
 * known). Only calls in the journal at the moment are touched.
 */
export function erasureClassifier<R>(deps: {
  readonly calls: () => readonly R[]
  readonly keyOf: (call: R) => Key
  readonly inJournal: (call: R) => boolean
  readonly step: () => number
}) {
  const facts = new Map<R, Erasure>()
  /** The calls `queued` at the last moment. */
  const queued = new Set<R>()
  /** Whether the key's view showed it `removed` at the last moment. */
  const removedSeen = new Map<Key, boolean>()
  /** The scopes of each key at the last moment (`undefined` — not known). */
  const scopeNow = new Map<Key, readonly (string | undefined)[]>()
  /** The scopes the key of each call had on the fake since the call. */
  const scopesSince = new Map<R, Set<string | undefined>>()
  const scopesOf = (c: R) =>
    scopesSince.get(c) ?? new Set(scopeNow.get(deps.keyOf(c)) ?? [undefined])
  const erase = (key: Key, also: readonly R[] = []) => {
    for (const c of deps.calls())
      if (
        deps.keyOf(c) === key &&
        (deps.inJournal(c) || also.includes(c)) &&
        facts.get(c) === undefined
      )
        facts.set(c, { kind: "erased", step: deps.step() })
  }
  const unknown = (key: Key, cause: ErasureCause) => {
    for (const c of deps.calls())
      if (
        deps.keyOf(c) === key &&
        deps.inJournal(c) &&
        facts.get(c) === undefined
      )
        facts.set(c, { kind: "unknown", cause, step: deps.step() })
  }
  return {
    of: (call: R): Erasure => facts.get(call) ?? KEPT,
    /** The model purged the key (a purge of the key or of its pair the model knows). */
    purge: (key: Key) => erase(key),
    /**
     * The model purged a pair, or a rights pass denies it (Н-5): a call in
     * the journal whose key could have had the scope since the call is
     * unknown; the others stay kept (the self-test judges them).
     */
    purgeScope: (scope: string) => {
      for (const c of deps.calls()) {
        const seen = scopesOf(c)
        if (
          deps.inJournal(c) &&
          facts.get(c) === undefined &&
          (seen.has(scope) || seen.has(undefined))
        )
          facts.set(c, { kind: "unknown", cause: "Н-5", step: deps.step() })
      }
    },
    /**
     * The facts of a moment: the public status of each call, the rows of the
     * keys the views show (`undefined` — none), the fake's answers by key
     * since the last moment, and the scopes each key may have in the store
     * (`undefined` — not known; only a runner with pair purges gives them).
     */
    observe: (moment: {
      readonly statuses: ReadonlyMap<R, MutationStatus | undefined>
      readonly rows: ReadonlyMap<Key, RowView | undefined>
      readonly answers: readonly KeyAnswer[]
      readonly scopes?: ReadonlyMap<Key, readonly (string | undefined)[]>
    }) => {
      // Скоуп ключа від виклику: мить перед ним і кожна мить після.
      for (const c of deps.calls()) {
        const seen = scopesOf(c)
        const key = deps.keyOf(c)
        for (const scope of moment.scopes?.get(key) ?? []) seen.add(scope)
        scopesSince.set(c, seen)
      }
      for (const [key, scopes] of moment.scopes ?? []) scopeNow.set(key, scopes)
      const settled = [...moment.statuses]
        .filter(
          ([c, s]) =>
            queued.has(c) &&
            s?.state === "failed" &&
            s.error instanceof DataError &&
            s.error.code === "data.mutation-erased"
        )
        .map(([c]) => c)
      queued.clear()
      for (const [c, s] of moment.statuses)
        if (s?.state === "queued") queued.add(c)
      for (const c of settled) erase(deps.keyOf(c), settled)
      const was = new Map(removedSeen)
      for (const [key, row] of moment.rows) {
        const removed = row?.state === "removed"
        if (removed && was.get(key) !== true) erase(key)
        removedSeen.set(key, removed)
      }
      for (const a of moment.answers) {
        if (a.asked.length > 1) {
          for (const key of a.asked)
            if (!a.found.includes(key) && moment.rows.has(key))
              unknown(key, "Н-2")
          continue
        }
        const [key] = a.asked
        if (key === undefined || a.found.length > 0 || !moment.rows.has(key))
          continue
        const row = moment.rows.get(key)
        if (row === undefined) unknown(key, "Н-3")
        else if (row.state === "removed" && was.get(key) === true)
          unknown(key, "Н-1")
      }
    },
  }
}
export type ErasureClassifier<R> = ReturnType<typeof erasureClassifier<R>>

/** The keys a fake read answered: a card by `id` or a list by keys; `undefined` — another read or no answer yet. */
export const keyAnswer = (
  fake: Pick<FakeSource, "index">,
  r: FakeReadLog
): KeyAnswer | undefined => {
  if (r.response === undefined || r.query === undefined) return undefined
  if ("tabularSection" in r.query) return undefined
  const q = r.query as { id?: unknown }
  const asked = (q.id !== undefined ? [q.id] : keysOf(r.query)) as Key[]
  if (asked.length === 0) return undefined
  let result: ReturnType<typeof readResultFromWire>
  try {
    result = readResultFromWire(fake.index, r.query, r.response)
  } catch {
    return undefined
  }
  if (!("rows" in result)) return undefined
  const found = result.rows.flatMap((row) => {
    if ("ref" in row) return [row.ref as Key]
    const marked = r.known?.keys[(row as { known: number }).known]
    return marked === undefined ? [] : [marked as Key]
  })
  return { asked, found }
}

/**
 * The refusals (calls, the first subject of a judgement) a judge judged:
 * demanding at least once, and unknown — the unit of the bound of §5.11.
 */
export interface JudgedUnits {
  readonly demanding: Set<object>
  readonly unknown: Set<object>
}
export const emptyUnits = () =>
  Object.fromEntries(
    JUDGES.map((j) => [j, { demanding: new Set(), unknown: new Set() }])
  ) as Record<JudgeName, JudgedUnits>

/**
 * The bound of the unknown (§5.11) by the refusal: in a pinned run the
 * refusals a judge left only unknown are no more than the refusals it judged
 * demanding at least once. The lines of the judges over it; `except` — the
 * judges the bound does not hold for in this runner (named in its report).
 */
export function unknownOverBound(
  units: Readonly<Record<JudgeName, JudgedUnits>>,
  except: readonly JudgeName[] = []
): string[] {
  const out: string[] = []
  for (const judge of JUDGES) {
    if (except.includes(judge)) continue
    const { demanding, unknown } = units[judge]
    const only = [...unknown].filter((u) => !demanding.has(u)).length
    if (only > demanding.size)
      out.push(
        `${judge}: ${only} refusals only unknown over ${demanding.size} judged demanding`
      )
  }
  return out
}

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
  /** The key at the call: a call of it in flight or a read of it held; unknown — Н-4. */
  readonly busyAt: KeyHold
  /** Predecessors whose `cancel` took effect while this call waited (`queued`). */
  readonly recounted: ReadonlySet<JudgedCall>
  /** It joined the journal (not refused before it, not a local noop). */
  readonly accepted: () => boolean
  /** Refused `data.journal-full` before the journal. */
  readonly full: () => boolean
  readonly status: () => MutationStatus | undefined
  /** In the journal now: in flight, or a refusal with the journal's actions. */
  readonly inJournal: () => boolean
  /** Whether its fields were erased while it was in the journal: the classifier's fact. */
  readonly erased: () => Erasure
  /** Its last attempt settled with a refusal (the server's or a local one). */
  readonly refused: () => boolean
  /** What the server answered each `run` of its current attempt (`undefined` — not yet). */
  readonly attemptRuns: () => readonly (string | undefined)[]
}

/**
 * The confirming re-read of a refusal holds the key (§7.1 «Черга ключа»):
 * `held` — the fake holds a read of the key it received at log index `from`
 * (the refusal) or later; `unknown` (Н-4) — the read limiter is full and no
 * read of exactly that key (a card by `id`, a list of that key alone — the
 * form of the re-read) reached the fake since: the re-read may wait in the
 * limiter, which the fake does not see; `free` otherwise. One predicate for
 * both runners: the step В7 and the path of ЗП-3 (a busy key).
 */
export const keyReadHeld = (
  fake: Pick<FakeSource, "pending" | "log" | "inFlight">,
  key: Key,
  from: number
): KeyHold => {
  const keysIn = (query: FakeReadLog["query"]) => {
    const q = query as { id?: unknown } | undefined
    return q?.id !== undefined ? [q.id] : keysOf(query)
  }
  if (
    fake.pending.some(
      (r) => keysIn(r.query).includes(key) && fake.log.indexOf(r.log) >= from
    )
  )
    return HELD
  return fake.inFlight >= DEFAULT_CORE_LIMITS.readParallel &&
    !fake.log.slice(from).some((r) => {
      const keys = keysIn(r.query)
      return keys.length === 1 && keys[0] === key
    })
    ? { kind: "unknown", cause: "Н-4" }
    : FREE
}

/**
 * The key a fake read answered «no row» for — a card by `id`, or a list of
 * exactly that key; `undefined` — another read or not answered «no row».
 * The input of Ж1–Ж4 (`journal-oracle-deps.ts`), not of the judges: they
 * take erasure from `erasureClassifier`.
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
 * waited, and whose fields were not erased before the call. `Unknown` — the
 * nearest one's erasure before the call is unknown, so which is the carrier
 * is too.
 */
export const carrierAt = (
  call: JudgedCall,
  field: string
): JudgedCall | Unknown | undefined => {
  const candidates = [...call.before]
    .filter(
      ([p, at]) =>
        IN_FLIGHT.has(at.state) &&
        sameCell(p, call) &&
        Object.hasOwn(p.values, field) &&
        !call.recounted.has(p)
    )
    .map(([p]) => p)
    .sort((a, b) => b.seq - a.seq)
  for (const p of candidates) {
    const gone = erasedBefore(p.erased(), call.step)
    if (gone === false) return p
    if (gone !== true) return gone
  }
  return undefined
}

/** The label of a path over the carrier: `Unknown` passes through. */
const overCarrier = (
  carrier: JudgedCall | Unknown | undefined,
  matches: (carrier: JudgedCall) => boolean,
  label: JournalException
): JournalException | Unknown | undefined =>
  isUnknown(carrier)
    ? carrier
    : carrier !== undefined && matches(carrier)
      ? label
      : undefined

/**
 * «Що покрито» (§5.4): `newer` covers the refusal `older` — newer by call
 * order, the same action and line; an erased refusal by any newer call;
 * else every field of `older` is among the values of `newer`, and a refusal
 * with a base only by an `update` with a base. Unknown when only the
 * erasure of `older` would make it cover.
 */
export const covers = (newer: JudgedCall, older: JudgedCall): Tri => {
  if (newer.seq <= older.seq || newer.key !== older.key) return false
  return or(
    sameCell(newer, older) &&
      Object.keys(older.values).every((f) => Object.hasOwn(newer.values, f)) &&
      (older.base === undefined || newer.base !== undefined),
    erasedNow(older.erased())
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
      () =>
        overCarrier(
          carrierAt(call, f),
          (carrier) => same(expected, carrier.values[f]),
          "ЗП-1"
        )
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
          const cell = own.expected?.[f]
          return overCarrier(
            carrierAt(call, f),
            (carrier) =>
              same(carrier.values[f], prior) &&
              (call.method === "line" || same(cell, carrier.values[f])),
            "ЗП-1"
          )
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
      () =>
        call.method === "update"
          ? overCarrier(
              carrierAt(call, f),
              (carrier) => carrier.refused(),
              "ЗП-5"
            )
          : undefined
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
    const covering = calls
      .filter((m) => m.accepted())
      .map((m) => [m, covers(m, older)] as const)
      .filter(([, c]) => c !== false)
    const sure = covering.filter(([, c]) => c === true).map(([m]) => m)
    const maybe = covering.find(([, c]) => isUnknown(c))?.[1]
    const oldPath = (m: JudgedCall): Tri => {
      const at = m.before.get(older)
      return or(
        heldTri(m.busyAt),
        at === undefined || IN_FLIGHT.has(at.state),
        erasedSince(older.erased(), m.step)
      )
    }
    verdict(
      "І-поле",
      [older.subject, ...covering.map(([m]) => m.subject)],
      sure.length > 0 ? false : (maybe ?? true),
      () =>
        `call ${older.seq} (${older.status()?.state}) stays covered by ${sure.map((m) => m.seq).join(",")}`,
      () => {
        // Виклик, що, можливо, покриває, теж має пройти умову шляху.
        const path = and(
          ...covering.map(([m, c]) =>
            c === true ? oldPath(m) : or(oldPath(m), c)
          )
        )
        return path === true ? "ЗП-3" : path === false ? undefined : path
      }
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
  const refusals = [...call.before]
    .filter(([, at]) => REFUSAL.has(at.state) && at.inJournal)
    .map(([p]) => [p, covers(call, p)] as const)
  const covered = refusals.filter(([, c]) => c === true).map(([p]) => p)
  const maybe = refusals.find(([, c]) => isUnknown(c))
  if (covered.length === 0 && maybe === undefined) return
  verdict(
    "І-поле: виклик",
    [
      call.subject,
      ...refusals.filter(([, c]) => c !== false).map(([p]) => p.subject),
    ],
    covered.length > 0 ? false : (maybe![1] as Unknown),
    () =>
      `call ${call.seq}: data.journal-full while it covers ${covered.map((p) => p.seq).join(",")}`,
    () => {
      const busy = heldTri(call.busyAt)
      return busy === true ? "ЗП-3" : busy === false ? undefined : busy
    }
  )
}

// ── Таблиця дій (§5.12) і «одна поверхня» (Б3) ──

type ActionName = "retry" | "cancel" | "dismiss" | "overwrite"

/**
 * The cells of the action table (§5.12): kind of mutation × state × whether
 * `server` is known. `server` tells the actions apart only for a one-field
 * header `update` with a base; for the other kinds `conflict` is one cell.
 * `markDeletion` and `perform` are kinds of the core runner (`perform` judges
 * as an `update`): the journal runner has neither.
 */
export const ACTION_CELLS = [
  "one-field failed",
  "one-field conflict, server known",
  "one-field conflict, no server",
  "one-field unknown",
  "one-field erased",
  "update failed",
  "update conflict",
  "update unknown",
  "update erased",
  "line failed",
  "line conflict",
  "line unknown",
  "line erased",
] as const
export type ActionCell = (typeof ACTION_CELLS)[number]

const cellOf = (
  c: JudgedCall,
  state: JudgedState,
  erased: boolean,
  server: { readonly value: unknown } | undefined
): ActionCell => {
  const kind =
    c.method === "line" ? "line" : oneFieldBased(c) ? "one-field" : "update"
  const column = erased
    ? "erased"
    : state === "conflict" && kind === "one-field"
      ? server === undefined
        ? "conflict, no server"
        : "conflict, server known"
      : state
  return `${kind} ${column}` as ActionCell
}

/** `server` (§5.3): the field of the row the view shows; none — not shown. */
export const serverOf = (row: RowView | undefined, field: string) =>
  row === undefined ||
  row.state === "removed" ||
  row.hidden === true ||
  !Object.hasOwn(row.values, field)
    ? undefined
    : { value: row.values[field] }

const ACTIONS: readonly ActionName[] = [
  "retry",
  "cancel",
  "dismiss",
  "overwrite",
]

/**
 * The action table (§5.12) after a step, for each refusal held in the
 * journal: each action — `retry`, `cancel`, `dismiss`, `overwrite` — is
 * offered exactly when the cell of its kind, state and `server` names it, a
 * judgement per action. Old code (ЗП-4) excuses only the actions its row
 * names: the missing `overwrite` of a one-field mutation with a base; the
 * missing `dismiss` and the extra `cancel` of an erased refusal. The other
 * actions of the cell are judged demanding.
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
    const known = erasedNow(c.erased())
    // Стирання невідоме — жодна дія клітинки не судиться: одне «невідомо» на відмову.
    if (isUnknown(known)) {
      verdict("таблиця дій", [c.subject], known, () => `call ${c.seq}`)
      continue
    }
    const erased = known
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
    const unjudgedRetry =
      row === undefined && status.state === "failed" && !erased
    // `overwrite` статус не пропонує: у нинішньому коді його немає (ЗП-4).
    const has = (a: ActionName) => a !== "overwrite" && status[a] !== undefined
    const cell = cellOf(c, status.state, erased, server)
    for (const a of ACTIONS) {
      if (a === "retry" && unjudgedRetry) continue
      const wanted = want.has(a)
      const offered = has(a)
      verdict(
        "таблиця дій",
        [c.subject],
        wanted === offered,
        () =>
          `call ${c.seq} ${status.state}${erased ? " erased" : ""}: ${a} ${offered ? "offered" : "not offered"}, the table ${wanted ? "names" : "does not name"} it`,
        () => {
          // Рядок ЗП-4 називає лише ці дії; решта дій клітинки — вимогливо.
          if (a === "overwrite" && wanted && !offered) return "ЗП-4"
          if (erased && a === "dismiss" && wanted && !offered) return "ЗП-4"
          if (erased && a === "cancel" && !wanted && offered) return "ЗП-4"
          return undefined
        },
        // Клітинку гейту зараховує лише дія, яку нинішній код може дати:
        // `overwrite` статус не пропонує ніколи (до #813), тож його судження
        // стало-істинне й клітинки не доводить.
        a === "overwrite" ? undefined : cell
      )
    }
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
      if (a.effect || a.made?.full() !== true) return undefined
      const busy = heldTri(a.made.busyAt)
      return busy === true ? "ЗП-3" : busy === false ? undefined : busy
    }
  )
}
