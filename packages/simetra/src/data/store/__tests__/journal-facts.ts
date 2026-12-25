import { CommandFailure, readResultFromWire } from "simetra/model"
import { DataError } from "../../errors"
import type { FakeReadLog, FakeSource } from "../testing/fake-source"
import type { Key, MutationStatus, RowView } from "../types"
import { keysOf } from "./core-support"
import type { KeyRead } from "./journal-retry"

/*
 * Класифікатор фактів моделі для суддів журналу (спека #810 §5.11):
 * стирання полів виклику — три значення, «невідомо» лише з причин Н-1, Н-2,
 * Н-3, Н-5; межа «невідомо» за відмовами. Окремо від суддів
 * (`journal-invariants.ts`): обидва раннери передають сюди лише події.
 */

// ── Неспостережні факти (§5.11, Н-1, Н-2, Н-3, Н-5) ──

/**
 * A cause of an unobservable fact of the model (spec #810 §5.11 «Неспостережні
 * факти оракула журналу»), a closed list: Н-1 — a repeated answer «no row» in
 * a `removed` episode; Н-2 — a list answer of several keys without the key;
 * Н-3 — a key no view shows; Н-5 — a purge of a pair or a rights pass erases
 * queues by the scope the store held at the start of the attempt. Such an
 * erasure is judged by Ж3 and by `rights-replace.test.ts` («reaches every holder of the
 * pair»): that test is the guard of a lost right here, not a duplicate.
 */
export type UnknownCause = "Н-1" | "Н-2" | "Н-3" | "Н-5"
export const UNKNOWN_CAUSES: readonly UnknownCause[] = [
  "Н-1",
  "Н-2",
  "Н-3",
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
      readonly cause: UnknownCause
      /** The step of the cause: before it the fields were known kept. */
      readonly step: number
    }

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
 * one of the session. Межа оракула: це копія правила продукту, а не
 * незалежний суд, і випадкові прогони хиби в ньому не бачать; правило тримають
 * лише прямі тести `overlay-version-path.test.ts`.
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

/** The host status says the core erased the mutation, not that its runtime or session closed. */
export const isErasure = (s: MutationStatus | undefined) =>
  s?.state === "dropped" &&
  s.error instanceof DataError &&
  s.error.code === "data.mutation-erased"

