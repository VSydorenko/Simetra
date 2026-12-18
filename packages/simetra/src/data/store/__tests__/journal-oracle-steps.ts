import fc from "fast-check"
import type { Key, Values } from "../types"
import { keysOf } from "./core-support"
import {
  FIELDS,
  JOURNAL_MAX,
  LINE_FIELDS,
  LINE_VALUES,
  VALUES,
  type ActionSnapshot,
  type CallRecord,
  type Field,
  type HeldRun,
  type JournalFacts,
  type JournalHooks,
  type LineField,
} from "./journal-oracle-runner"

/*
 * Кроки моделі журналу (спека #810 §5.8 «Кроки моделі журналу», §5.14):
 * генератор кроків, спрямовані сценарії кожного В і А (як `QUEUE_SCENARIOS`)
 * і лічильники стимулів. Лічильники тимчасові: задача 2 Б0 #864 замінює їх
 * лічильниками суджень (Р-864-4). Кожен лічильник — предикат над записами
 * моделі й публічними фактами в мить стимулу, а не над випуском кроку.
 */

/** How the model's server answers a held `run`. */
export type AnswerHow =
  | "ok"
  /** `command.internal`: the state `failed`. */
  | "failed"
  /** A foreign write of the run's fields first: the fake's CAS refuses. */
  | "conflict"
  /** `command.unavailable` before the commit: `unknown`, nothing written. */
  | "unavailable"
  /** The fake commits, then `command.unavailable`: `unknown`, written. */
  | "committed"
  /** The kernel hash turns foreign, `command.stale-client`. */
  | "stale"

/** An action of the model as a caller (Р-864-2). */
export type Act = "retry" | "cancel" | "dismiss" | "overwrite"

export type Step =
  | {
      t: "field"
      k: number
      field: Field
      value: unknown
      /**
       * `shown` — the value the view shows; `seen` — the value at the last
       * `look`; `value` — the value itself (a revert); `same` — the shown
       * value as both the value and the base.
       */
      base: "shown" | "seen" | "value" | "same"
    }
  | { t: "fields"; k: number; values: Values }
  | { t: "command"; k: number; values: Values; version: "shown" | "first" }
  | { t: "line"; line: number; field: LineField; value: unknown }
  /** The last call refused `data.journal-full`, again with its value and base. */
  | { t: "repeat" }
  | { t: "answer"; pick: number; how: AnswerHow }
  | { t: "foreign"; k: number; field: Field; value: unknown }
  | { t: "foreignLine"; line: number; field: LineField; value: unknown }
  | { t: "look"; k: number }
  | { t: "refresh" }
  | { t: "holdReads"; on: boolean }
  /** Mounts or releases a card of K3: the key gets a row and an owner. */
  | { t: "mount"; on: boolean }
  | { t: "tick" }
  /**
   * An action on the call `back` places from the newest, taken from its
   * newest (`now`) or oldest (`old`) snapshot that offers it.
   */
  | {
      t: "act"
      back: number
      act: Act
      from: "now" | "old"
      source: "status" | "row"
    }
  /** Every run `ok`, reads delivered, refusals dropped: a clean journal. */
  | { t: "drain" }
  | { t: "purge"; k: number }
  | { t: "remove"; k: number }

// ── Лічильники стимулів (тимчасові, Р-864-4) ──

export const STIMULI = [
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
  "В16",
  "В17",
  "В18",
  "В19",
  "В20",
  "В21",
  "В22",
  "В23",
  "А1",
  "А2",
  "А3",
] as const
export type Stimulus = (typeof STIMULI)[number]

/** The variants of В7, В12, В15, В18, В20, В21 the spec names one by one. */
export const SUB_STIMULI = [
  "В7.reread",
  "В14.write",
  "В14.overwrite",
  "В7.inflight",
  "В12.attempt",
  "В12.server",
  "В12.replaced",
  "В12.inflight",
  "В15.purge",
  "В15.removed",
  "В18.cancel",
  "В18.unknown",
  "В20.none",
  "В20.now",
  "В21.cancel",
] as const
export type SubStimulus = (typeof SUB_STIMULI)[number]

