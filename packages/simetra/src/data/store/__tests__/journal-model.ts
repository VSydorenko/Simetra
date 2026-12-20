import {
  operationFromWire,
  type CatalogIndex,
  type CommandError,
  type Operation,
} from "simetra/model"
import { DataError } from "../../errors"
import type { JournalInspection } from "../overlay"
import type { ServerPort } from "../source"
import { statusSourceOf } from "../mutation-status"
import type {
  Key,
  Mutation,
  MutationResult,
  MutationStatus,
  RowView,
  ServerRow,
  Values,
} from "../types"
import { REREAD_TIMEOUT_MS } from "../writer"
import { isValued, same, type AnyMutationStatus } from "./core-support"
import { judgedRetry, judgedState, retryAfterApplied } from "./write-fate-judge"

/*
 * Модель запису ядра: власний журнал викликів моделі й спроб, які вони дали.
 * `core-model.ts` лише проганяє кроки, викликає API ядра й передає сюди факти
 * (виклик, `run`, відповідь сервера, `settled`, дію користувача); очікуване
 * модуль бере зі своїх записів і тексту спеки, а діагностику ядра лише судить.
 * Чергу ключа веде лише профіль запису (`WRITE_ENTRIES` у `core-model-steps.ts`).
 * `run` прив'язується до виклику за дією, об'єктом і ключем, доки `mutationId`
 * не йде на дроті (#111).
 *
 * Оракули:
 * - Ж1: `ok` лише від сервера;
 * - Ж2: `run` несе кожне дане поле (клітинки й версія спроби з `baseValues`
 *   звіряються з рядком фейка на цій версії);
 * - Ж3: жодної загубленої правки (кожен виклик — рівно в одному стані, який
 *   бачить хост);
 * - Ж4: межа журналу, порядок і поступ черги ключа.
 *
 * О1–О4 і права на закріпленому сиді профілю запису судить `core-model.ts`.
 */

/** One attempt of a mutation as the model tracks it. */
export interface ModelAttempt {
  id: string
  /** The key; an own `create` learns it from its first `run`. */
  key: Key
  /**
   * The stored scope of the key at the start; `undefined` — no row. In the
   * write profile — at the arrival of its first `run`: a queued attempt
   * starts later than its call.
   */
  scope: string | null | undefined
  /**
   * The stored scope of the key at the call, then at the start of the
   * attempt (the core's `startScope`): a confirming re-read before the `run`
   * does not move it. A pair purge erases the queue by it (`eraseScope`).
   */
  startScope: string | null | undefined
  /** The length of the read log when the attempt started (the same way). */
  startedAt: number
  /** The core sent its `run` (a closed runtime sends nothing). */
  sent: boolean
  /** Cancelled or dismissed by the model while unsettled. */
  cancelled: boolean
  /** Unsettled at `close` or started after it: never `ok: true`. */
  mustFail: boolean
  /** The key (or its pair) was purged after the start: no row in `settled`. */
  purged: boolean
  /** What the model's server answered: `ok` or the refusal code. */
  answer?: "ok" | CommandError["code"]
  /** The model clock when the model heard `settled` (Ж4 «поступ»). */
  settledAt?: number
  /** The confirming re-read its refusal sets (`client-write.md` «Черга ключа запису й доказ бази»), as the model sees it. */
  reread?: Reread
  /** The version the server wrote for an `ok` answer of a live attempt. */
  runVersion?: number
  result?: MutationResult
  /** The mutation the call returned: its host status shows `queued`. */
  mutation?: Mutation
  /** The write profile: the call of the attempt and the `run`s bound to it. */
  call?: WriteCall
  readonly runs: BoundRun[]
  /**
   * The new oracle saw its local start: `true` — judged against a confirmed
   * row, `false` — the row was not confirmed.
   */
  localJudged?: boolean
}

/**
 * The confirming re-read after a refusal the server answered (`client-write.md`
 * «Черга ключа запису й доказ бази», «Спроба й write-back»): the core re-reads the key by key — one key, card or
 * list form, through the read limiter — and holds the key until that read
 * settles or `REREAD_TIMEOUT_MS` passes; a key without an owner it does not
 * re-read. The model answers every read itself, so it sees that read.
 */
interface Reread {
  /** The length of the fake read log at the refusal: the re-read comes after. */
  readonly from: number
  /** The model clock of its limit. */
  readonly until: number
  /** A subscribed view showed the key at the refusal: the core re-reads it. */
  readonly owned: boolean
  /** It settled (answered, timed out, or never sent): the key is free of it. */
  closed: boolean
}

/** A mutation in the journal as the model tracks it. */
export interface ModelEntry {
  readonly key: Key
  /** The one field the mutation writes (`title` or `notes`). */
  readonly field: string
  attempt: ModelAttempt
  /** A purge or `removed` erased its fields: no `retry`. */
  erased: boolean
  /** The number of checks before the entry was created. */
  readonly created: number
}

/**
 * One call of the write API in the write profile: what the caller
 * gave, and the predecessors of its key queue at the moment of the call
 * (`client-write.md` «Черга ключа запису й доказ бази»).
 */
export interface WriteCall {
  readonly seq: number
  /**
   * The key. An own `create` starts with a placeholder key (`NEW_KEY`
   * and its number): the core generates the id, and the model takes it from
   * the first `run` of the call.
   */
  key: Key
  /** The write method of the call. */
  readonly action: WriteAction
  /** The mark a `markDeletion` sets. */
  readonly mark?: boolean
  readonly values: Values
  readonly baseValues: Values | undefined
  readonly expectedVersion: number
  /**
   * The predecessors (`client-write.md` «Черга ключа запису й доказ бази»): earlier calls of the key
   * live at the call — unsettled, not cancelled, fields not erased. A refusal
   * settled before the call or an erased call gives no cell: the server does
   * not have its value.
   */
  readonly before: readonly WriteCall[]
  /**
   * Predecessors cancelled while this call had not started: `cancel`
   * recounts the cells only of successors not yet started.
   */
  readonly recounted: Set<WriteCall>
  /** The attempts of the call: the first and each `retry`. */
  readonly attempts: ModelAttempt[]
  /** The user cancelled it: it gives no cell to a later start. */
  cancelled: boolean
  /** «Скасувати показ» of `unknown`: it still gives its cells. */
  dismissed: boolean
  /** A purge or `removed` erased its fields (the core's `erase`, `eraseScope`). */
  erased: boolean
  /**
   * Its key stayed `removed` while it held fields: every later answer «no
   * row» erases the queue again (the core's `remove` → `erase`), and which
   * answer reached the store — a discarded one too — the model does not see.
   * Only for the `removed` episode of its key (or the check its slot
   * vanished at): `endErasable` clears it once the slot is not `removed`.
   */
  erasable: boolean
  /** A new call of the same fields replaced the refusal (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»). */
  replaced: boolean
  /** The call settled `data.journal-full` before the journal (Ж4, межа). */
  full: boolean
  /** The cells, fixed once the call started (its first `run` or settle). */
  cells?: ReadonlyMap<string, Cell>
  /**
   * The version of its version path inherited from a predecessor with a
   * proved base (`client-write.md` «Черга ключа запису й доказ бази»), and that base — fixed once the call
   * started, like the cells; `undefined` version — the caller's.
   */
  inherited?: { readonly version: number | undefined; readonly base?: number }
  /** (г) is counted once per call, not per `run` of it. */
  rebasedCounted?: boolean
}

/** The write methods of the write profile. */
export type WriteAction = "update" | "markDeletion" | "create"

/** The prefix of the placeholder key of an own `create` before its `run`. */
const NEW_KEY = "new:"

/** The cell of a field: a value, or `NO_CELL` — the field has none. */
type Cell =
  { readonly value: unknown; readonly inherited: boolean } | typeof NO_CELL
const NO_CELL = "none"

/** A `run` the model's port received in the write profile. */
export interface ArrivedRun {
  readonly request: Parameters<ServerPort["run"]>[0]
  /** The logical operation; `undefined` — the wire does not decode. */
  readonly operation: Operation | undefined
  /** The stored scope of its key and the read log length at the arrival. */
  readonly scope: string | null | undefined
  readonly arrivedAt: number
  /**
   * The host status of each other call of its key at the arrival (`client-data.md` «Стани рядка й правило стабільності»,
   * «Стан мутації для хоста»): Ж4 судить порядок за ним, а не за `keyBusy`.
   */
  readonly statuses: ReadonlyMap<WriteCall, MutationStatus["state"]>
  /** The model's server answered it: the core heard the answer. */
  answered: boolean
  bound?: BoundRun
}

