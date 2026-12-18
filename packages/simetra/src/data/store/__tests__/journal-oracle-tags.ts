import type { Key } from "../types"
import { keysOf } from "./core-support"
import {
  JOURNAL_MAX,
  type ActionSnapshot,
  type CallRecord,
  type HeldRun,
  type JournalFacts,
  type JournalHooks,
} from "./journal-oracle-runner"
import type { Act } from "./journal-oracle-steps"

/*
 * Лічильники кроків моделі журналу (спека #810 §5.8, §5.14): кожен — предикат
 * над записами моделі й публічними фактами в мить стимулу, а не над випуском
 * кроку. Перенесено з `journal-oracle-steps.ts` без змін.
 */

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