export const journalStimuli = Object.fromEntries(
  [...STIMULI, ...SUB_STIMULI].map((s) => [s, 0])
) as Record<Stimulus | SubStimulus, number>

export function resetJournalStimuli() {
  for (const s of [...STIMULI, ...SUB_STIMULI]) journalStimuli[s] = 0
}

const REFUSED: ReadonlySet<string> = new Set(["failed", "conflict", "unknown"])
const IN_FLIGHT: ReadonlySet<string> = new Set(["queued", "pending"])

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** A one-field `update` with `baseValues` (an autosave write, §5.3). */
export const oneField = (c: CallRecord) =>
  c.method !== "line" &&
  c.method !== "fields" &&
  c.method !== "command" &&
  c.baseValues !== undefined &&
  Object.keys(c.values).length === 1
const fieldOf = (c: CallRecord) => Object.keys(c.values)[0]!
const carries = (c: CallRecord, field: string) =>
  c.method !== "line" && Object.hasOwn(c.values, field)
/** A refusal of the journal: its user has not acted (not `failed` with `dismiss` only). */
const refusedNow = (facts: JournalFacts, c: CallRecord) => {
  const s = facts.statusOf(c)
  return s !== undefined && REFUSED.has(s.state) && facts.inJournal(c)
}

/** Successors of a predecessor in flight: В18, В21, В22 follow the predecessor. */
const followed = new WeakMap<
  CallRecord,
  { readonly kind: "В18" | "В21" | "В22"; readonly by: CallRecord }[]
>()
const follow = (
  pred: CallRecord,
  kind: "В18" | "В21" | "В22",
  by: CallRecord
) => followed.set(pred, [...(followed.get(pred) ?? []), { kind, by }])
/** The state each call had at the last count: a transition counts once. */
const counted = new WeakMap<CallRecord, string | undefined>()
/** No-base refusals a purge erased, by key: А2. */
const erasedNoBase = new WeakMap<JournalFacts, Map<Key, Set<string>>>()

/** The read log length when the server last refused a `run` of each call. */
const refusedAt = new WeakMap<CallRecord, number>()

/**
 * A read of the key the model holds that the fake received after the refusal
 * of `c`: the confirming re-read of that refusal holds the key (§7.1 «Черга
 * ключа»).
 */
const heldReread = (facts: JournalFacts, c: CallRecord) => {
  const from = refusedAt.get(c)
  if (from === undefined) return false
  return facts.fake.pending.some((r) => {
    const q = r.query as { id?: unknown } | undefined
    const byKey = q?.id === c.key || keysOf(r.query).some((k) => k === c.key)
    return byKey && facts.fake.log.indexOf(r.log) >= from
  })
}

/**
 * В18 «заміна `unknown` попередника»: попередник `unknown`, а наступник В18,
 * чию клітинку він міг дати, ще летить (`queued`, `pending`).
 */
const unknownWithLiveSuccessor = (facts: JournalFacts, pred: CallRecord) =>
  facts.statusOf(pred)?.state === "unknown" &&
  (followed.get(pred) ?? []).some(
    (f) => f.kind === "В18" && IN_FLIGHT.has(facts.statusOf(f.by)?.state ?? "")
  )