/** A `run` bound to the attempt of a call (by action and key, until `mutationId` is on the wire, #111). */
export interface BoundRun {
  readonly call: WriteCall
  readonly attempt: ModelAttempt
  /** 1 — the first `run` of the attempt, 2 — the retry of the version path. */
  readonly index: number
  readonly version: number
  /** The answer of the model's server: `ok` or the refusal code. */
  answer?: "ok" | CommandError["code"]
  reason?: string
}

/** The states of Ж3 a call can be in at a check. */
const JOURNAL_STATES = [
  "live",
  "ok",
  "refused",
  "acted",
  "erased",
  "before",
] as const
type JournalStateOfCall = (typeof JOURNAL_STATES)[number]

/**
 * Лічильники прогонів профілю запису: оракул без своїх станів порожній
 * (поле, рівне базі; другий `run` версійного шляху; клітинка від
 * попередника, відмінна від `baseValues`; відмова `conflict` `fields` CAS
 * фейка; кожен стан Ж3; відмова межі журналу; старт, чию локальну відмову
 * судили, і не судили — рядок не підтверджено).
 */
export const writeCounters = {
  equalToBase: 0,
  secondRuns: 0,
  inherited: 0,
  fieldsRefusals: 0,
  journalFull: 0,
  localJudged: 0,
  localUnjudged: 0,
  /** (а) A proof accepted over a predecessor with `baseValues` (`beforeWrite` run). */
  proofAccepted: 0,
  /** (б) A proof refused over such a predecessor without `beforeWrite` (it settled `ok`, sent the successor's version). */
  proofRefused: 0,
  /** (в) A proof accepted through the chain of a proven predecessor. */
  proofChained: 0,
  /** (г) A rebased link of the chain: its successor sent the caller's version. */
  rebasedLinks: 0,
  /** Calls on a key the model could not tell free or busy (free or busy key). */
  unsureFree: 0,
  /** Calls that replaced a covered refusal on a key the model knows free. */
  freeReplace: 0,
  /** Ж3 judged a key queue erased by a repeated answer «no row» of a `removed` slot. */
  removedErasures: 0,
  /** Calls of each write method that settled `ok` (each action reached `ok`). */
  settledOk: { update: 0, markDeletion: 0, create: 0 } as Record<
    WriteAction,
    number
  >,
  /** Live `full`/`window` views judged for the confirmed row of an own `create`. */
  placed: 0,
  /** Rows of an own write that left a view by its filter at the judge (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»). */
  ownLeft: 0,
  /** Caller errors thrown synchronously with the journal and transport unchanged. */
  typeErrors: 0,
  states: Object.fromEntries(JOURNAL_STATES.map((s) => [s, 0])) as Record<
    JournalStateOfCall,
    number
  >,
}

/** Zeroes the counters before a property. */
export function resetWriteCounters() {
  writeCounters.equalToBase = 0
  writeCounters.secondRuns = 0
  writeCounters.inherited = 0
  writeCounters.fieldsRefusals = 0
  writeCounters.journalFull = 0
  writeCounters.localJudged = 0
  writeCounters.localUnjudged = 0
  writeCounters.proofAccepted = 0
  writeCounters.proofRefused = 0
  writeCounters.proofChained = 0
  writeCounters.rebasedLinks = 0
  writeCounters.unsureFree = 0
  writeCounters.freeReplace = 0
  writeCounters.removedErasures = 0
  writeCounters.settledOk = { update: 0, markDeletion: 0, create: 0 }
  writeCounters.placed = 0
  writeCounters.ownLeft = 0
  writeCounters.typeErrors = 0
  for (const state of JOURNAL_STATES) writeCounters.states[state] = 0
}

/** The Ж3 states no check of the property saw. */
export const unseenJournalStates = () =>
  JOURNAL_STATES.filter((state) => writeCounters.states[state] === 0)

/** What the write model reads from the run it judges. */
export interface WriteModelDeps {
  /** The stored scope of the task key now; `undefined` — no row. */
  readonly storedScope: (key: Key) => string | null | undefined
  /** The length of the fake read log now. */
  readonly logLength: () => number
  /** The runtime is closed. */
  readonly closed: () => boolean
  /** The task row of the fake server at a version (a moment of its clock). */
  readonly serverRow: (key: Key, at: number) => ServerRow | undefined
  /** A violation seen outside a step: the step check fails with it. */
  readonly violation: (message: string) => void
  /** The write profile: calls, the key queue and Ж1–Ж4. */
  readonly write: boolean
  /** The fake of the run judges the version of tasks (`FakeSourceInit.beforeWrite`). */
  readonly beforeWrite: boolean
  readonly index: CatalogIndex
  /** The model clock (ms). */
  readonly now: () => number
  /** `CoreLimits.journalMax` the core of the run holds (Ж4). */
  readonly journalMax: number
  /** The rows of the task key in the subscribed views: the public snapshot. */
  readonly rowsOf: (key: Key) => readonly RowView[]
  /** The core's journal diagnostics, which Ж3 judges. */
  readonly mutations: () => readonly JournalInspection[]
  readonly journalSize: () => number
  /**
   * The reads of the fake by one key of the task object — a card by `id`, or
   * a list of exactly that key — from a log index on, and whether each got
   * its answer or refusal.
   */
  readonly keyReads: (key: Key, from: number) => readonly boolean[]
  /** The read limiter has a free slot: every read the core issued reached the fake. */
  readonly limiterFree: () => boolean
  /** The stored slot of the task key is `removed`. */
  readonly removed: (key: Key) => boolean
  /**
   * The task object is marked stale-client: the core sends no more reads of it
   * (`docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»).
   */
  readonly staleClient: () => boolean
}

