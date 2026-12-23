import type { Key } from "../types"
import { REREAD_TIMEOUT_MS } from "../writer"
import { setsReread, type Reread } from "./journal-facts"
import { isNoop } from "./journal-base"
import { rereadOf } from "./journal-model"
import { rereadDeps } from "./journal-oracle-deps"
import { JOURNAL_MAX } from "./journal-oracle-keys"
import {
  type ActionSnapshot,
  type CallRecord,
  type HeldRun,
  type JournalFacts,
} from "./journal-oracle-runner"
import type { Act } from "./journal-oracle-steps"
import { isValued } from "./core-support"

/*
 * Кроки моделі журналу (спека #810 §5.8, §5.14) на їхніх суб'єктах: кожен
 * предикат — над записами моделі й публічними фактами в мить стимулу, а не
 * над випуском кроку. Він мітить суб'єкт кроку (виклик чи подію дії), а
 * лічильник кроку рахує судження оракула над міченими суб'єктами,
 * а не сам стимул.
 */

// ── Лічильники стимулів ──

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
  "В22.base",
] as const
export type SubStimulus = (typeof SUB_STIMULI)[number]

/** A step or its variant (§5.8, §5.14). */
export type StepTag = Stimulus | SubStimulus
/**
 * Marks the subject of a step — a call, or an action event — with the step:
 * every judgement on that subject counts for the step.
 */
export type Tag = (subject: object, step: StepTag) => void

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

/** The confirming re-read the last server refusal of each call sets. */
const rereads = new WeakMap<CallRecord, Reread>()
/** The index in `runs` of each call where its last `retry` began. */
const retriedAt = new WeakMap<CallRecord, number>()

/**
 * Whether the confirming re-read of the refusal of `c` holds the key (`client-write.md`
 * «Черга ключа запису й доказ бази»): `rereadOf`, the rule of Ж4.
 */
export const heldReread = (facts: JournalFacts, c: CallRecord) =>
  rereadOf(rereadDeps(facts), { key: c.key, reread: rereads.get(c) })

/**
 * В18 «заміна `unknown` попередника»: попередник `unknown`, а наступник В18,
 * чию клітинку він міг дати, ще летить (`queued`, `pending`).
 */
const unknownWithLiveSuccessor = (facts: JournalFacts, pred: CallRecord) =>
  facts.statusOf(pred)?.state === "unknown" &&
  (followed.get(pred) ?? []).some(
    (f) => f.kind === "В18" && IN_FLIGHT.has(facts.statusOf(f.by)?.state ?? "")
  )