export function countCall(facts: JournalFacts, made: CallRecord) {
  const before = [...made.before]
  const live = before.filter(([, s]) => IN_FLIGHT.has(s)).map(([c]) => c)
  const refused = before
    .filter(([c, s]) => REFUSED.has(s) && facts.inJournal(c))
    .map(([c]) => c)
  const erased = erasedNoBase.get(facts)?.get(made.key)
  if (erased !== undefined && erased.size >= 2) journalStimuli["А2"]++
  if (made.method === "line") {
    const pred = [...live, ...refused].find(
      (c) =>
        c.method === "line" &&
        c.line === made.line &&
        Object.keys(made.values).some((f) => Object.hasOwn(c.values, f))
    )
    if (pred !== undefined) {
      journalStimuli["В21"]++
      follow(pred, "В21", made)
    }
    return
  }
  if (!oneField(made)) return
  const field = fieldOf(made)
  const base = made.baseValues![field]
  const value = made.values[field]
  const fieldRefusals = refused.filter(
    (c) => oneField(c) && fieldOf(c) === field
  )
  const settled = fieldRefusals.filter(
    (c) => facts.statusOf(c)?.state !== "unknown"
  )
  if (settled.length > 0) {
    const reread = settled.some((c) => heldReread(facts, c))
    if (live.length === 0 && !reread) journalStimuli["В6"]++
    else {
      journalStimuli["В7"]++
      journalStimuli[live.length > 0 ? "В7.inflight" : "В7.reread"]++
    }
  }
  if (fieldRefusals.some((c) => facts.statusOf(c)?.state === "unknown")) {
    journalStimuli["В17"]++
    if (fieldRefusals.some((c) => unknownWithLiveSuccessor(facts, c)))
      journalStimuli["В18.unknown"]++
  }
  if (made.journalAt >= JOURNAL_MAX) {
    if (made.method === "overwrite") {
      journalStimuli["В14"]++
      journalStimuli["В14.overwrite"]++
    } else if (fieldRefusals.length > 0) {
      journalStimuli["В14"]++
      journalStimuli["В14.write"]++
    }
  }
  if (made.method === "repeat") journalStimuli["В13"]++
  if (
    refused.some(
      (c) =>
        (c.method === "fields" || c.method === "command") && carries(c, field)
    )
  )
    journalStimuli["В16"]++
  const carriers = live.filter((c) => carries(c, field))
  for (const pred of carriers) follow(pred, "В22", made)
  if (carriers.some((c) => !same(c.values[field], base))) {
    journalStimuli["В18"]++
    for (const pred of carriers) follow(pred, "В18", made)
  }
  if (same(value, base) && carriers.some((c) => !same(c.values[field], value)))
    journalStimuli["В19"]++
}

/** After each step: the transitions of public statuses into a refusal. */
export function countStatuses(facts: JournalFacts) {
  for (const c of facts.calls) {
    const state = facts.statusOf(c)?.state
    const was = counted.get(c)
    counted.set(c, state)
    if (state === was || state === undefined || !REFUSED.has(state)) continue
    if (!facts.inJournal(c)) continue
    // В22: новіша правка поля, зроблена, поки він летів, ще в журналі.
    if (
      followed
        .get(c)
        ?.some(
          (f) => f.kind === "В22" && f.by.seq > c.seq && facts.inJournal(f.by)
        )
    )
      journalStimuli["В22"]++
    if (!oneField(c)) continue
    // Відмова поля `failed` — відповідь сервера на `run` спроби, а не
    // локальна відмова старту (утримане перечитування, межа часу).
    const answeredFailed = c.runs.some(
      (r) =>
        r.outcome !== undefined &&
        r.outcome !== "ok" &&
        r.outcome !== "command.conflict" &&
        r.outcome !== "command.unavailable"
    )
    if (state === "failed" && answeredFailed)
      journalStimuli[facts.beforeWrite ? "В2" : "В1"]++
    if (state === "unknown") journalStimuli["В5"]++
    if (state === "conflict") {
      const attempt = c.attempts.length
      // Спроби без `run` — передперевірка; з `run` — CAS сервера.
      const ran = c.runs.some((r) => r.outcome === "command.conflict")
      if (attempt > 0) journalStimuli[ran ? "В4" : "В3"]++
    }
  }
}

export function countRunArrived(facts: JournalFacts, run: HeldRun) {
  const m = run.call
  if (m?.method !== "command") return
  // А1: мутація без бази в черзі за живим (у мить її виклику) попередником
  // з базою, що осів відмовою.
  const p = [...m.before].find(
    ([c, state]) =>
      IN_FLIGHT.has(state) &&
      c.baseValues !== undefined &&
      Object.keys(m.values).some((f) => carries(c, f)) &&
      refusedNow(facts, c)
  )?.[0]
  if (p !== undefined && facts.statusOf(p)?.state === "conflict")
    journalStimuli["А1"]++
}