export function createWriteModel(deps: WriteModelDeps) {
  // Журнал моделі: мутація ключа, доки її не прибрав успіх, дія чи `close`.
  const journal = new Map<Key, ModelEntry>()
  const attempts: ModelAttempt[] = []
  const attemptById = new Map<string, ModelAttempt>()
  // Спроба, чий `run` порт чекає синхронно під час виклику (старі профілі).
  let sending: ModelAttempt | undefined

  /** Starts tracking an attempt; `sending` links it to the `run` it sends. */
  const begin = (key: Key) => {
    const attempt: ModelAttempt = {
      id: "",
      key,
      scope: deps.storedScope(key),
      startScope: deps.storedScope(key),
      startedAt: deps.logLength(),
      sent: false,
      cancelled: false,
      mustFail: deps.closed(),
      purged: false,
      runs: [],
    }
    // Профіль запису прив'язує `run` до виклику розбором запиту (за дією й ключем, до `mutationId`, #111).
    if (!deps.write) sending = attempt
    return attempt
  }

  /** The attempt the `run` now arriving belongs to (old profiles). */
  const takeSending = () => {
    const attempt = sending
    sending = undefined
    return attempt
  }

  /** Records the mutation a call returned and watches its `settled`. */
  const track = (attempt: ModelAttempt, mutation: Mutation) => {
    sending = undefined
    attempt.id = mutation.id
    attempt.mutation = mutation
    attempts.push(attempt)
    attemptById.set(mutation.id, attempt)
    if (deps.closed() && attempt.sent)
      deps.violation(`${mutation.id}: sent after close`)
    if (!deps.write) {
      void mutation.settled.then((result) => settled(attempt, result))
      return
    }
    // Ж1: `settled` ніколи не відхиляється (`client-write.md`, «Мутація»).
    mutation.settled.then(
      (result) => settled(attempt, result),
      () => deps.violation(`${mutation.id}: Ж1: settled rejected`)
    )
  }

  const settled = (attempt: ModelAttempt, result: MutationResult) => {
    attempt.result = result
    attempt.settledAt = deps.now()
    const at = `${attempt.key} ${attempt.id}`
    if (result.ok && attempt.mustFail)
      deps.violation(`${at}: settled ok after close`)
    // Скасована спроба нічого не пише й рядків не віддає.
    if (
      result.ok &&
      attempt.cancelled &&
      result.rows.some((r) => r !== undefined)
    )
      deps.violation(`${at}: a cancelled attempt settled with a row`)
    if (result.ok && attempt.purged && result.rows[0] !== undefined)
      deps.violation(`${at}: settled with a row of a key purged in flight`)
    if (deps.write) {
      judgeSettled(attempt, result, at)
      noteReread(attempt, result)
      if (result.ok) noteOwnConfirm(attempt, result.rows[0])
      if (result.ok && attempt.call !== undefined)
        writeCounters.settledOk[attempt.call.action]++
    }
    // Локальна відмова профілю запису (розбіжна база, перечитування без
    // доказу) осідає без `run`: сервер нічого не відповідав (`client-write.md`, «Допуск»).
    const local = deps.write && !result.ok && attempt.runs.length === 0
    if (!attempt.mustFail && !attempt.cancelled && !local) {
      // Результат — той, що дав сервер моделі, без автоповтору й підміни.
      const answer = result.ok ? "ok" : result.error.code
      if (attempt.answer !== answer)
        deps.violation(
          `${at}: settled ${answer}, the server answered ${String(attempt.answer)}`
        )
    }
    if (result.ok && result.rows[0] !== undefined) {
      const row = result.rows[0]
      const server = deps.serverRow(attempt.key, row.version)
      for (const [field, value] of Object.entries(row.values)) {
        if (!Object.is(server?.values[field], value))
          deps.violation(`${at}: settled ${field} ≠ server at ${row.version}`)
      }
    }
    // Успіх прибирає мутацію з журналу; відмова лишає її (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»).
    const entry = journal.get(attempt.key)
    if (result.ok && entry?.attempt === attempt) journal.delete(attempt.key)
  }

  /** The model forgets the `run` link, as after a call that returned nothing. */
  const unsend = () => {
    sending = undefined
  }

  // ── Профіль запису: журнал викликів, черга ключа, Ж1–Ж2 ──
  const calls: WriteCall[] = []
  const arrived: ArrivedRun[] = []

  const current = (call: WriteCall) => call.attempts[call.attempts.length - 1]!
  const unsettled = (call: WriteCall) => current(call).result === undefined
  /** The call stays in the journal refused: its user has not acted yet. */
  const refusedInJournal = (call: WriteCall) => {
    const result = current(call).result
    return (
      result !== undefined &&
      !result.ok &&
      // `DataError` (`journal-full`, стерто) і закриття в журналі не
      // лишаються.
      !(result.error instanceof DataError) &&
      !current(call).mustFail &&
      !call.cancelled &&
      !call.dismissed &&
      !call.replaced
    )
  }

  /** The host status of the attempt's mutation (`client-data.md` «Стани рядка й правило стабільності», «Стан мутації для хоста»), once it has one. */
  const statusOf = (attempt: ModelAttempt): AnyMutationStatus | undefined =>
    attempt.mutation === undefined
      ? undefined
      : statusSourceOf(attempt.mutation)?.status()

  /** The call is a mutation of the core's journal (live or refused). */
  const inJournal = (c: WriteCall) =>
    (unsettled(c) && !c.cancelled && !c.dismissed && !current(c).mustFail) ||
    refusedInJournal(c)

  // Коди, після яких ядро ставить перечитування підтвердження (`client-write.md`
  // «Черга ключа запису й доказ бази»): ключ тримає воно, доки не осяде чи не мине його межа.
  const REREAD_CODES: ReadonlySet<string> = new Set([
    "command.conflict",
    "command.unavailable",
    "command.forbidden",
    "command.internal",
  ])

  /**
   * A refusal its server answered sets the confirming re-read (`client-write.md`
   * «Черга ключа запису й доказ бази»): `conflict`, `unavailable`, `forbidden`, `internal` — but not a
   * refusal settled by the re-read of the version path, nor one of a
   * cancelled attempt (its answer releases the key at once).
   */
  const noteReread = (attempt: ModelAttempt, result: MutationResult) => {
    if (result.ok || result.error instanceof DataError) return
    if (attempt.mustFail || attempt.cancelled || attempt.runs.length === 0)
      return
    if (!REREAD_CODES.has(result.error.code)) return
    const [first] = attempt.runs
    if (
      attempt.call?.baseValues !== undefined &&
      attempt.runs.length === 1 &&
      first!.answer === "command.conflict" &&
      first!.reason === "version"
    )
      return
    attempt.reread = {
      from: deps.logLength(),
      until: deps.now() + REREAD_TIMEOUT_MS,
      owned: deps.rowsOf(attempt.key).length > 0,
      closed: false,
    }
  }

  /**
   * The confirming re-read of the attempt now: `closed` — it settled (its
   * read and every other read by that key since the refusal answered while
   * the limiter holds nothing back, or the limit passed; no read with a free
   * limiter — the core did not re-read a key without an owner); `pending` —
   * it surely still holds the key (an owner view, no such read answered, the
   * limit not passed); `unsure` — another read by the key may be it, or the
   * object is marked stale-client: the core sends no more reads of it
   * (`docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»),
   * so the re-read may settle with a local refusal the fake never sees.
   * `record` — the model remembers `closed` (a peek of the composition check
   * does not, so it does not move the moment Ж4 judges).
   */
  const rereadOf = (
    attempt: ModelAttempt,
    record = true
  ): "closed" | "pending" | "unsure" => {
    const r = attempt.reread
    if (r === undefined || r.closed) return "closed"
    if (deps.now() >= r.until) {
      if (record) r.closed = true
      return "closed"
    }
    const reads = deps.keyReads(attempt.key, r.from)
    if (deps.limiterFree() && reads.every((answered) => answered)) {
      if (record) r.closed = true
      return "closed"
    }
    return r.owned && !deps.staleClient() && !reads.some((answered) => answered)
      ? "pending"
      : "unsure"
  }

  /**
   * Whether the key is free for a new mutation (`client-write.md` «Черга ключа запису й доказ бази»): busy
   * while an attempt of it is unsettled — cancelled or erased in flight
   * too — or the confirming re-read of a refusal surely holds it; `unsure`
   * while the model cannot tell that re-read from another read by the key.
   */
  const keyState = (key: Key, record = true): "busy" | "free" | "unsure" => {
    const own = calls.filter((c) => c.key === key).flatMap((c) => c.attempts)
    if (own.some((a) => a.result === undefined)) return "busy"
    const rereads = own.map((a) => rereadOf(a, record))
    if (rereads.includes("pending")) return "busy"
    return rereads.includes("unsure") ? "unsure" : "free"
  }

  /** What the model saw just before a start: the judgement of Ж4 and the new oracle. */
  interface Before {
    readonly rows: readonly RowView[]
    readonly ids: string
    readonly count: number
    /** Ж4: the call must (`true`) or must not (`false`) be `journal-full`. */
    readonly full: boolean | undefined
    readonly key: "busy" | "free" | "unsure"
    readonly covered: readonly WriteCall[]
    /** The stored scope of the key: a start inside the call takes it. */
    readonly scope: string | null | undefined
  }
  const prior = new Map<WriteCall, Before>()

  const ids = () =>
    deps
      .mutations()
      .map((m) => `${m.id}:${m.state}`)
      .sort()
      .join()

  /** The public rows of the key now (a copy for the comparison). */
  const rowsNow = (key: Key) =>
    JSON.parse(JSON.stringify(deps.rowsOf(key))) as RowView[]

  /**
   * A call of the write API (`client-write.md` «Черга ключа запису й доказ бази»): її попередники
   * фіксуються зараз — ранші виклики ключа, живі в черзі (неосілі, не
   * скасовані, поля не стерто). Відмова, що осіла до
   * виклику, і стертий виклик клітинки не дають: сервер їхнього значення не
   * має. Модель фіксує й те, що судить після виклику (`started`): межу
   * журналу й заміну відмов (Ж4, `client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»).
   */
  const call = (
    attempt: ModelAttempt,
    given: {
      key: Key
      action: WriteAction
      mark?: boolean
      values: Values
      baseValues: Values | undefined
      expectedVersion: number
    }
  ): WriteCall => {
    syncErasable()
    if (given.action === "create") {
      // Власний `create`: ключа ще немає — id дає ядро, модель
      // бере його з `run`. Скоуп старту — поле скоупу значень (рядка у
      // сховищі нема), як `startScope` ядра.
      given = { ...given, key: `${NEW_KEY}${calls.length}` }
      attempt.key = given.key
      attempt.scope = attempt.startScope = createScope(given.values)
    }
    const ofKey = calls.filter((c) => c.key === given.key)
    const live = ofKey.filter((c) => unsettled(c) && !c.cancelled && !c.erased)
    // Новий запис вільного ключа замінює відмови, чиї поля він покриває, і
    // стерті (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»); на зайнятому стає в чергу.
    // Відмову заміняє лише та сама дія: позначка без полів інакше
    // порожньо «покривала» б кожне `update`.
    const covered = ofKey.filter(
      (c) =>
        refusedInJournal(c) &&
        (c.erased ||
          (c.action === given.action &&
            Object.keys(c.values).every((f) => Object.hasOwn(given.values, f))))
    )
    const key = keyState(given.key)
    // Межа журналу (`client-data.md` «Сховища, власність рядка й версія», `CoreLimits.journalMax`): рахує мутації журналу; новий запис росте
    // журнал, коли стає в чергу чи не замінює жодної відмови.
    const count = calls.filter(inJournal).length
    const grows =
      key === "busy" || covered.length === 0
        ? true
        : key === "free"
          ? false
          : undefined
    const full = deps.closed() || count < deps.journalMax ? false : grows
    const made: WriteCall = {
      seq: calls.length,
      ...given,
      before: live,
      recounted: new Set(),
      attempts: [attempt],
      cancelled: false,
      dismissed: false,
      erased: false,
      erasable: false,
      replaced: false,
      full: false,
    }
    prior.set(made, {
      rows: rowsNow(given.key),
      ids: ids(),
      count,
      full,
      key,
      covered,
      // Скоуп старту `create` — поле скоупу значень (рядка ще немає).
      scope:
        given.action === "create"
          ? createScope(given.values)
          : deps.storedScope(given.key),
    })
    attempt.call = made
    calls.push(made)
    return made
  }

  /** The start scope of an own `create`: the scope field of its values (the core's `startScope`). */
  const createScope = (values: Values) =>
    typeof values.org === "string" ? values.org : undefined

  /** A `retry` of the call: a new attempt of the same fields and base. */
  const retried = (made: WriteCall, attempt: ModelAttempt) => {
    attempt.call = made
    if (made.action === "create")
      attempt.scope = attempt.startScope = createScope(made.values)
    made.attempts.push(attempt)
  }

  /** What a `retry` sees before its start (the new oracle). */
  const retrying = (made: WriteCall) =>
    prior.set(made, {
      rows: rowsNow(made.key),
      ids: ids(),
      count: 0,
      full: false,
      key: "busy",
      covered: [],
      scope:
        made.action === "create"
          ? createScope(made.values)
          : deps.storedScope(made.key),
    })

  /**
   * After the call or `retry` returned (its start, if the key was free, is
   * over): Ж4 — межа журналу без зміни журналу й показу; заміна відмов
   * вільного ключа; нове правило — локальна відмова старту виправдана.
   * Старт черги судить слухач статусу: у тому самому flush, де мутація
   * виходить з `queued`.
   */
  const started = (made: WriteCall) => {
    const before = prior.get(made)
    prior.delete(made)
    const attempt = current(made)
    const status = statusOf(attempt)
    if (before === undefined || status === undefined || deps.closed()) return
    const at = `${made.key} ${attempt.id}`
    const full =
      status.state === "refused" &&
      status.error instanceof DataError &&
      status.error.code === "data.journal-full"
    if (before.full === true && !full)
      deps.violation(
        `${at}: Ж4: the journal holds ${before.count} of ${deps.journalMax}, the call not refused`
      )
    if (before.full === false && full)
      deps.violation(
        `${at}: Ж4: data.journal-full with ${before.count} of ${deps.journalMax} (key ${before.key})`
      )
    if (full) {
      made.full = true
      writeCounters.journalFull++
      // Без зміни журналу й показу рядка.
      if (ids() !== before.ids)
        deps.violation(`${at}: Ж4: data.journal-full changed the journal`)
      if (JSON.stringify(deps.rowsOf(made.key)) !== JSON.stringify(before.rows))
        deps.violation(`${at}: Ж4: data.journal-full changed the row`)
      return
    }
    // Старт усередині виклику бере скоуп рядка на ту мить (`startScope`).
    if (status.state !== "queued") {
      attempt.startScope = before.scope
      judgeOrder(made)
    }
    if (before.key === "free" && before.covered.length > 0) {
      writeCounters.freeReplace++
      for (const c of before.covered) c.replaced = true
    }
    if (before.key === "unsure" && before.covered.length > 0) {
      // Тут модель не розрізняє, чи тримає ключ перечитування підтвердження,
      // тож заміну показує статус відмови (термінальний — замінена, ключ тоді
      // був вільний). Неспостережний залишок: ключ, чиїм власником є лише
      // `preload` чи затримка звільнення (чи перечитує його ядро, модель не
      // знає); інше читання цього ключа одним ключем, яке може бути саме
      // перечитуванням; повний обмежувач читань на мить перевірки.
      writeCounters.unsureFree++
      for (const c of before.covered)
        if (statusOf(current(c))?.state === "settled") c.replaced = true
    }
    if (status.state === "conflict") {
      judgeLocal(made, before.rows)
      return
    }
    if (status.state !== "queued") return
    const source = statusSourceOf(attempt.mutation!)
    if (source === undefined) return
    const stop = source.subscribe(() => {
      const status = source.status()
      const now = status.state
      if (now === "queued" || current(made) !== attempt) return
      stop()
      // Старт з черги — `pending`, `conflict` розбіжної бази чи `failed`
      // застарілого об'єкта. Стерта в черзі мутація (`erase` пари чи ключа)
      // і осіла закриттям не стартували: скоуп лишається скоупом виклику.
      const start =
        now === "pending" ||
        now === "conflict" ||
        (now === "failed" &&
          !(status.error instanceof DataError) &&
          status.error?.code === "command.stale-client")
      if (!start) return
      // Скоуп старту `create` — поле скоупу значень, а не сховища.
      attempt.startScope =
        made.action === "create"
          ? createScope(made.values)
          : deps.storedScope(made.key)
      judgeOrder(made)
      if (now === "conflict" && !deps.closed())
        judgeLocal(made, rowsNow(made.key))
    })
  }

  /**
   * Ж4 «порядок» (`client-write.md` «Черга ключа запису й доказ бази»): спроба стартує, лише коли ключ не
   * тримає інший виклик (`pending`) і жоден ранніший виклик ключа не чекає
   * черги — «Повторити» лишає запис на його місці, тож ранніший стартує
   * першим.
   */
  const judgeOrder = (made: WriteCall) => {
    if (deps.closed()) return
    // Слухач чує кінець `commit`: спроба, що вже осіла в ньому, могла
    // звільнити ключ наступнику — двох власників ключа судить лише живий
    // старт.
    const holds = statusOf(current(made))?.state === "pending"
    for (const c of calls) {
      if (c === made || c.key !== made.key) continue
      const state = statusOf(current(c))?.state
      if (holds && state === "pending")
        deps.violation(
          `${made.key}: Ж4: call ${made.seq} started while call ${c.seq} is pending`
        )
      if (state === "queued" && c.seq < made.seq)
        deps.violation(
          `${made.key}: Ж4: call ${made.seq} started ahead of queued call ${c.seq}`
        )
      // Перечитування підтвердження відмови тримає ключ до свого осідання.
      if (c.attempts.some((a) => rereadOf(a) === "pending"))
        deps.violation(
          `${made.key}: Ж4: call ${made.seq} started while the confirming re-read of call ${c.seq} holds the key`
        )
    }
  }

  /**
   * Правило (`client-write.md` «`update`: база — клітинки й версія», «Передперевірка на
   * старті спроби»): локальна відмова `conflict` без `run` виправдана, лише
   * коли хоч одна клітинка спроби (модельна) не дорівнює значенню
   * підтвердженого рядка ключа в публічному знімку в мить старту. Рядок не
   * підтверджено (`removed`, `hidden`, `stale`, поле відсутнє чи застаріле) —
   * старт не судиться.
   */
  const judgeLocal = (made: WriteCall, rows: readonly RowView[]) => {
    const attempt = current(made)
    if (attempt.runs.length > 0) return
    // Позначка й `create` клітинок не мають: розбіжній клітинці нема звідки
    // взятись, тож локальний `conflict` нічим не виправданий.
    if (made.action !== "update") {
      writeCounters.localJudged++
      attempt.localJudged = true
      deps.violation(
        `${made.key} ${attempt.id}: local refusal: conflict without a run for a ${made.action}, which has no cells`
      )
      return
    }
    const cells = cellsOf(made)
    const fields = [...cells.keys()].filter((f) => cells.get(f) !== NO_CELL)
    const row = rows.find(
      (r): r is Extract<RowView, { values: Values }> =>
        isValued(r) &&
        r.stale !== true &&
        fields.every(
          (f) => Object.hasOwn(r.values, f) && !r.staleFields.includes(f)
        )
    )
    if (row === undefined || fields.length === 0) {
      writeCounters.localUnjudged++
      attempt.localJudged = false
      return
    }
    writeCounters.localJudged++
    attempt.localJudged = true
    const exact = (a: unknown, b: unknown) =>
      JSON.stringify(a) === JSON.stringify(b)
    if (
      fields.every((f) => {
        const cell = cells.get(f) as Exclude<Cell, typeof NO_CELL>
        return exact(cell.value, row.values[f])
      })
    )
      deps.violation(
        `${made.key} ${attempt.id}: local refusal: conflict without a run, every cell equals the confirmed row at ${row.version} ${JSON.stringify(Object.fromEntries(fields.map((f) => [f, row.values[f]])))}`
      )
  }

  /**
   * The cells of the call (`client-write.md` «Черга ключа запису й доказ бази»): of each field — the value
   * of the nearest predecessor that carries it, except one cancelled before
   * the call started; else the caller's `baseValues`; else none.
   */
  const cellsOf = (made: WriteCall) => {
    if (made.cells !== undefined) return made.cells
    const nearest = made.before
      .filter((p) => !made.recounted.has(p))
      .sort((a, b) => b.seq - a.seq)
    const cells = new Map<string, Cell>()
    for (const field of Object.keys(made.values)) {
      const carrier = nearest.find((p) => Object.hasOwn(p.values, field))
      cells.set(
        field,
        carrier !== undefined
          ? { value: carrier.values[field], inherited: true }
          : made.baseValues !== undefined &&
              Object.hasOwn(made.baseValues, field)
            ? { value: made.baseValues[field], inherited: false }
            : NO_CELL
      )
    }
    made.cells = cells
    return cells
  }

  /** Every `run` that arrived, answered or not (Ж4). */
  const held: ArrivedRun[] = []
  const keyOf = (run: ArrivedRun) =>
    run.operation !== undefined && "id" in run.operation
      ? run.operation.id
      : undefined

  /** The port received a `run`: it is bound later, in the order of arrival. */
  const arrive = (request: ArrivedRun["request"]): ArrivedRun => {
    const decoded = operationFromWire(deps.index, request.operation)
    const operation = decoded.ok ? decoded.value : undefined
    const key =
      operation !== undefined && "id" in operation ? operation.id : undefined
    // Ж4 (`client-write.md` «Черга ключа запису й доказ бази»): дві спроби ключа разом не летять —
    // `run` ключа йде лише після відповіді на попередній.
    if (key !== undefined && held.some((r) => !r.answered && keyOf(r) === key))
      deps.violation(
        `${key}: Ж4: a run while another run of the key is unanswered`
      )
    // Стан решти викликів ключа в мить `run`: виклик, що ще не повернув
    // мутацію, — сам відправник.
    const statuses = new Map<WriteCall, MutationStatus["state"]>()
    for (const c of calls)
      if (c.key === key) {
        const state = statusOf(current(c))?.state
        if (state !== undefined) statuses.set(c, state)
      }
    const run: ArrivedRun = {
      request,
      operation,
      scope: key === undefined ? undefined : deps.storedScope(key),
      arrivedAt: deps.logLength(),
      statuses,
      answered: false,
    }
    arrived.push(run)
    held.push(run)
    return run
  }

  /**
   * Binds each `run` not yet bound, in the order of arrival, to the
   * head of the model key queue: the attempt of the key awaiting the retry
   * of its version path, else the first call whose current attempt is
   * unsettled and sent nothing. It runs after the microtasks of a step, so
   * the model has heard every settle before the next `run` of the key.
   * Тимчасово, до #111: квитанції дадуть `mutationId` на дроті, і прив'язка
   * перейде на нього.
   */
  const bind = () => {
    for (const run of arrived.splice(0)) {
      const op = run.operation
      if (op === undefined || !("id" in op) || op.id === undefined) {
        deps.violation("Ж2: a run that names no key of a call")
        continue
      }
      const key = op.id
      // Перший `run` власного `create` дає ключ найранішому виклику `create`
      // без `run`: `create` не чекає черги, тож `run` іде в порядку
      // викликів.
      if (op.action === "create" && !calls.some((c) => c.key === key)) {
        // Виклик, відмовлений до журналу (`journal-full`), `run` не шле.
        const fresh = calls.find(
          (c) =>
            c.action === "create" &&
            c.key.startsWith(NEW_KEY) &&
            current(c).runs.length === 0 &&
            (current(c).result === undefined || current(c).mustFail)
        )
        if (fresh !== undefined) {
          fresh.key = key
          for (const a of fresh.attempts) a.key = key
        }
      }
      const ofKey = calls.filter((c) => c.key === key)
      const awaiting = ofKey.find((c) => {
        const a = current(c)
        return a.result === undefined && a.runs.length > 0
      })
      const fresh = (c: WriteCall, settledToo: boolean) => {
        const a = current(c)
        return (
          !c.cancelled &&
          a.runs.length === 0 &&
          (a.result === undefined || (settledToo && a.mustFail))
        )
      }
      // Виклик, що чекав черги в мить `run`, його не слав: «Повторити»
      // раннішого виклику стає в чергу, поки пізніший уже стартував.
      const started = (c: WriteCall) => run.statuses.get(c) !== "queued"
      const made =
        awaiting ??
        ofKey.find((c) => fresh(c, false) && started(c)) ??
        ofKey.find((c) => fresh(c, false)) ??
        // Закриття в тому самому кроці осіло спробу після її `run`.
        ofKey.find((c) => fresh(c, true))
      if (made === undefined) {
        deps.violation(`${key}: Р-ЖМ-3: a run bound to no call`)
        continue
      }
      const attempt = current(made)
      const version =
        "expectedVersion" in op && typeof op.expectedVersion === "number"
          ? op.expectedVersion
          : Number.NaN
      const bound: BoundRun = {
        call: made,
        attempt,
        index: attempt.runs.length + 1,
        version,
      }
      // Ж4: `run` іде лише від спроби, що стартувала й тримає ключ: жоден
      // інший виклик ключа не тримає його (`pending`), і сам виклик не чекає
      // черги. Порядок старту судить `started`.
      if (!started(made))
        deps.violation(
          `${key}: Ж4: a run of call ${made.seq} that waits in the key queue`
        )
      for (const [c, state] of run.statuses)
        if (c !== made && state === "pending")
          deps.violation(
            `${key}: Ж4: a run of call ${made.seq} while call ${c.seq} is pending`
          )
      // Скоуп старту `create` — поле скоупу значень (рядка ще немає).
      if (attempt.runs.length === 0) {
        attempt.startedAt = run.arrivedAt
        if (made.action !== "create") attempt.scope = run.scope
      }
      attempt.sent = true
      attempt.runs.push(bound)
      run.bound = bound
      judgeRun(run, bound)
    }
  }

  /** The nearest predecessor of the call not cancelled before its start. */
  const nearestOf = (made: WriteCall): WriteCall | undefined =>
    made.before
      .filter((p) => !made.recounted.has(p))
      .sort((a, b) => b.seq - a.seq)[0]

  /** The version the call's last `run` sent (after a `rebase` — the newer one). */
  const sentOf = (call: WriteCall): number | undefined =>
    current(call).runs[current(call).runs.length - 1]?.version

  /**
   * The base a settled call proves for its key queue (`client-write.md` «Черга ключа запису й доказ бази»):
   * the version its chain of version-judged writes starts from. The oracle
   * takes it from the run history — `runs`, `runVersion`, the settle result —
   * and `deps.beforeWrite` of the fake, never from the core's journal.
   * `chained` — a write with `baseValues` that continued the chain of its
   * own predecessor. `undefined` — it proves nothing: not `ok`, or
   * a write with `baseValues` that the fake judged by fields.
   */
  const proofOf = (
    p: WriteCall
  ): { readonly base: number; readonly chained: boolean } | undefined => {
    const settled = current(p)
    const sent = sentOf(p)
    if (
      settled.result?.ok !== true ||
      settled.runVersion === undefined ||
      sent === undefined
    )
      return undefined
    if (p.baseValues !== undefined) {
      if (!deps.beforeWrite) return undefined
      // База ланцюга — після осідання: версія, яку слав останній `run`, а
      // не версія старту (перечитування й `rebase` її міняють).
      const prev = nearestOf(p)
      const prevProof = prev === undefined ? undefined : proofOf(prev)
      return prev !== undefined &&
        prevProof !== undefined &&
        sent === current(prev).runVersion
        ? { base: prevProof.base, chained: true }
        : { base: sent, chained: false }
    }
    inheritedVersion(p)
    const own = p.inherited
    return {
      base: own?.base !== undefined && sent === own.version ? own.base : sent,
      chained: false,
    }
  }

  /**
   * (г) A write with `baseValues` judged by version whose first `run` sent
   * the version its predecessor wrote and, after a `rebase`, another one: it
   * proves only the version it finally sent, and its successor that sent the
   * caller's version had no proof to inherit.
   */
  const rebasedLink = (base: WriteCall): boolean => {
    const attempt = current(base)
    const prev = nearestOf(base)
    return (
      deps.beforeWrite &&
      base.baseValues !== undefined &&
      attempt.result?.ok === true &&
      attempt.runs.length > 1 &&
      prev !== undefined &&
      current(prev).runVersion !== undefined &&
      attempt.runs[0]!.version === current(prev).runVersion &&
      sentOf(base) !== attempt.runs[0]!.version
    )
  }

  /**
   * Версія шляху версії позаду власного попередника (`client-write.md` «Черга ключа запису й доказ бази»):
   * найближчий попередник виклику, не скасований до його старту, що осів
   * `ok` з доведеною базою (`proofOf`), — версія відповіді сервера на його
   * запис. Попередник з `baseValues` доводить базу лише в прогоні з
   * `beforeWrite` фейка. Немає такого (попередника нема, він відмовлений,
   * без відповіді, судився за полями чи від іншої версії) — `undefined`:
   * тоді версія викликача, і сервер судить її. Фіксується на старті виклику,
   * як клітинки.
   */
  function inheritedVersion(made: WriteCall): number | undefined {
    if (made.inherited !== undefined) return made.inherited.version
    made.inherited = { version: undefined }
    if (made.action === "create" || made.baseValues !== undefined)
      return undefined
    const nearest = nearestOf(made)
    if (nearest === undefined) return undefined
    const proof = proofOf(nearest)
    const wrote = current(nearest).runVersion
    // (б) Без `beforeWrite` сервер судить `update` з `baseValues` за полями:
    // його `ok` не доводить проміжку, хоч слав він саме версію наступника.
    if (
      nearest.baseValues !== undefined &&
      !deps.beforeWrite &&
      current(nearest).result?.ok === true &&
      wrote !== undefined &&
      sentOf(nearest) === made.expectedVersion
    )
      writeCounters.proofRefused++
    if (proof === undefined || wrote === undefined) return undefined
    if (proof.base !== made.expectedVersion) return undefined
    made.inherited = { version: wrote, base: proof.base }
    if (nearest.baseValues !== undefined) {
      writeCounters.proofAccepted++
      if (proof.chained) writeCounters.proofChained++
    }
    return wrote
  }

  /**
   * Ж1 (другий `run`) і Ж2 (`client-write.md` «`update`: база — клітинки й версія», «`ok` лише з `run`»; «Конфлікт»):
   * `run` несе дію й ключ виклику, рівно дані поля з
   * тими самими значеннями, навіть рівні базі; `expectedValues` — клітинки
   * цих полів при `baseValues`; версія з `baseValues` — версія рядка
   * сервера, якому дорівнює кожна клітинка.
   */
  const judgeRun = (run: ArrivedRun, bound: BoundRun) => {
    const { call: made, attempt, index, version } = bound
    const at = `${made.key} ${attempt.id} run ${index}`
    const flag = (message: string) => deps.violation(`${at}: ${message}`)
    const op = run.operation!
    if (index > 1) {
      // Другий `run` — лише повтор версійного шляху `update` з `baseValues`
      // після відмови `conflict` `version` першого (`client-write.md` «Конфлікт»).
      const first = attempt.runs[0]!
      if (
        index > 2 ||
        made.action !== "update" ||
        made.baseValues === undefined ||
        first.answer !== "command.conflict" ||
        first.reason !== "version"
      ) {
        flag(
          `Ж1: a run after ${String(first.answer)} ${String(first.reason)} of the attempt`
        )
        return
      }
      if (!(version > first.version))
        flag(`Ж2: the version path retried at ${version}, not newer`)
      writeCounters.secondRuns++
    }
    if (op.action !== made.action) {
      flag(`Ж2: ${op.action} for a ${made.action} call`)
      return
    }
    // Позаду власного осілого попередника версія викликача дала б
    // `conflict` між своїми правками — він не чесний (`client-write.md` «Черга ключа запису й доказ бази»).
    const inherited =
      made.baseValues === undefined ? inheritedVersion(made) : undefined
    if (
      made.baseValues === undefined &&
      made.action !== "create" &&
      inherited === undefined &&
      version === made.expectedVersion
    ) {
      const prev = nearestOf(made)
      if (
        prev !== undefined &&
        made.rebasedCounted !== true &&
        rebasedLink(prev)
      ) {
        made.rebasedCounted = true
        writeCounters.rebasedLinks++
      }
    }
    if (op.action === "markDeletion") {
      // Позначка — за id і версією, без клітинок (`client-write.md`): версія викликача чи
      // успадкована й дана позначка, навіть рівна поточній.
      if (op.mark !== made.mark)
        flag(`Ж2: mark ${String(op.mark)}, the call gave ${String(made.mark)}`)
      const expected = inherited ?? made.expectedVersion
      if (version !== expected)
        flag(
          inherited === undefined
            ? `Ж2: markDeletion at ${version}, the caller's ${made.expectedVersion}`
            : `Ж2: markDeletion at ${version}, its own predecessor answered ${inherited} with a proved base`
        )
      return
    }
    if (op.action === "create") {
      // Рівно дані значення, без версії й `creatorMember` (`client-write.md`, «Мутація»).
      const values = op.values ?? {}
      const given = Object.keys(made.values)
      if (
        Object.keys(values).length !== given.length ||
        given.some(
          (f) => !Object.hasOwn(values, f) || !same(values[f], made.values[f])
        )
      )
        flag(
          `Ж2: create values ${JSON.stringify(values)}, the call gave ${JSON.stringify(made.values)}`
        )
      if (op.creatorMember !== undefined)
        flag("Ж2: a create sent a creatorMember the call did not give")
      return
    }
    if (op.action !== "update") return
    if (op.tabularSections !== undefined)
      flag("Ж2: an update call sent tabular sections")
    // Рівно поля виклику з тими самими значеннями, навіть рівні базі.
    const values = op.values ?? {}
    const given = Object.keys(made.values)
    if (
      Object.keys(values).length !== given.length ||
      given.some(
        (f) => !Object.hasOwn(values, f) || !same(values[f], made.values[f])
      )
    )
      flag(
        `Ж2: values ${JSON.stringify(values)}, the call gave ${JSON.stringify(made.values)}`
      )
    const cells = cellsOf(made)
    const expected = op.expectedValues
    const row = deps.serverRow(made.key, version)
    const rowHolds = row !== undefined && row.version === version
    if (made.baseValues !== undefined) {
      if (expected === undefined) {
        flag("Ж2: a call with baseValues sent no expectedValues")
        return
      }
      if (
        Object.keys(expected).length !== given.length ||
        !given.every((f) => Object.hasOwn(expected, f))
      )
        flag(
          `Ж2: expectedValues ${JSON.stringify(expected)} for fields ${given.join(",")}`
        )
      for (const f of given) {
        const cell = cells.get(f)!
        if (cell === NO_CELL || !same(cell.value, expected[f]))
          flag(
            `Ж2: cell ${f} ${JSON.stringify(expected[f])}, the model ${JSON.stringify(cell)}`
          )
        if (same(values[f], expected[f])) writeCounters.equalToBase++
        // Успадкування судилось: клітинка від попередника, не `baseValues`.
        if (
          cell !== NO_CELL &&
          cell.inherited &&
          !same(cell.value, made.baseValues[f])
        )
          writeCounters.inherited++
      }
      // Версія спроби з `baseValues` — версія рядка, з яким звірено кожну
      // клітинку: рядок сервера на цій версії несе саме ці значення.
      if (!rowHolds)
        flag(`Ж2: version ${version} the key never had on the server`)
      else
        for (const f of given)
          if (!same(row.values[f], expected[f]))
            flag(
              `Ж2: cell ${f} ${JSON.stringify(expected[f])} ≠ server ${JSON.stringify(row.values[f])} at ${version}`
            )
      return
    }
    if (expected !== undefined)
      flag("Ж2: a call without baseValues sent expectedValues")
    // Без `baseValues` позаду власного осілого попередника — версія, яку
    // сервер відповів на його запис, лише з доведеною базою (`client-write.md`
    // «Черга ключа запису й доказ бази»); інакше версія викликача,
    // або версія рядка, з яким звірено успадковану клітинку кожного поля
    // (чернетка явного режиму, `page-hosts.md` «Чернетка картки»).
    if (version === inherited) return
    if (version === made.expectedVersion) {
      // Версія викликача позаду доведеного ланцюга власних записів —
      // `conflict` між своїми правками.
      if (inherited !== undefined)
        flag(
          `Ж2: update at the caller's ${version}, its own predecessor proved ${inherited}`
        )
      return
    }
    const checked =
      rowHolds &&
      given.every((f) => {
        const cell = cells.get(f)!
        return cell !== NO_CELL && same(cell.value, row.values[f])
      })
    if (!checked)
      flag(
        `Ж2: version ${version}, the caller's ${made.expectedVersion}, and no inherited cell of each field matches it`
      )
  }

  /**
   * Ж1 (`client-write.md` «`update`: база — клітинки й версія», «`ok` лише з `run`»):
   * `ok` осідає лише після відповіді `ok` сервера моделі на `run`,
   * прив'язаний до цієї спроби. Осілий виклик фіксує свої клітинки.
   */
  const judgeSettled = (
    attempt: ModelAttempt,
    result: MutationResult,
    at: string
  ) => {
    if (attempt.call !== undefined) {
      cellsOf(attempt.call)
      inheritedVersion(attempt.call)
    }
    if (!result.ok) {
      // Локальна відмова, якої нове правило не бачило на старті (старт через
      // перечитування — звірка з його відповіддю, а не з рядком знімка).
      if (
        result.error.code === "command.conflict" &&
        attempt.runs.length === 0 &&
        attempt.localJudged === undefined
      )
        writeCounters.localUnjudged++
      return
    }
    const last = attempt.runs[attempt.runs.length - 1]
    if (last === undefined)
      deps.violation(`${at}: Ж1: settled ok without a run`)
    else if (last.answer !== "ok")
      deps.violation(
        `${at}: Ж1: settled ok, its run answered ${String(last.answer)}`
      )
  }

  /**
   * The user cancelled the call (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»). Its successors that have not started
   * — the host status of their mutation is `queued` — recount their cells
   * without it; a started successor's cells are already on the wire (`client-write.md` «Черга ключа запису й доказ бази»;
   * рішення контролера 06.12).
   */
  const cancel = (made: WriteCall) => {
    made.cancelled = true
    if (current(made).result === undefined) current(made).cancelled = true
    for (const next of calls) {
      if (next.cells !== undefined || !next.before.includes(made)) continue
      const mutation = current(next).mutation
      const status =
        mutation === undefined ? undefined : statusSourceOf(mutation)?.status()
      if (status?.state === "queued") next.recounted.add(made)
    }
  }

  /** «Скасувати показ» of `unknown`: its cells stay with its successors (`client-write.md` «Черга ключа запису й доказ бази»). */
  const dismiss = (made: WriteCall) => {
    made.dismissed = true
    if (current(made).result === undefined) current(made).cancelled = true
  }

  /**
   * Ж3 «жодної загубленої правки» (`client-data.md` «Стани рядка й правило стабільності», `client-write.md` «Спроба й write-back») на кожній
   * перевірці: кожен виклик — рівно в одному стані, і статус хоста та
   * діагностика журналу ядра показують саме його; розмір журналу — модельні
   * мутації журналу плюс неосілі спроби. Ж4 «поступ»: виклик у черзі
   * вільного ключа стартує не пізніше межі перечитування підтвердження
   * попередника.
   */
  const judgeJournal = (flag: (message: string) => void) => {
    if (deps.closed()) {
      // Закриття осідає кожну мутацію одразу, не успіхом (`client-write.md` «Помилки»).
      for (const c of calls)
        for (const a of c.attempts) {
          if (a.result === undefined)
            flag(`${c.key} ${a.id}: Ж3: unsettled after close`)
          else if (a === current(c) && a.mustFail && !a.result.ok)
            writeCounters.states.erased++
        }
      return
    }
    syncErasable(flag)
    const inCore = new Map(deps.mutations().map((m) => [m.id, m]))
    const expected = new Set<string>()
    const state = (
      c: WriteCall,
      a: ModelAttempt,
      kind: JournalStateOfCall,
      states: readonly MutationStatus["state"][]
    ) => {
      writeCounters.states[kind]++
      const status = statusOf(a)
      if (status === undefined || !states.includes(status.state))
        flag(
          `${c.key} ${a.id}: Ж3: ${kind} ${states.join("|")}, the host status ${String(status?.state)} ${a.result?.ok === false ? a.result.error.code : ""}`
        )
      return status
    }
    for (const c of calls) {
      // Попередні спроби виклику осіли дією користувача («Повторити»).
      for (const a of c.attempts.slice(0, -1))
        if (statusOf(a)?.state !== "settled")
          flag(`${c.key} ${a.id}: Ж3: a retried attempt not settled`)
      const a = current(c)
      const at = `${c.key} ${a.id}`
      const result = a.result
      if (result === undefined) {
        if (c.cancelled || c.dismissed) {
          state(c, a, "acted", ["pending"])
          continue
        }
        const status = state(c, a, "live", ["queued", "pending"])
        expected.add(a.id)
        const m = inCore.get(a.id)
        if (m !== undefined && m.state !== status?.state)
          flag(
            `${at}: Ж3: the journal ${m.state}, the host ${String(status?.state)}`
          )
        // Дії живої мутації (`client-data.md` «Стани рядка й правило стабільності», «Дії за станом»): лише «Скасувати» `pending` на `removed`;
        // рядка без вигляду в знімку модель не бачить.
        const rows = deps.rowsOf(c.key)
        if (status?.retry !== undefined || status?.dismiss !== undefined)
          flag(`${at}: Ж3: actions on a live mutation`)
        if (
          status?.cancel !== undefined &&
          (status.state !== "pending" ||
            (rows.length > 0 && rows.every((r) => r.state !== "removed")))
        )
          flag(`${at}: Ж3: cancel on ${status.state}`)
        continue
      }
      if (result.ok) {
        state(c, a, "ok", ["settled"])
        continue
      }
      const error = result.error
      if (error instanceof DataError) {
        // Відмова поза журналом — `refused` (до журналу) чи `dropped`
        // (вийшла з нього) лише з «Скасувати показ»; після дії користувача —
        // термінальна.
        const acted = c.cancelled || c.dismissed
        if (error.code === "data.journal-full") {
          if (!c.full)
            flag(`${at}: Ж3: data.journal-full the model did not see`)
          state(c, a, "before", [acted ? "settled" : "refused"])
        } else if (error.code === "data.mutation-erased") {
          if (!c.erased && !c.cancelled)
            flag(`${at}: Ж3: erased without a purge, removed or cancel`)
          state(c, a, "erased", [acted ? "settled" : "dropped"])
        } else flag(`${at}: Ж3: settled ${error.code}`)
        continue
      }
      if (c.cancelled || c.dismissed || c.replaced) {
        state(c, a, "acted", ["settled"])
        continue
      }
      // Відмова лишається в журналі з діями свого стану, доки користувач не
      // діє (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»); стан і `retry` — з долі, яку записав сервер моделі.
      // Локальна (без `run`) — `not_applied`: сервер нічого не отримав.
      const twice = retryAfterApplied(c.attempts, !!statusOf(a)?.retry)
      if (twice !== undefined) flag(`${at}: Ж3: ${twice}`)
      const want = judgedState(a, error.code)
      const status = state(c, a, "refused", [want])
      expected.add(a.id)
      const m = inCore.get(a.id)
      if (m !== undefined && m.state !== want)
        flag(`${at}: Ж3: the journal ${m.state}, the model ${want}`)
      if (status === undefined) continue
      if ((status.cancel !== undefined) !== (want !== "unknown"))
        flag(`${at}: Ж3: cancel ${status.cancel !== undefined} on ${want}`)
      if ((status.dismiss !== undefined) !== (want === "unknown"))
        flag(`${at}: Ж3: dismiss ${status.dismiss !== undefined} on ${want}`)
      // «Повторити» — лише `failed` з полями, на рядку не прихованому й не
      // `removed`; без рядка в знімку модель цього не судить.
      const rows = deps.rowsOf(c.key)
      const retry =
        want === "failed" &&
        judgedRetry(a, error.code) &&
        !c.erased &&
        rows.every((r) => r.state !== "removed" && r.state !== "hidden")
      if (
        (rows.length > 0 || want !== "failed" || c.erased) &&
        (status.retry !== undefined) !== retry
      )
        flag(`${at}: Ж3: retry ${status.retry !== undefined} on ${want}`)
    }
    // Стерті поля (`purge`, `removed`, `client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»): журнал ядра показує саме їх.
    for (const c of calls) {
      const m = inCore.get(current(c).id)
      if (m !== undefined && m.erased !== c.erased)
        flag(
          `${m.id}: Ж3: erased ${m.erased} in the journal, the model ${c.erased}`
        )
    }
    for (const id of expected)
      if (!inCore.has(id)) flag(`${id}: Ж3: left the journal silently`)
    for (const id of inCore.keys())
      if (!expected.has(id)) flag(`${id}: Ж3: in the journal, not in the model`)
    const open = calls
      .flatMap((c) => c.attempts)
      .filter((a) => a.result === undefined).length
    const size = deps.journalSize()
    if (size !== expected.size + open)
      flag(
        `Ж3: journal ${size}, the model ${expected.size} + ${open} unsettled`
      )
    judgeProgress(flag)
    endErasable()
  }

  /**
   * Ж4 «поступ» (`client-write.md` «Черга ключа запису й доказ бази»): мутація в черзі ключа, який не тримає
   * жодна неосіла спроба, стартує не пізніше осідання перечитування
   * підтвердження попередника чи його межі (`REREAD_TIMEOUT_MS` часу
   * моделі).
   */
  const judgeProgress = (flag: (message: string) => void) => {
    const now = deps.now()
    for (const key of new Set(calls.map((c) => c.key))) {
      const ofKey = calls.filter((c) => c.key === key)
      const waiting = ofKey.filter(
        (c) => unsettled(c) && statusOf(current(c))?.state === "queued"
      )
      if (waiting.length === 0) continue
      const own = ofKey.flatMap((c) => c.attempts)
      if (
        own.some(
          (a) => a.result === undefined && statusOf(a)?.state !== "queued"
        )
      )
        continue
      // Ключ вільний, щойно осіло перечитування підтвердження кожної
      // відмови (чи минула його межа, `REREAD_TIMEOUT_MS`).
      if (own.some((a) => rereadOf(a) !== "closed")) continue
      const last = Math.max(...own.map((a) => a.settledAt ?? -Infinity))
      flag(
        `${key}: Ж4: ${waiting.map((c) => current(c).id).join(",")} queued, the key free for ${now - last} ms`
      )
    }
  }

  /** Ж3 наприкінці прогону: після зливу жоден виклик не в черзі й не в польоті. */
  const judgeEnd = (flag: (message: string) => void) => {
    if (deps.closed()) return
    judgeProgress(flag)
    for (const c of calls)
      if (unsettled(c))
        flag(`${c.key} ${current(c).id}: Ж3: still unsettled after the drain`)
  }

  /** A call of the key waits in its queue (the drain gives it time). */
  const queuedLeft = () =>
    calls.some((c) => unsettled(c) && statusOf(current(c))?.state === "queued")

  /** In the journal of the core with fields: live or refused awaiting the user. */
  const withFields = (c: WriteCall) =>
    !c.erased && ((unsettled(c) && !c.cancelled) || refusedInJournal(c))

  /**
   * The call settled `data.mutation-erased` in this very step: the model
   * marks an erasure at the check, after the microtasks of the step, when
   * the core has already settled the queued calls it erased (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»).
   */
  const erasedNow = (c: WriteCall) => {
    const result = current(c).result
    return (
      !c.erased &&
      !c.cancelled &&
      result !== undefined &&
      !result.ok &&
      result.error instanceof DataError &&
      result.error.code === "data.mutation-erased"
    )
  }

  /**
   * A repeated answer «no row» for a `removed` slot erases the whole key
   * queue (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»); which answer reached the store — a discarded one too — the
   * model does not see. So within a `removed` episode of a key, once the
   * core's journal shows one `erasable` call of it erased (or one settled
   * `data.mutation-erased` in this step), every `erasable` call of the key
   * still in the journal must show erased too — or Ж3 is red.
   */
  const syncErasable = (flag?: (message: string) => void) => {
    const inCore = new Map(deps.mutations().map((m) => [m.id, m]))
    const keys = new Set(
      calls.filter((c) => c.erasable && !c.erased).map((c) => c.key)
    )
    for (const key of keys) {
      const episode = calls.filter(
        (c) =>
          c.key === key &&
          c.erasable &&
          !c.erased &&
          (inCore.has(current(c).id) || erasedNow(c))
      )
      const hit = episode.filter(
        (c) => inCore.get(current(c).id)?.erased === true || erasedNow(c)
      )
      if (hit.length === 0) continue
      writeCounters.removedErasures++
      ownErased.add(key)
      for (const c of episode) {
        const m = inCore.get(current(c).id)
        if (m !== undefined && !m.erased)
          flag?.(
            `${m.id}: Ж3: an answer «no row» erased only part of the key queue`
          )
        c.erased = true
      }
    }
  }

  /** The slot is no longer `removed`: its episode is over, erasure is strict again. */
  const endErasable = () => {
    for (const c of calls)
      if (c.erasable && !deps.removed(c.key)) c.erasable = false
  }

  /** The key is `removed` in the store: its queue may be erased again (`erasable`). */
  const mayErase = (key: Key) => {
    for (const c of calls) if (c.key === key && withFields(c)) c.erasable = true
  }

  /** A purge of keys or `removed` erases their key queues whole (the core's `erase`). */
  const eraseKeys = (keys: Iterable<Key>) => {
    const hit = new Set(keys)
    for (const key of hit) ownErased.add(key)
    for (const c of calls)
      if (hit.has(c.key) && (withFields(c) || erasedNow(c))) c.erased = true
  }

  /**
   * The purge of a pair erases every key queue one of whose mutations with
   * fields started in that scope or an unknown one (the core's `eraseScope`).
   */
  const eraseScope = (scope: string | null) => {
    // Суд власного запису ядро скасовує й для черги без полів: модель
    // позначає ширше — кожен ключ із викликом цього чи невідомого скоупу.
    for (const c of calls) {
      const at = current(c).startScope
      if (at === undefined || at === scope) ownErased.add(c.key)
    }
    eraseKeys(
      calls
        .filter((c) => {
          const at = current(c).startScope
          return (
            (withFields(c) || erasedNow(c)) &&
            (at === undefined || at === scope)
          )
        })
        .map((c) => c.key)
    )
  }

  // ── Суд власного запису (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка») ──
  // Факти для перевірки складу виглядів: підтвердження власного запису,
  // стирання, що могли скасувати суд, і стан черги ключа. Сам склад судить
  // перевірка стабільності `core-model.ts`.
  let ownConfirms: {
    key: Key
    values: Values | undefined
    /** The call whose attempt confirmed: its `run` answer gives the base. */
    call: WriteCall
  }[] = []
  let ownErased = new Set<Key>()

  /**
   * An own `update` or `markDeletion` settled `ok`: its row is the last
   * confirmed row of the key (the `run` answer or the confirmation re-read).
   * `undefined` — the model does not see it: a cancelled attempt, a row the
   * mark of the key hid, a re-read without a row. Line deltas (`client-write.md` «Дельта ТЧ», the
   * header of their answer) are not modelled here: the write profile makes no
   * line call yet; the step that adds one records its confirmation too, or
   * the base of the queue run diverges from the core's `confirmed()`.
   */
  const noteOwnConfirm = (
    attempt: ModelAttempt,
    row: ServerRow | undefined
  ) => {
    const call = attempt.call
    if (call?.action !== "update" && call?.action !== "markDeletion") return
    ownConfirms.push({
      key: attempt.key,
      values: attempt.cancelled ? undefined : row?.values,
      call,
    })
  }

  /**
   * Where the judge of the key's own write stands now (`client-data.md` «Стани рядка й правило стабільності», «Суд власного
   * запису — одна точка»): `held` — an attempt or its confirming re-read holds the key,
   * or a refusal awaits the user (`failed`, `conflict`, `unknown` with
   * actions); `due` — the queue is empty and no refusal is unresolved;
   * `unsure` — the model cannot tell the confirming re-read from another
   * read by the key.
   */
  const ownJudgeState = (key: Key): "held" | "due" | "unsure" => {
    if (calls.some((c) => c.key === key && refusedInJournal(c))) return "held"
    const state = keyState(key, false)
    return state === "busy" ? "held" : state === "free" ? "due" : "unsure"
  }

  /** Calls live in the key queue: unsettled, not cancelled, fields not erased. */
  const liveCalls = () =>
    calls.filter((c) => unsettled(c) && !c.cancelled && !c.erased)

  /** Keys with a call in the journal: unsettled or refused awaiting the user. */
  const liveKeys = () => [
    ...new Set(
      calls.filter((c) => unsettled(c) || refusedInJournal(c)).map((c) => c.key)
    ),
  ]

  return {
    journal,
    attempts,
    attemptById,
    begin,
    takeSending,
    track,
    unsend,
    call,
    retried,
    arrive,
    bind,
    cancel,
    dismiss,
    eraseKeys,
    eraseScope,
    mayErase,
    liveCalls,
    liveKeys,
    started,
    retrying,
    judgeJournal,
    judgeEnd,
    queuedLeft,
    statusOf,
    refusedCalls: () => calls.filter(refusedInJournal),
    ownJudgeState,
    /** The own confirmations since the last take, in settle order. */
    takeOwnConfirms: () => {
      const taken = ownConfirms
      ownConfirms = []
      return taken
    },
    /**
     * The slot of the key is `removed`: each answer «no row» may erase its
     * queue again and cancel the judge of its own write (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»).
     */
    removedSlot: (key: Key) => {
      ownErased.add(key)
    },
    /** The keys a purge or `removed` may have erased since the last take. */
    takeOwnErased: () => {
      const taken = ownErased
      ownErased = new Set()
      return taken
    },
    callsOf: (key: Key) => calls.filter((c) => c.key === key),
    /** The number of calls the model recorded. */
    callCount: () => calls.length,
    /** The keys of own `create` calls the core already gave. */
    ownKeys: () =>
      calls
        .filter((c) => c.action === "create" && !c.key.startsWith(NEW_KEY))
        .map((c) => c.key),
  }
}