export function countCall(facts: JournalFacts, made: CallRecord, tag: Tag) {
  const before = [...made.before]
  const live = before.filter(([, s]) => IN_FLIGHT.has(s)).map(([c]) => c)
  const refused = before
    .filter(([c, s]) => REFUSED.has(s) && facts.inJournal(c))
    .map(([c]) => c)
  // `noop` не правка: крок для нього один — попередник з іншим значенням.
  if (isNoop({ values: made.values, base: made.baseValues })) {
    if (
      Object.entries(made.given ?? {}).some(([f, value]) =>
        live.some((c) => carries(c, f) && !same(c.values[f], value))
      )
    )
      tag(made, "В19")
    return
  }
  const erased = erasedNoBase.get(facts)?.get(made.key)
  if (erased !== undefined && erased.size >= 2) tag(made, "А2")
  if (made.method === "line") {
    const pred = [...live, ...refused].find(
      (c) =>
        c.method === "line" &&
        c.line === made.line &&
        Object.keys(made.values).some((f) => Object.hasOwn(c.values, f))
    )
    if (pred !== undefined) {
      tag(made, "В21")
      follow(pred, "В21", made)
    }
    return
  }
  if (!oneField(made)) return
  const field = fieldOf(made)
  const base = made.baseValues![field]
  const fieldRefusals = refused.filter(
    (c) => oneField(c) && fieldOf(c) === field
  )
  const settled = fieldRefusals.filter(
    (c) => facts.statusOf(c)?.state !== "unknown"
  )
  if (settled.length > 0) {
    // Мітить лише відоме: `unsure` не дає ні В6, ні В7.reread.
    const holds = settled.map((c) => heldReread(facts, c))
    const reread = holds.includes("pending")
    if (live.length === 0 && !reread) {
      if (!holds.includes("unsure")) tag(made, "В6")
    } else {
      tag(made, "В7")
      tag(made, live.length > 0 ? "В7.inflight" : "В7.reread")
    }
  }
  if (fieldRefusals.some((c) => facts.statusOf(c)?.state === "unknown")) {
    tag(made, "В17")
    // Заміна `unknown` попередника клітинки наступника не змінює: судиться
    // наступник, що ще летить.
    for (const c of fieldRefusals)
      if (unknownWithLiveSuccessor(facts, c))
        for (const f of followed.get(c) ?? [])
          if (f.kind === "В18") tag(f.by, "В18.unknown")
  }
  if (made.journalAt >= JOURNAL_MAX) {
    if (made.method === "overwrite") {
      tag(made, "В14")
      tag(made, "В14.overwrite")
    } else if (fieldRefusals.length > 0) {
      tag(made, "В14")
      tag(made, "В14.write")
    }
  }
  if (made.method === "repeat") tag(made, "В13")
  if (
    refused.some(
      (c) =>
        (c.method === "fields" || c.method === "command") && carries(c, field)
    )
  )
    tag(made, "В16")
  const carriers = live.filter((c) => carries(c, field))
  for (const pred of carriers) follow(pred, "В22", made)
  if (carriers.some((c) => !same(c.values[field], base))) {
    tag(made, "В18")
    for (const pred of carriers) follow(pred, "В18", made)
  }
}

/** After each step: the transitions of public statuses into a refusal. */
export function countStatuses(facts: JournalFacts, tag: Tag) {
  for (const c of facts.calls) {
    // Осіле перечитування запам'ятовують на своєму кроці: пізніше читання
    // того самого ключа — вже чуже.
    heldReread(facts, c)
    const state = facts.statusOf(c)?.state
    const was = counted.get(c)
    counted.set(c, state)
    // В22: новіша правка поля, зроблена, поки він летів, ще в журналі. Покрита
    // правка з базою виходить на самому осіданні: її статус — уже `settled`.
    const outcome = c.runs.at(-1)?.outcome
    const settledRefused =
      state === "settled" &&
      IN_FLIGHT.has(was ?? "") &&
      outcome !== undefined &&
      outcome !== "ok"
    const refusedIn =
      state !== was &&
      state !== undefined &&
      REFUSED.has(state) &&
      facts.inJournal(c)
    if (
      (settledRefused || refusedIn) &&
      followed
        .get(c)
        ?.some(
          (f) => f.kind === "В22" && f.by.seq > c.seq && facts.inJournal(f.by)
        )
    )
      tag(c, "В22")
    if (state === was || state === undefined || !REFUSED.has(state)) continue
    if (!facts.inJournal(c)) continue
    if (!oneField(c)) continue
    // Відмова поля `failed` — відповідь сервера на `run` спроби, що дійшла
    // (`not_applied`), а не локальна відмова старту (утримане перечитування,
    // межа часу) і не загублена відповідь.
    const answeredFailed = c.runs.some(
      (r) =>
        r.outcome !== undefined &&
        r.outcome !== "ok" &&
        r.outcome !== "command.conflict" &&
        r.lost !== true
    )
    if (state === "failed" && answeredFailed)
      tag(c, facts.beforeWrite ? "В2" : "В1")
    if (state === "unknown") tag(c, "В5")
    if (state === "conflict") {
      const attempt = c.attempts.length
      // Спроби без `run` — передперевірка; з `run` — CAS сервера.
      const ran = c.runs.some((r) => r.outcome === "command.conflict")
      if (attempt > 0) tag(c, ran ? "В4" : "В3")
    }
  }
}

export function countRunArrived(facts: JournalFacts, run: HeldRun, tag: Tag) {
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
  if (p !== undefined && facts.statusOf(p)?.state === "conflict") {
    tag(m, "А1")
    tag(p, "А1")
  }
}