export function countAnswer(facts: JournalFacts, run: HeldRun) {
  // Мить відмови сервера, до перечитування підтвердження, яке вона ставить.
  if (run.call !== undefined && run.outcome !== "ok")
    refusedAt.set(run.call, facts.fake.log.length)
  // Лише відмова `stale-client`, а не гілка рядка, якого вже немає.
  if (
    run.outcome === "command.stale-client" &&
    run.call !== undefined &&
    oneField(run.call)
  )
    journalStimuli["А3"]++
}

export function countAct(facts: JournalFacts, snap: ActionSnapshot, what: Act) {
  const c = snap.call
  const current = facts.statusOf(c)
  const field = c.method === "line" ? undefined : Object.keys(c.values)[0]
  const rowNow = facts.rowOf(c.key)
  const serverOf = (row: ActionSnapshot["row"]) =>
    row === undefined ||
    row.state === "removed" ||
    row.hidden === true ||
    field === undefined ||
    !Object.hasOwn(row.values, field)
      ? undefined
      : { value: row.values[field] }
  const then = serverOf(snap.row)
  const now = serverOf(rowNow)
  const fresh =
    current === snap.status && same(then?.value, now?.value) && !!then === !!now
  // `cancel` попередника, поки наступник ще летить (його клітинка — від
  // попередника чи від бази).
  if (what === "cancel")
    for (const f of followed.get(c) ?? []) {
      if (!IN_FLIGHT.has(facts.statusOf(f.by)?.state ?? "")) continue
      if (f.kind === "В18") journalStimuli["В18.cancel"]++
      if (f.kind === "В21") journalStimuli["В21.cancel"]++
    }
  if (what === "dismiss" && unknownWithLiveSuccessor(facts, c))
    journalStimuli["В18.unknown"]++
  if (!oneField(c)) return
  // `overwrite` раннера пише лише з `conflict` знімка й відомим `server`;
  // інакше дії немає, і стимулу теж.
  if (
    what === "overwrite" &&
    (snap.status.state !== "conflict" || then === undefined)
  )
    return
  if (what === "retry") journalStimuli["В8"]++
  if (what === "cancel") journalStimuli["В9"]++
  if (what === "dismiss") journalStimuli["В10"]++
  if (what === "overwrite" && fresh) journalStimuli["В11"]++
  if (what !== "dismiss" && !fresh) {
    journalStimuli["В12"]++
    if (current?.id !== snap.status.id || current.state === "settled")
      journalStimuli["В12.attempt"]++
    if (!same(then?.value, now?.value) || !!then !== !!now)
      journalStimuli["В12.server"]++
    if (
      facts.calls.some(
        (n) =>
          n.seq > c.seq &&
          oneField(n) &&
          n.key === c.key &&
          fieldOf(n) === field &&
          n.step > snap.step
      )
    )
      journalStimuli["В12.replaced"]++
  }
  if (
    what === "overwrite" &&
    facts.calls.some(
      (n) =>
        n.key === c.key &&
        (n.method === "fields" || n.method === "command") &&
        carries(n, field!) &&
        IN_FLIGHT.has(facts.statusOf(n)?.state ?? "")
    )
  ) {
    journalStimuli["В12"]++
    journalStimuli["В12.inflight"]++
  }
  if (
    what === "cancel" &&
    snap.status.state === "conflict" &&
    then === undefined
  ) {
    journalStimuli["В20"]++
    journalStimuli[now === undefined ? "В20.none" : "В20.now"]++
  }
  // В23: новіша мутація без бази, що несе поле, осіла відмовою.
  if (
    what === "overwrite" &&
    facts.calls.some(
      (n) =>
        n.seq > c.seq &&
        n.key === c.key &&
        n.baseValues === undefined &&
        carries(n, field!) &&
        refusedNow(facts, n)
    )
  )
    journalStimuli["В23"]++
}