/** What a fake read answered for keys: the keys it asked (a card by `id`, a list by keys) and the keys its rows hold. */
export interface KeyAnswer {
  readonly asked: readonly Key[]
  readonly found: readonly Key[]
  /** The session had left the epoch of the answer when it arrived (`answeredKeys`). */
  readonly abandoned?: boolean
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
 *   the caller's own `cancel` gives `settled`), a transition of the
 *   key's view into `removed` seen by two moments in a row;
 * - `unknown` only from Н-1…Н-3: an answer «no row» while the key's episode
 *   `removed` already went on (the core erases again only when the answer
 *   passed the epoch gate), a list of several keys without the key (the core
 *   may erase without the view going `removed`), an answer «no row» for a key
 *   no view shows, or its row shown `removed` with no view of it the moment
 *   before (Н-3); an absence read before a call and applied after it (Н-1
 *   too: the view waits for its `include` read, so an absence not seen applied
 *   stays open while the fake holds a read); Н-5: a purge of a pair
 *   (or a rights pass denying it) erases the queues whose attempt started in
 *   that scope by the store, so the whole queue of a key is unknown when one
 *   call of it could have had that scope since the call (the fake's scope of
 *   the key was that one, or there was no row);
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
  /** The calls in the journal at the last moment. */
  let stood = new Set<R>()
  /** Those of them out of it as refusals at this one: the erasure may have let a newer call cover them. */
  let left = new Set<R>()
  /** Whether the key's view showed it `removed` when a view last showed it. */
  const removedSeen = new Map<Key, boolean>()
  /** The keys a view showed not `removed` at the last moment. */
  let present = new Set<Key>()
  /** The answers «no row» of a key not seen applied, while the fake holds a read. */
  const openAbsence = new Map<Key, number>()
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
        (deps.inJournal(c) || left.has(c) || also.includes(c)) &&
        facts.get(c) === undefined
      )
        facts.set(c, { kind: "erased", step: deps.step() })
  }
  const unknown = (key: Key, cause: UnknownCause) => {
    for (const c of deps.calls())
      if (
        deps.keyOf(c) === key &&
        (deps.inJournal(c) || left.has(c)) &&
        facts.get(c) === undefined
      )
        facts.set(c, { kind: "unknown", cause, step: deps.step() })
  }
  return {
    of: (call: R): Erasure => facts.get(call) ?? KEPT,
    /** The model purged the key (a purge of the key or of its pair the model knows). */
    purge: (key: Key) => erase(key),
    /**
     * The model purged a pair, or a rights pass denies it (Н-5): the queue of
     * a key one of whose calls could have had the scope since the call is
     * unknown whole, as the core erases it; the other keys stay kept (the
     * self-test judges them).
     */
    purgeScope: (scope: string) => {
      const hit = new Set<Key>()
      for (const c of deps.calls()) {
        const seen = scopesOf(c)
        const stands = deps.inJournal(c) || left.has(c)
        if (stands && (seen.has(scope) || seen.has(undefined)))
          hit.add(deps.keyOf(c))
      }
      for (const key of hit) unknown(key, "Н-5")
    },
    /**
     * The facts of a moment: the public status of each call, the rows of the
     * keys the views show (`undefined` — none), the fake's answers by key
     * since the last moment, whether the fake still holds a read, and the
     * scopes each key may have in the store (`undefined` — not known; only a
     * runner with pair purges gives them).
     */
    observe: (moment: {
      readonly statuses: ReadonlyMap<R, MutationStatus | undefined>
      readonly rows: ReadonlyMap<Key, RowView | undefined>
      readonly answers: readonly KeyAnswer[]
      readonly readsInFlight: boolean
      readonly scopes?: ReadonlyMap<Key, readonly (string | undefined)[]>
    }) => {
      left = new Set(
        [...moment.statuses]
          .filter(
            ([c, s]) =>
              stood.has(c) && s?.state === "settled" && s.result?.ok === false
          )
          .map(([c]) => c)
      )
      stood = new Set(deps.calls().filter(deps.inJournal))
      // Скоуп ключа від виклику: мить перед ним і кожна мить після.
      for (const c of deps.calls()) {
        const seen = scopesOf(c)
        const key = deps.keyOf(c)
        for (const scope of moment.scopes?.get(key) ?? []) seen.add(scope)
        scopesSince.set(c, seen)
      }
      for (const [key, scopes] of moment.scopes ?? []) scopeNow.set(key, scopes)
      const settled = [...moment.statuses]
        .filter(([c, s]) => queued.has(c) && isErasure(s))
        .map(([c]) => c)
      queued.clear()
      for (const [c, s] of moment.statuses)
        if (s?.state === "queued") queued.add(c)
      for (const c of settled) erase(deps.keyOf(c), settled)
      const was = new Map(removedSeen)
      const entered = new Set<Key>()
      for (const [key, row] of moment.rows) {
        const removed = row?.state === "removed"
        // Перехід датують лише дві сусідні миті. Рядок, показаний уже
        // `removed`, видалено будь-коли без вигляду, хоч би й до правки.
        if (removed && present.has(key)) {
          erase(key)
          entered.add(key)
        } else if (removed && was.get(key) !== true) unknown(key, "Н-3")
        // Ключ, якого жоден вигляд не показує, епізоду не закінчує: той самий
        // `removed`, показаний знову, — не новий перехід.
        if (row !== undefined) removedSeen.set(key, removed)
      }
      present = new Set(
        [...moment.rows]
          .filter(([, row]) => row !== undefined && row.state !== "removed")
          .map(([key]) => key)
      )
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
      // Стирання датує застосування відсутності, а не доставка. Публічно видно
      // лише перехід у `removed` — застосування однієї з них; решта може
      // лягти будь-коли, доки фейк тримає читання, тож виклик над `removed`
      // за цей час — «невідомо». Після відповідей миті: їхня причина точніша.
      for (const key of openAbsence.keys())
        if (moment.rows.get(key)?.state === "removed") unknown(key, "Н-1")
      for (const key of moment.answers.flatMap(absentKeys))
        openAbsence.set(key, (openAbsence.get(key) ?? 0) + 1)
      for (const [key, count] of openAbsence) {
        const left = entered.has(key) ? count - 1 : count
        if (moment.readsInFlight && left > 0) openAbsence.set(key, left)
        else openAbsence.delete(key)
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

/** The keys an answer says have no row. */
const absentKeys = (a: KeyAnswer): Key[] =>
  a.asked.filter((key) => !a.found.includes(key))

/**
 * The answers of the fake by keys since the last call, in the order they left
 * it: a read answered out of turn does not hold back the later ones. Every
 * reader takes its own function. `held` narrows an answer, as it leaves the
 * fake, to the keys it holds for. The epochs of the answers alone tell the
 * abandoned one, as the session orders them: a non-empty epoch other than the
 * current is a switch, unless an earlier switch left it.
 *
 * Limit: the listener hears `null` for a `run` answered under
 * `fake.epoch === null`, while the core gets the epoch of the primary that
 * `core-model.ts` puts in later. An epoch the core first took from such a
 * `run` is missed here, so the order of two epochs may come out reversed: an
 * answer of the current one reads as abandoned, or the other way round.
 */
export const answeredKeys = (
  fake: Pick<FakeSource, "index" | "onAnswer">,
  held: (key: Key) => boolean = () => true
): (() => KeyAnswer[]) => {
  let out: KeyAnswer[] = []
  let current: string | null = null
  const left = new Set<string>()
  fake.onAnswer(({ epoch, reads }) => {
    const abandoned = epoch !== null && left.has(epoch)
    if (epoch !== null && epoch !== current && !abandoned) {
      if (current !== null) left.add(current)
      current = epoch
    }
    for (const r of reads) {
      const a = keyAnswer(fake, r)
      if (a !== undefined)
        out.push({ ...a, asked: a.asked.filter(held), abandoned })
    }
  })
  return () => {
    const taken = out
    out = []
    return taken
  }
}

// ── Подія → ключі, чиї черги стерто ──

/** The write model the erasures go to (Ж1–Ж4). */
interface ErasedQueues {
  readonly eraseKeys: (keys: Iterable<Key>) => void
  readonly eraseScope: (scope: string | null) => void
  /** `noRow` — крок приніс відповідь, у якій рядка ключа немає. */
  readonly mayErase: (key: Key, noRow: boolean) => void
  readonly removedSlot: (key: Key) => void
}

/**
 * Which event erased the queue of which key (field-refusal spec §5.11), one
 * derivation for Ж1–Ж4 of both runners and the classifier; the unit is the
 * key queue. The causes: a purge of keys; a purge of a pair or a rights pass;
 * the slot going `removed`; an answer «no row» the core applied (`applies`, an
 * epoch not abandoned) that found the slot stored and took it away. Two facts stay with the core's
 * journal (`mayErase`): a repeated answer «no row» of a `removed` slot, and a
 * slot gone with an answer the core did not apply. A slot gone without an
 * answer erases nothing.
 *
 * The slots are core state, so only Ж1–Ж4 hear them: the classifier gets the
 * purges and reads the rest from the public facts (`observe`).
 */
export function queueErasures(deps: {
  readonly fake: Pick<FakeSource, "index" | "onAnswer">
  /** The stored slots of the task keys. */
  readonly slots: () => {
    keys(): Iterable<Key>
    get(key: Key): { readonly removed?: unknown } | undefined
  }
  /**
   * Whether the core applies row answers now: it takes none for a stale object
   * and none past the discard bound of the session. An answer it did not apply
   * is no evidence, like one of an abandoned epoch.
   */
  readonly applies: () => boolean
  readonly queues: ErasedQueues
  readonly classifier?:
    | {
        readonly purge: (keys: readonly Key[]) => void
        readonly purgeScope: (scope: string) => void
      }
    | undefined
}) {
  const { queues, classifier } = deps
  // Відповідь на ключ, чийого слота вже немає (вигляд відпущено до неї), нічого
  // не прибирає й не стирає: свідок — лише та, що застала слот.
  const answered = answeredKeys(
    deps.fake,
    (key) => deps.slots().get(key) !== undefined
  )
  /** The slots of the last check, and whether each was `removed`. */
  let before = new Map<Key, boolean>()
  // Межа: підтвердження прав зі знятим винятком кореня (`core.ts`) запускає
  // прохід без `onRightsReplaced`, тож цієї події раннер не бачить. Стирання
  // там дало б червоне Ж3, а не тиху зелень. Так само відповідь «рядка немає»,
  // яку ядро застосувало на пізнішій перевірці, разом зі зникненням слота:
  // `check` спожив її раніше, коли слот ще стояв, тож червоне Ж3 там хибне,
  // а вади воно не ховає.
  return {
    purge: (keys: readonly Key[]) => {
      queues.eraseKeys(keys)
      classifier?.purge(keys)
    },
    /** `stored` — the scopes the store held before the purge or the pass. */
    purgePair: (
      scope: string,
      stored: Iterable<readonly [Key, string | null | undefined]>
    ) => {
      classifier?.purgeScope(scope)
      queues.eraseScope(scope)
      queues.eraseKeys(
        [...stored].filter(([, at]) => at === scope).map(([key]) => key)
      )
    },
    /** The slots of a check, before Ж3 judges it. */
    check: () => {
      const slots = deps.slots()
      const now = new Map(
        [...slots.keys()].map((k) => [k, slots.get(k)?.removed !== undefined])
      )
      const absent = new Map<Key, "erased" | "unapplied">()
      const applies = deps.applies()
      for (const a of answered())
        for (const key of absentKeys(a))
          if (applies && a.abandoned !== true) absent.set(key, "erased")
          else if (!absent.has(key)) absent.set(key, "unapplied")
      for (const [key, removed] of now) {
        if (!removed) continue
        if (before.get(key) !== true) queues.eraseKeys([key])
        queues.mayErase(key, absent.get(key) === "erased")
        queues.removedSlot(key)
      }
      // Ключ без власника слота `removed` не тримає: перехід і зникнення
      // вкладаються в один крок, і свідок стирання — лише відповідь.
      for (const key of before.keys()) {
        if (now.has(key)) continue
        if (absent.get(key) === "erased") queues.eraseKeys([key])
        else if (absent.has(key)) queues.mayErase(key, false)
      }
      before = now
    },
  }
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

/**
 * The confirming re-read after a refusal the server answered (`client-write.md`
 * «Черга ключа запису й доказ бази», «Спроба й write-back»): the core re-reads the key by key — one key, card or
 * list form, through the read limiter — and holds the key until that read
 * settles or `REREAD_TIMEOUT_MS` passes; a key without an owner it does not
 * re-read. The model answers every read itself, so it sees that read.
 */
export interface Reread {
  /** The length of the fake read log at the refusal: the re-read comes after. */
  readonly from: number
  /** The model clock of its limit. */
  readonly until: number
  /** A subscribed view showed the key at the refusal: the core re-reads it. */
  readonly owned: boolean
  /** It settled (answered, timed out, or never sent): the key is free of it. */
  closed: boolean
}

/** Коди, після яких ядро ставить перечитування підтвердження. */
const REREAD_CODES: ReadonlySet<string> = new Set([
  "command.conflict",
  "command.unavailable",
  "command.forbidden",
  "command.internal",
  // У моделі цей код дає лише межа часу запису: доля невідома, ключ
  // перечитується. Відмову `timeout` самого сервера модель не грає.
  "command.timeout",
])

/**
 * A refusal its server answered sets the confirming re-read (`client-write.md`
 * «Черга ключа запису й доказ бази»): `conflict`, `unavailable`, `forbidden`,
 * `internal` — but not the first `run` of the version path, whose own re-read
 * comes before the settle.
 */
export const setsReread = (
  code: string,
  based: boolean,
  runs: readonly { readonly answer?: string; readonly reason?: string }[]
) =>
  REREAD_CODES.has(code) &&
  runs.length > 0 &&
  !(
    based &&
    runs.length === 1 &&
    runs[0]!.answer === "command.conflict" &&
    runs[0]!.reason === "version"
  )

/** The judgements of Ж4 over a re-read, by the reader: a call, a start, a call that waits. `unsure` is not demanding. */
export const emptyRereads = () => {
  const none = () => ({ closed: 0, pending: 0, unsure: 0 })
  return { call: none(), start: none(), wait: none() }
}

/**
 * The answers of Ж4 over a re-read a pinned run never gave: a call and a
 * start on a key the re-read left, a call and a waiting one on a key it holds.
 * A start on a held key and a wait on a free one are violations.
 */
export const silentRereads = (r: ReturnType<typeof emptyRereads>) =>
  Object.entries({
    "call closed": r.call.closed,
    "call pending": r.call.pending,
    "start closed": r.start.closed,
    "wait pending": r.wait.pending,
  })
    .filter(([, count]) => count === 0)
    .map(([answer]) => answer)

/** Counts one judgement over the attempts of a key while the limit of a re-read of it has not passed. */
export const countReread = (
  into: ReturnType<typeof emptyRereads>["call"],
  own: readonly { readonly reread?: Reread }[],
  states: readonly ("closed" | "pending" | "unsure")[],
  now: number
) => {
  if (!own.some(({ reread }) => reread !== undefined && now < reread.until))
    return
  if (states.includes("pending")) into.pending++
  else if (states.includes("unsure")) into.unsure++
  else into.closed++
}

/**
 * The reads of the fake by one key of the object — a card by `id`, or a list of
 * exactly that key — from a log index on, and whether each got its answer or
 * refusal.
 */
export const keyReadsOf = (
  fake: Pick<FakeSource, "log">,
  ref: { readonly kind: string; readonly name: string },
  key: Key,
  from: number
): readonly KeyRead[] =>
  fake.log.slice(from).flatMap((entry) => {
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
      q.id === key ||
      (q.where?.op === "in" &&
        Array.isArray(value) &&
        value.length === 1 &&
        value[0] === key)
    return byKey
      ? [
          {
            // Відповідь одна на запит: готова частина ядру ще не видна, поки
            // інша частина того самого запиту чекає. Обрив запиту частини
            // відмовою не є.
            answered:
              entry.answered !== undefined ||
              (entry.error !== undefined &&
                !(entry.error instanceof CommandFailure)),
            ...(entry.response === undefined || entry.answered === undefined
              ? {}
              : { answer: entry.answered }),
          },
        ]
      : []
  })