export function countAnswer(facts: JournalFacts, run: HeldRun, tag: Tag) {
  // Мить відмови сервера, до перечитування підтвердження, яке вона ставить.
  const { call, outcome } = run
  if (call !== undefined && outcome !== undefined) {
    const { now } = rereadDeps(facts)
    // Лише `run` нинішньої спроби: повтор версійного шляху — другий у ній.
    if (
      setsReread(
        outcome,
        call.baseValues !== undefined,
        call.runs.slice(retriedAt.get(call) ?? 0).map((r) => ({
          answer: r.outcome,
          reason: r.reason,
        }))
      )
    )
      rereads.set(call, {
        from: facts.fake.log.length,
        until: now() + REREAD_TIMEOUT_MS,
        owned: facts.rowOf(call.key) !== undefined,
        closed: false,
      })
  }
  // Лише відмова `stale-client`, а не гілка рядка, якого вже немає.
  if (
    run.outcome === "command.stale-client" &&
    run.call !== undefined &&
    oneField(run.call)
  )
    tag(run.call, "А3")
}

export function countAct(
  facts: JournalFacts,
  snap: ActionSnapshot,
  what: Act,
  event: object,
  tag: Tag
) {
  const c = snap.call
  const current = facts.statusOf(c)
  if (what === "retry" && current?.id === snap.status.id && current.retry)
    retriedAt.set(c, c.runs.length)
  const field = c.method === "line" ? undefined : Object.keys(c.values)[0]
  const rowNow = facts.rowOf(c.key)
  const serverOf = (row: ActionSnapshot["row"]) =>
    row === undefined ||
    !isValued(row) ||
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
      if (f.kind === "В18") tag(f.by, "В18.cancel")
      if (f.kind === "В21") tag(f.by, "В21.cancel")
    }
  if (what === "dismiss" && unknownWithLiveSuccessor(facts, c))
    for (const f of followed.get(c) ?? [])
      if (f.kind === "В18") tag(f.by, "В18.unknown")
  if (!oneField(c)) return
  // `overwrite` раннера пише лише з `conflict` знімка й відомим `server`;
  // інакше дії немає, і стимулу теж.
  if (
    what === "overwrite" &&
    (snap.status.state !== "conflict" || then === undefined)
  )
    return
  if (what === "retry") tag(event, "В8")
  if (what === "cancel") tag(event, "В9")
  if (what === "dismiss") tag(event, "В10")
  if (what === "overwrite" && fresh) tag(event, "В11")
  if (what !== "dismiss" && !fresh) {
    tag(event, "В12")
    if (current?.id !== snap.status.id || current.state === "settled")
      tag(event, "В12.attempt")
    if (!same(then?.value, now?.value) || !!then !== !!now)
      tag(event, "В12.server")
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
      tag(event, "В12.replaced")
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
    tag(event, "В12")
    tag(event, "В12.inflight")
  }
  if (
    what === "cancel" &&
    snap.status.state === "conflict" &&
    then === undefined
  ) {
    tag(event, "В20")
    tag(event, now === undefined ? "В20.none" : "В20.now")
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
  ) {
    // Вимогливе судження В23 — І-поле над старшою відмовою: її не покриває
    // новіша мутація без бази.
    tag(event, "В23")
    tag(c, "В23")
  }
}

export function countErase(
  facts: JournalFacts,
  k: Key,
  how: "purge" | "removed",
  tag: Tag
) {
  const refusals = facts.calls.filter(
    (c) => c.key === k && refusedNow(facts, c)
  )
  for (const c of refusals.filter(oneField)) {
    tag(c, "В15")
    tag(c, how === "purge" ? "В15.purge" : "В15.removed")
  }
  const noBase = refusals.filter((c) => c.method === "command")
  if (how === "purge" && noBase.length >= 2) {
    for (const c of noBase) tag(c, "А2")
    const byKey = erasedNoBase.get(facts) ?? new Map<Key, Set<string>>()
    erasedNoBase.set(facts, byKey)
    byKey.set(k, new Set(noBase.flatMap((c) => Object.keys(c.values))))
  }
}