export function countErase(
  facts: JournalFacts,
  k: Key,
  how: "purge" | "removed"
) {
  const refusals = facts.calls.filter(
    (c) => c.key === k && refusedNow(facts, c)
  )
  if (refusals.some(oneField)) {
    journalStimuli["В15"]++
    journalStimuli[how === "purge" ? "В15.purge" : "В15.removed"]++
  }
  const noBase = refusals.filter((c) => c.method === "command")
  if (how === "purge" && noBase.length >= 2) {
    const byKey = erasedNoBase.get(facts) ?? new Map<Key, Set<string>>()
    erasedNoBase.set(facts, byKey)
    byKey.set(k, new Set(noBase.flatMap((c) => Object.keys(c.values))))
  }
}

/** The stimulus counters as an observer of a run. */
export const stimulusHooks = (facts: JournalFacts): JournalHooks => ({
  call: (made) => countCall(facts, made),
  arrive: (run) => countRunArrived(facts, run),
  answered: (run) => countAnswer(facts, run),
  act: (snap, what) => countAct(facts, snap, what),
  erase: (k, how) => countErase(facts, k, how),
  step: () => countStatuses(facts),
})

// ── Генератор ──

const anyField = fc.constantFrom<Field>(...FIELDS)
const valueOf = (field: Field) => fc.constantFrom(...VALUES[field])
const anyKey = fc.nat(2)
const anyHow = fc.constantFrom<AnswerHow>(
  "ok",
  "ok",
  "ok",
  "failed",
  "conflict",
  "conflict",
  "unavailable",
  "committed"
)

const fieldStep: fc.Arbitrary<Step> = fc
  .tuple(
    anyKey,
    anyField,
    fc.constantFrom<"shown" | "seen" | "value" | "same">(
      "shown",
      "shown",
      "shown",
      "seen",
      "value",
      "same"
    )
  )
  .chain(([k, field, base]) =>
    valueOf(field).map((value): Step => ({ t: "field", k, field, value, base }))
  )

const lineStep: fc.Arbitrary<Step> = fc
  .tuple(fc.nat(1), fc.constantFrom<LineField>(...LINE_FIELDS))
  .chain(([line, field]) =>
    fc
      .constantFrom(...LINE_VALUES[field])
      .map((value): Step => ({ t: "line", line, field, value }))
  )

/** The steps of a run before its tail: none erases a key or marks the object stale. */
export const JOURNAL_ENTRIES: fc.WeightedArbitrary<Step>[] = [
  { weight: 10, arbitrary: fieldStep },
  {
    weight: 2,
    arbitrary: fc
      .tuple(anyKey, valueOf("title"), valueOf("notes"))
      .map(([k, title, notes]): Step => ({
        t: "fields",
        k,
        values: { title, notes },
      })),
  },
  {
    weight: 2,
    arbitrary: fc
      .tuple(
        anyKey,
        anyField,
        fc.constantFrom<"shown" | "first">("shown", "first")
      )
      .chain(([k, field, version]) =>
        valueOf(field).map((value): Step => ({
          t: "command",
          k,
          values: { [field]: value },
          version,
        }))
      ),
  },
  { weight: 3, arbitrary: lineStep },
  { weight: 1, arbitrary: fc.constant<Step>({ t: "repeat" }) },
  {
    weight: 12,
    arbitrary: fc
      .tuple(fc.nat(3), anyHow)
      .map(([pick, how]): Step => ({ t: "answer", pick, how })),
  },
  {
    weight: 3,
    arbitrary: fc
      .tuple(anyKey, anyField)
      .chain(([k, field]) =>
        valueOf(field).map((value): Step => ({ t: "foreign", k, field, value }))
      ),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.nat(1), fc.constantFrom<LineField>(...LINE_FIELDS))
      .chain(([line, field]) =>
        fc
          .constantFrom(...LINE_VALUES[field])
          .map((value): Step => ({ t: "foreignLine", line, field, value }))
      ),
  },
  { weight: 2, arbitrary: anyKey.map((k): Step => ({ t: "look", k })) },
  { weight: 2, arbitrary: fc.constant<Step>({ t: "refresh" }) },
  {
    weight: 2,
    arbitrary: fc.boolean().map((on): Step => ({ t: "holdReads", on })),
  },
  {
    weight: 1,
    arbitrary: fc.boolean().map((on): Step => ({ t: "mount", on })),
  },
  { weight: 2, arbitrary: fc.constant<Step>({ t: "tick" }) },
  {
    weight: 8,
    arbitrary: fc
      .tuple(
        fc.nat(3),
        fc.constantFrom<Act>("retry", "cancel", "dismiss", "overwrite"),
        fc.constantFrom<"now" | "old">("now", "now", "old"),
        fc.constantFrom<"status" | "row">("status", "row")
      )
      .map(([back, act, from, source]): Step => ({
        t: "act",
        back,
        act,
        from,
        source,
      })),
  },
  { weight: 1, arbitrary: fc.constant<Step>({ t: "drain" }) },
]

