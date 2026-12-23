import { readResultFromWire } from "simetra/model"
import { DataError } from "../../errors"
import type { FakeReadLog, FakeSource } from "../testing/fake-source"
import { REREAD_TIMEOUT_MS } from "../writer"
import {
  DEFAULT_CORE_LIMITS,
  type Key,
  type MutationStatus,
  type RowView,
} from "../types"
import { keysOf } from "./core-support"

/*
 * Класифікатор фактів моделі для суддів журналу (спека #810 §5.11):
 * стирання полів виклику й перечитування, що тримає ключ, — три значення,
 * «невідомо» лише з причин Н-1…Н-5; межа «невідомо» за відмовами. Окремо від
 * суддів (`journal-invariants.ts`): обидва раннери передають сюди лише події.
 */

// ── Неспостережні факти (§5.11, Н-1…Н-5) ──

/**
 * A cause of an unobservable fact of the model (spec #810 §5.11 «Неспостережні
 * факти оракула журналу»), a closed list: Н-1 — a repeated answer «no row» in
 * a `removed` episode; Н-2 — a list answer of several keys without the key;
 * Н-3 — a key no view shows; Н-4 — the confirming re-read waits in a full
 * read limiter; Н-5 — a purge of a pair or a rights pass erases queues by
 * the scope the store held at the start of the attempt. Such an erasure is
 * judged by Ж3 and by `rights-replace.test.ts` («reaches every holder of the
 * pair»): that test is the guard of a lost right here, not a duplicate.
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
export const and = (...ts: Tri[]): Tri =>
  ts.includes(false) ? false : (ts.find(isUnknown) ?? true)
export const or = (...ts: Tri[]): Tri =>
  ts.includes(true) ? true : (ts.find(isUnknown) ?? false)
export const not = (t: Tri): Tri => (isUnknown(t) ? t : !t)

/**
 * Whether the fields of a call were erased (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»): `erased` at the step of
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

/** Whether the key is held for a call (`client-write.md` «Черга ключа запису й доказ бази»): `held`, `free`, or `unknown` (Н-4). */
export type KeyHold =
  | { readonly kind: "held" }
  | { readonly kind: "free" }
  | { readonly kind: "unknown"; readonly cause: HoldCause }

export const KEPT: Erasure = { kind: "kept" }

/** What the write model reads from a store slot. */
export interface StoredSlot {
  readonly scope: string | null
  readonly version: number
  readonly versionEpoch: string | null
}

/**
 * The epoch of a call without `versionEpoch` (`client-write.md` «Версія
 * спроби»): the one of the stored row whose version the call names, else the
 * one of the session.
 */
export const callEpochOf = (
  now: {
    readonly stored: (key: Key) => StoredSlot | undefined
    readonly epoch: () => string | null
  },
  call: { readonly key: Key; readonly expectedVersion: number }
): string | null => {
  const slot = now.stored(call.key)
  return (
    (slot?.version === call.expectedVersion ? slot.versionEpoch : null) ??
    now.epoch()
  )
}
export const HELD: KeyHold = { kind: "held" }
export const FREE: KeyHold = { kind: "free" }

export const heldTri = (h: KeyHold): Tri =>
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
export const erasedNow = (e: Erasure): Tri => {
  switch (e.kind) {
    case "erased":
      return true
    case "kept":
      return false
    case "unknown":
      return { unknown: e.cause }
  }
}

/** Erased at the step or after it. */
export const erasedSince = (e: Erasure, step: number): Tri => {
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
 * The classifier of erasure (`client-data.md` «Стани рядка й правило стабільності»; спека #810 §5.11): the one place that decides
 * whether the fields of a call were erased. Adapters only hand it the facts
 * of a moment — a purge of the model (of a key or of a pair), the public
 * statuses of the calls, the rows the views show, the scopes of the keys on
 * the fake, and the fake's answers by key; it decides:
 *
 * - `erased` only from exact causes: a `purge`, a call of the queue
 *   (`queued` at the last moment) settled `dropped` with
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
            s?.state === "dropped" &&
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
export const emptyUnits = <J extends string>(judges: readonly J[]) =>
  Object.fromEntries(
    judges.map((j) => [j, { demanding: new Set(), unknown: new Set() }])
  ) as Record<J, JudgedUnits>

/**
 * The bound of the unknown (§5.11) by the refusal: in a pinned run the
 * refusals a judge left only unknown are no more than the refusals it judged
 * demanding at least once. The lines of the judges over it; `except` — the
 * judges the bound does not hold for in this runner (named in its report).
 */
export function unknownOverBound<J extends string>(
  units: Readonly<Record<J, JudgedUnits>>,
  except: readonly J[] = []
): string[] {
  const out: string[] = []
  for (const judge of Object.keys(units) as J[]) {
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

/** The moment the server refused a `run`: the fake's read log length and the model's clock (ms). */
export interface RefusedAt {
  readonly from: number
  readonly at: number
}

/**
 * The confirming re-read of a refusal holds the key (`client-write.md` «Черга ключа запису й доказ бази»):
 * `free` once `REREAD_TIMEOUT_MS` passed since the refusal — the core
 * releases the key at that deadline, though the fake may still hold the read;
 * before it, `held` — the fake holds a read of the key it received at log
 * index `from` (the refusal) or later; `unknown` (Н-4) — the read limiter is
 * full and no read of exactly that key (a card by `id`, a list of that key
 * alone — the form of the re-read) reached the fake since: the re-read may
 * wait in the limiter, which the fake does not see; `free` otherwise. One
 * predicate for both runners: the step В7 and the path of ЗП-3 (a busy key).
 */
export const keyReadHeld = (
  fake: Pick<FakeSource, "pending" | "log" | "inFlight">,
  key: Key,
  { from, at }: RefusedAt,
  now: number
): KeyHold => {
  // Строк перечитування ядро рахує від відмови; після нього ключ вільний.
  if (now - at >= REREAD_TIMEOUT_MS) return FREE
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