export const JOURNAL_STEP: fc.Arbitrary<Step> = fc.oneof(...JOURNAL_ENTRIES)

// ── Спрямовані сценарії: кожен В і А (як `QUEUE_SCENARIOS`) ──

const drain: Step = { t: "drain" }
const f = (
  field: Field,
  value: unknown,
  base: "shown" | "seen" | "value" | "same" = "shown",
  k = 0
): Step => ({ t: "field", k, field, value, base })
const ans = (how: AnswerHow, pick = 0): Step => ({ t: "answer", pick, how })
const act = (
  what: Act,
  back = 0,
  from: "now" | "old" = "now",
  source: "status" | "row" = "status"
): Step => ({ t: "act", back, act: what, from, source })
const tick: Step = { t: "tick" }
/** A clean journal and a known title of K1: `a`. */
const reset: Step[] = [drain, f("title", "a"), ans("ok"), drain]

/** The directed scenarios that leave the key and the object usable. */
export const SCENARIOS: Readonly<Record<string, readonly Step[]>> = {
  // В1, В2 (шлях — прапорець `beforeWrite` прогону).
  failed: [drain, f("title", "b"), ans("failed")],
  // В3: база, яку викликач бачив до чужого запису.
  preCheck: [
    drain,
    { t: "look", k: 0 },
    { t: "foreign", k: 0, field: "title", value: "c" },
    { t: "refresh" },
    f("title", "b", "seen"),
  ],
  // В4.
  cas: [drain, f("title", "b"), ans("conflict")],
  // В5.
  unknown: [drain, f("title", "b"), ans("unavailable")],
  // В6.
  overFree: [drain, f("title", "b"), ans("failed"), tick, f("title", "c")],
  // В7: ключ тримає перечитування підтвердження цієї відмови.
  overReread: [
    drain,
    { t: "holdReads", on: true },
    f("title", "b"),
    ans("conflict"),
    f("title", "c"),
    { t: "holdReads", on: false },
    ans("ok"),
  ],
  // В7: ключ тримає мутація в польоті.
  overInflight: [
    drain,
    f("title", "b"),
    ans("failed"),
    tick,
    f("notes", "y"),
    f("title", "c"),
    ans("ok"),
    ans("ok"),
  ],
  // В8.
  retry: [drain, f("title", "b"), ans("failed"), act("retry"), ans("ok")],
  // В9.
  cancel: [drain, f("title", "b"), ans("failed"), act("cancel")],
  // В10.
  dismiss: [drain, f("title", "b"), ans("unavailable"), act("dismiss")],
  // В11.
  overwrite: [
    drain,
    f("title", "b"),
    ans("conflict"),
    act("overwrite"),
    ans("ok"),
  ],
  // В12: інша спроба.
  staleAttempt: [
    drain,
    f("title", "b"),
    ans("failed"),
    act("retry"),
    ans("failed"),
    act("retry", 0, "old"),
  ],
  // В12: змінений `server`.
  staleServer: [
    drain,
    f("title", "b"),
    ans("conflict"),
    { t: "foreign", k: 0, field: "title", value: "c" },
    { t: "refresh" },
    act("overwrite", 0, "old"),
    act("cancel", 1, "old"),
  ],
  // В12: відмову замінила новіша правка поля.
  staleReplaced: [
    drain,
    f("title", "b"),
    ans("conflict"),
    tick,
    f("title", "c"),
    act("overwrite", 1, "old"),
  ],
  // В12: `overwrite`, поки летить `retry` старшої мутації з кількома полями
  // (команда без бази: її `retry` не звіряє клітинок і летить).
  overwriteInflight: [
    drain,
    {
      t: "command",
      k: 0,
      values: { title: "b", notes: "y" },
      version: "shown",
    },
    ans("failed"),
    tick,
    f("title", "c"),
    ans("conflict"),
    tick,
    act("retry", 1),
    act("overwrite", 0),
    ans("ok"),
    ans("ok"),
  ],
  // В13.
  journalFull: [
    drain,
    f("title", "b"),
    f("notes", "y"),
    { t: "command", k: 1, values: { title: "c" }, version: "shown" },
    f("notes", "x", "shown", 2),
    ans("ok"),
    { t: "repeat" },
  ],
  // В14.
  fullOver: [
    drain,
    f("title", "b"),
    ans("failed"),
    tick,
    f("notes", "y"),
    { t: "command", k: 1, values: { title: "c" }, version: "shown" },
    f("title", "c"),
  ],
  // В14: `overwrite` за повного журналу (відмова K1 і дві живі мутації
  // інших ключів).
  fullOverwrite: [
    drain,
    f("title", "b"),
    ans("conflict"),
    tick,
    { t: "command", k: 1, values: { title: "c" }, version: "shown" },
    { t: "command", k: 2, values: { title: "c" }, version: "shown" },
    act("overwrite", 2),
  ],
  // В16.
  manyFields: [
    drain,
    { t: "fields", k: 0, values: { title: "b", notes: "y" } },
    ans("failed"),
    tick,
    f("title", "c"),
  ],
  // В17.
  overUnknown: [
    drain,
    f("title", "b"),
    ans("unavailable"),
    tick,
    f("title", "c"),
  ],
  // В18: база ≠ значенню попередника в польоті; `cancel` попередника.
  baseCancel: [
    drain,
    { t: "holdReads", on: true },
    f("title", "b"),
    f("title", "c"),
    ans("failed"),
    act("cancel", 1),
    { t: "holdReads", on: false },
    ans("ok"),
  ],
  // В18: попередник `unknown`, його знімає новіший запис чи `dismiss`.
  // Перечитування підтвердження утримане: наступник чекає в черзі, поки
  // попередника `unknown` знімають записом поля чи `dismiss`.
  baseUnknown: [
    drain,
    { t: "holdReads", on: true },
    f("title", "b"),
    f("title", "c"),
    ans("unavailable"),
    f("title", "a"),
    act("dismiss", 2),
    { t: "holdReads", on: false },
    ans("ok"),
  ],
  // В19.
  equalBase: [drain, f("title", "b"), f("title", null, "same")],
  // В20: `cancel` у `conflict` без `server` (ключ без власника: рядка немає).
  noServer: [
    drain,
    { t: "mount", on: false },
    f("title", "b", "shown", 2),
    ans("conflict"),
    act("cancel"),
  ],
  // В20: знімок без `server`, а тепер рядок його показує.
  serverAppears: [
    drain,
    { t: "mount", on: false },
    f("title", "b", "shown", 2),
    ans("conflict"),
    { t: "mount", on: true },
    act("cancel", 0, "old"),
    { t: "mount", on: false },
  ],
  // В21.
  lineBase: [
    drain,
    { t: "line", line: 0, field: "qty", value: 3 },
    { t: "holdReads", on: true },
    { t: "line", line: 0, field: "qty", value: 2 },
    ans("failed"),
    act("cancel", 1),
    { t: "holdReads", on: false },
    ans("ok"),
  ],
  // В22.
  settlesAfter: [drain, f("title", "b"), f("title", "c"), ans("failed")],
  // В23.
  noBaseNewer: [
    drain,
    f("title", "b"),
    ans("conflict"),
    tick,
    { t: "command", k: 0, values: { title: "c" }, version: "shown" },
    ans("failed"),
    act("overwrite", 1, "old"),
  ],
  // А1: чужий запис того самого значення, що несе P.
  ownAgainst: [
    ...reset,
    f("title", "b"),
    { t: "command", k: 0, values: { title: "c" }, version: "shown" },
    { t: "foreign", k: 0, field: "title", value: "b" },
    ans("ok"),
    tick,
    ans("ok"),
  ],
}

/**
 * The stimuli each directed scenario gives on its own (over both paths): the
 * generator mixes them into random steps, and the pinned run counts them there.
 */
export const SCENARIO_STIMULI: Readonly<
  Record<string, readonly (Stimulus | SubStimulus)[]>
> = {
  failed: ["В1", "В2"],
  preCheck: ["В3"],
  cas: ["В4"],
  unknown: ["В5"],
  overFree: ["В6"],
  overReread: ["В7", "В7.reread"],
  overInflight: ["В7", "В7.inflight"],
  retry: ["В8"],
  cancel: ["В9"],
  dismiss: ["В10"],
  overwrite: ["В11"],
  staleAttempt: ["В12", "В12.attempt"],
  staleServer: ["В12", "В12.server"],
  staleReplaced: ["В12", "В12.replaced"],
  overwriteInflight: ["В12", "В12.inflight"],
  journalFull: ["В13"],
  fullOver: ["В14", "В14.write"],
  fullOverwrite: ["В14", "В14.overwrite"],
  manyFields: ["В16"],
  overUnknown: ["В17"],
  baseCancel: ["В18", "В18.cancel"],
  baseUnknown: ["В18", "В18.unknown"],
  equalBase: ["В19"],
  noServer: ["В20", "В20.none"],
  serverAppears: ["В20", "В20.now"],
  lineBase: ["В21", "В21.cancel"],
  settlesAfter: ["В22"],
  noBaseNewer: ["В23"],
  ownAgainst: ["А1"],
  purge: ["В15", "В15.purge"],
  removed: ["В15", "В15.removed"],
  purgeTwo: ["А2"],
  staleClient: ["А3"],
}

/** The scenarios that erase a key or mark the object stale: only as a tail. */
export const TAIL_SCENARIOS: Readonly<Record<string, readonly Step[]>> = {
  // В15.
  purge: [drain, f("title", "b"), ans("failed"), { t: "purge", k: 0 }],
  removed: [drain, f("title", "b"), ans("failed"), { t: "remove", k: 0 }],
  // А2.
  purgeTwo: [
    drain,
    { t: "command", k: 0, values: { title: "b" }, version: "shown" },
    ans("failed"),
    tick,
    { t: "command", k: 0, values: { notes: "y" }, version: "shown" },
    ans("failed"),
    { t: "purge", k: 0 },
    { t: "command", k: 0, values: { title: "c" }, version: "shown" },
  ],
  // А3.
  staleClient: [drain, f("title", "b"), ans("stale")],
}

export const SCENARIO_STEPS: fc.Arbitrary<Step[]> = fc.constantFrom(
  ...Object.values(SCENARIOS).map((s) => [...s])
)

/** A tail: a poisoning scenario, or random steps that may erase or mark stale. */
export const TAIL: fc.Arbitrary<Step[]> = fc.oneof(
  fc.constantFrom(...Object.values(TAIL_SCENARIOS).map((s) => [...s])),
  fc.array(
    fc.oneof(
      { weight: 4, arbitrary: JOURNAL_STEP },
      {
        weight: 1,
        arbitrary: fc
          .tuple(anyKey, fc.boolean())
          .map(([k, purge]): Step =>
            purge ? { t: "purge", k } : { t: "remove", k }
          ),
      },
      {
        weight: 1,
        arbitrary: fc
          .nat(3)
          .map((pick): Step => ({ t: "answer", pick, how: "stale" })),
      }
    ),
    { maxLength: 8 }
  )
)

/** The steps of one run: random steps and directed scenarios, then a tail. */
export const JOURNAL_STEPS: fc.Arbitrary<Step[]> = fc
  .tuple(
    fc.array(
      fc.oneof(
        { weight: 12, arbitrary: JOURNAL_STEP.map((s): Step[] => [s]) },
        { weight: 3, arbitrary: SCENARIO_STEPS }
      ),
      { minLength: 4, maxLength: 30, size: "max" }
    ),
    TAIL
  )
  .map(([groups, tail]) => [...groups.flat(), ...tail])
