import {
  LIMIT_REASONS,
  operationToWire,
  type CatalogIndex,
  type CommandError,
  type Operation,
} from "simetra/model"
import { DataError, type DataErrorCode } from "../errors"
import { closedError, closedMutation, nextMutationId } from "./closed-mutation"
import { NO_DEFECTS, type Defects } from "./defects"
import { heldEpoch, keyId, pairId } from "./epoch"
import {
  outside,
  outsideStatus,
  settledMutation,
  trackedMutation,
  type MutationStatusSource,
  type Outside,
} from "./mutation-status"
import type { ObjectState } from "./forms"
import {
  epochProves,
  lazyFieldStale,
  rowConfirmed,
  scopeFieldOf,
  type RowEntry,
} from "./object-store"
import type { Session } from "./session"
import { equalValue, type RowViews } from "./snapshot"
import type { CoreRunResult, StoreSource, WriteLease } from "./source"
import {
  NO_WRITE_FACTS,
  admitWrite,
  type WriteAnswer,
} from "./sync/write-admission"
import type {
  CloseReason,
  CoreLogEntry,
  GenerationToken,
  Key,
  Mutation,
  MutationResult,
  MutationState,
  MutationStatus,
  ObjectName,
  RowMutation,
  ServerRow,
  Values,
  WritePolicy,
  Writer,
} from "./types"
import type { RereadOutcome } from "./sync/flight"
import type { rereadKey } from "./writer"

type RereadOptions = Parameters<typeof rereadKey>[3]

/** The cells of a mutation checked against one row (§7.1). */
interface Base {
  readonly diverged: boolean
  /** Every cell was compared with the row. */
  readonly checked: boolean
  /** The `expectedVersion` the attempt sends. */
  readonly version: number
}

/*
 * Журнал власних мутацій (спека П4-B §6.1 `Overlay`, §7.1, §7.2): `update` і
 * `create` з політикою `await`, без рядків у журналі — показ бере
 * підтверджений рядок сховища, а журнал дає рядку лише стан і дії. Мутації
 * одного ключа — черга ключа (§7.1): наступна стартує лише в `commit`, що
 * осідає попередню разом з її перечитуванням підтвердження. Кожна зміна
 * журналу — усередині `commit`, тож разом із записом рядка вона дає одне
 * сповіщення.
 */

/**
 * The journal limit (P4-B spec §6.2): it counts mutations, a key queue
 * included; a mutation over it is `data.journal-full`.
 */
export const JOURNAL_MAX = 500

/** The options of `update` (P4-B spec §7.1 «База — клітинки й версія»). */
export interface UpdateOptions {
  /** The confirmed version of the key the edit is based on. */
  readonly expectedVersion: number
  /**
   * The value of each field of `values` when the edit began (its base
   * cell, in the main language); a field without one is a `TypeError`.
   * Every given field is sent, even one equal to its base: only the
   * server's answer to the attempt's own `run` settles it `ok` (§7.1). The
   * cells are checked
   * against the confirmed row — or the answer of a re-read by key — before
   * the attempt and go on the wire as `expectedValues`; without a row to
   * check them the attempt settles `failed` without a `run`; a version
   * refusal gets one retry over a re-read row whose cells still match.
   * Without it — the explicit draft mode — every given field is sent too;
   * the cells are only those inherited from earlier queued mutations of the
   * key, and the attempt sends the row version only when every sent field
   * has such a cell checked against the row, otherwise `expectedVersion`.
   */
  readonly baseValues?: Values
}

/** The options of `markDeletion` (P4-B spec §7.1): the version path only. */
export interface MarkDeletionOptions {
  /** The confirmed version of the key the mark is based on. */
  readonly expectedVersion: number
}

/** The options of `create` (P4-B spec §7.1 «`create` кореня виду скоупу»). */
export interface CreateOptions {
  /**
   * The creator's membership row of a new scope kind root, by the logical
   * names of the membership catalog; only for an entry with
   * `creatorMembership`, otherwise a `TypeError`.
   */
  readonly creatorMember?: Values
}

/** The journal of own mutations of one core. */
export interface Overlay {
  /**
   * Starts an `update` (P4-B spec §7.1). Throws synchronously, before the
   * journal and the transport, only for a caller error: `TypeError` for a
   * name outside the catalog or for `baseValues` that do not cover every
   * field of `values`, `DataError` `data.version-required`. A refusal
   * by the write state — `data.journal-full` — is a mutation that settles
   * failed with that `DataError`, the journal and the row unchanged. A key
   * whose attempt is in flight or not yet confirmed takes the mutation into
   * its queue (`queued`); it starts once the one before it settles.
   */
  update(
    object: ObjectName,
    key: Key,
    values: Values,
    options: UpdateOptions
  ): Mutation
  /**
   * Starts a `create` with the `await` policy (P4-B spec §7.1): the client
   * gives the id (`crypto.randomUUID`), except for a scope kind root, whose id
   * T3 generates; the values go as given, `create` fills none. The confirmed
   * row of the answer becomes, once and first, part of every live `full` and
   * `window` view of the object whose filter accepts it — unless its pair was
   * purged or denied since the start of the attempt. Throws synchronously
   * only for a caller error: `TypeError` for a name outside the catalog or
   * for `creatorMember` on an entry without `creatorMembership`.
   */
  create(object: ObjectName, values: Values, options?: CreateOptions): Mutation
  /**
   * Starts a `markDeletion` with the `await` policy (P4-B spec §7.1): by id
   * and version, no cells (the version path only). It always sends a `run`,
   * even when the mark equals the current value, and settles `ok` only from
   * the server's answer to it; it goes through the key queue and the write
   * admission like `update`, and a failed one is replaced only by another
   * `markDeletion`. Throws synchronously, before the journal and the
   * transport, only for a caller error: `TypeError` for a name outside the
   * catalog, `DataError` `data.version-required`.
   */
  markDeletion(
    object: ObjectName,
    key: Key,
    mark: boolean,
    options: MarkDeletionOptions
  ): Mutation
  /** The mutation a row view of the entry shows (`createRowViews`). */
  mutationOf(object: ObjectName, key: Key, e: RowEntry): OwnMutation | undefined
  /** Inside a `commit`: a purge or `removed` erased the fields of the key queue. */
  erase(object: ObjectName, key: Key): void
  /** Inside a `commit`: the purge of a pair erased the fields of its key queues. */
  eraseScope(object: ObjectName, scope: string | null): void
  /** Settles every mutation, each key queue whole, and empties the journal. */
  close(reason: CloseReason): void
  /** Mutations in the journal plus attempts not yet settled (inspection). */
  size(): number
  /** The mutations in the journal, each key queue in order (inspection). */
  entries(): JournalInspection[]
  /**
   * Whether an attempt of the key is in flight or its confirmation re-read
   * has not settled: a new mutation of the key waits in its queue
   * (inspection).
   */
  keyBusy(object: ObjectName, key: Key): boolean
}

/** The state of a mutation in the journal: `queued` waits for the key queue. */
export type JournalState = MutationState | "queued"

/** One mutation of the journal as the model test sees it. */
export interface JournalInspection {
  readonly object: ObjectName
  readonly key: Key
  /** The id of the current attempt. */
  readonly id: string
  readonly policy: WritePolicy
  readonly state: JournalState
  /** The fields were erased by a purge or `removed`. */
  readonly erased: boolean
}

/**
 * One attempt of a mutation: one `run` (§7.1), plus at most one more after
 * a version refusal (the retry of the version path, Р-338-6) under the same
 * id and `settled`.
 */
interface Attempt {
  readonly id: string
  /** The session epoch at the start: tombstones and marks compare to it. */
  readEpoch: number
  /** The stored scope of the key at the start; `undefined` — no row. */
  scope: string | null | undefined
  /** While true the attempt may write; cancel, settle or close end it. */
  live: boolean
  /** The `expectedVersion` the attempt sends, chosen at its start. */
  version: number
  /** The one retry of the version path was taken (§7.1 «Конфлікт»). */
  rebased: boolean
  token: GenerationToken
  /** The journal entry the attempt is of; `undefined` until it is made. */
  entry: JournalEntry | undefined
  readonly settled: Promise<MutationResult>
  /**
   * The write lease of the `run` in flight (§8.4, rule 2): held from the send
   * to the `commit` of its settle; a retry of the version path takes a new one.
   */
  lease: WriteLease | undefined
  /** What `settled` resolved with: the status reads it synchronously. */
  result: MutationResult | undefined
  /** The status of the mutation once it is outside the journal. */
  readonly outside: Outside
  resolve(result: MutationResult): void
}

/** The own mutation of a row view: its write mode and its actions. */
export interface OwnMutation {
  readonly policy: WritePolicy
  readonly view: RowMutation
}

/** A mutation in the journal. */
interface JournalEntry {
  readonly object: ObjectName
  /**
   * The key queue of the mutation. A root `create` has a local slot key
   * (`crypto.randomUUID`): only the address of its journal slot, it never
   * reaches the wire, the store or a re-read (its id comes from the answer).
   */
  readonly key: Key
  readonly action: "update" | "create" | "markDeletion"
  /** The mark of a `markDeletion`; `undefined` for the other actions. */
  readonly mark: boolean | undefined
  /** A `create` of a scope kind root: no id is sent (P4 spec §6.13). */
  readonly root: boolean
  /** The `creatorMember` of a root `create`. */
  readonly creatorMember: Values | undefined
  /** The write mode: the row view reads the shown values through it. */
  readonly policy: WritePolicy
  /**
   * The sent fields: every field the caller gave (§7.1). `undefined` —
   * erased by a purge or `removed`: no `retry`, no start.
   */
  values: Values | undefined
  /** The caller's `baseValues`. */
  readonly baseValues: Values | undefined
  /** The version the caller based the edit on. */
  readonly expectedVersion: number
  /**
   * The base cells of the sent fields (§7.1 «База — клітинки й версія»):
   * the value of the nearest live predecessor in the key queue that carries
   * the field, else the caller's `baseValues`.
   */
  cells: ReadonlyMap<string, unknown>
  /**
   * The live predecessors in the key queue when the mutation was made,
   * nearest first: its cells come from them until it starts.
   */
  before: readonly JournalEntry[]
  /** Cancelled by the user: a successor's cell no longer comes from it (K1). */
  cancelled: boolean
  /** The caller gave `baseValues`: `expectedValues` on the wire, one retry. */
  readonly based: boolean
  state: JournalState
  error: CommandError | undefined
  attempt: Attempt
  /** Row mutation views by the flags of the entry they were built for. */
  readonly views: Map<string, RowMutation>
  /** Host statuses (`useMutation`) by the flags of the store row. */
  readonly statuses: Map<string, MutationStatus>
}

/** The key queue of the journal (§7.1 «Черга ключа»). */
interface WriteQueue {
  /** The mutations of the key in call order; the head is the one rows show. */
  readonly entries: JournalEntry[]
  /**
   * The attempt that holds the key: in flight, or settled with its
   * confirmation re-read still open; `undefined` — the key is free.
   */
  busy: Attempt | undefined
}

/*
 * Розбіжна база — `conflict` без `run` (§7.1): та сама відповідь, яку дав би
 * CAS за полями сервера (ADR-0096).
 */
const BASE_DIVERGED: CommandError = Object.freeze({
  code: "command.conflict",
  reason: "fields",
})

/*
 * Перечитування не дало рядка, з яким звірити клітинки (§7.1, S2): спроба з
 * базою не йде з версією, під якою клітинку не звірено, — `failed` з
 * повтором, без `run`.
 */
const BASE_UNREAD: CommandError = Object.freeze({
  code: "command.unavailable",
})

const sameKey = (a: Key, b: Key) => a.toLowerCase() === b.toLowerCase()

/** The same fields with the same values (a values object or a cell map). */
function sameValues(
  a: Values | ReadonlyMap<string, unknown>,
  b: Values | ReadonlyMap<string, unknown>
): boolean {
  const entries = (v: typeof a) =>
    v instanceof Map ? [...v] : Object.entries(v as Values)
  const left = entries(a)
  const right = new Map(entries(b))
  return (
    left.length === right.size &&
    left.every(([f, v]) => right.has(f) && equalValue(v, right.get(f)))
  )
}

/*
 * Таблиця «код → стан і дія» для запису (§7.3). `reread` — перечитати ключ за
 * ключем (лише з власником); `stale` — позначка й запит `version`, без повтору;
 * `close` — сесію закрито, мутація нічого не показує. `unavailable` на `run`
 * (зокрема тайм-аут чи обрив транспорту, які раннер зводить до нього) —
 * результат невідомий; `command.timeout` — відмова БД до `COMMIT`, тож `failed`.
 * `internal` може йти й після `COMMIT`, тож ключ теж перечитується.
 */
interface Policy {
  readonly state: MutationState | "closed"
  readonly reread: boolean
  readonly stale: boolean
}

function policyOf(error: CommandError): Policy {
  switch (error.code) {
    case "command.conflict":
      return { state: "conflict", reread: true, stale: false }
    case "command.forbidden":
    case "command.internal":
      return { state: "failed", reread: true, stale: false }
    case "command.stale-client":
      return { state: "failed", reread: false, stale: true }
    case "command.unavailable":
      return { state: "unknown", reread: true, stale: false }
    case "command.unauthenticated":
      return error.reason === LIMIT_REASONS.sessionChanged
        ? { state: "closed", reread: false, stale: false }
        : { state: "failed", reread: false, stale: false }
    default:
      // `invalid` (з логічним `path`), `busy`, `timeout` і решта: лише стан і дії.
      return { state: "failed", reread: false, stale: false }
  }
}

export function createOverlay(deps: {
  session: Session
  source: StoreSource
  index: CatalogIndex
  objectOf(name: ObjectName): ObjectState
  rowViews: RowViews
  /** `CoreSession.commit`: the writer is the only way to write the store. */
  commit(fn: (writer: Writer) => void, token: GenerationToken): boolean
  /** Whether the object is marked stale-client: no write passes (§10). */
  isStale(object: ObjectName): boolean
  /** A server refusal `stale-client`: `onStaleClient` and a `version` request. */
  staleClient(object: ObjectName): void
  /**
   * Inside the settle `commit` of a scope kind root `create`: puts the rights
   * snapshot requirement on the service target (P4-B §9.3).
   */
  requireRights(): void
  /**
   * Inside the settle `commit` of a scope kind root `create` whose answer
   * carries the root id R, before its write-back: registers the barrier
   * exception for the pairs of scope R (P4-B §6.2 rule 4).
   */
  exceptRoot(scope: Key): void
  /** Reads the rights snapshot for that requirement; called after the `commit`. */
  readRights(): void
  /** Re-reads the key by key (`rereadKey`). */
  reread(object: ObjectName, key: Key, options: RereadOptions): void
  log(entry: CoreLogEntry): void
  /** Deliberate defects of the model test's self-check. */
  defects?: Defects
}): Overlay {
  const { session, source, index, objectOf, rowViews } = deps
  // Спроби, стартовані всередині `commit`, ідуть на транспорт лише після
  // нього: область запису транспорту не кличе. Свій `commit` шле одразу по
  // виході, чужий (осідання перечитування) — мікрозадачею.
  const outbox: (() => void)[] = []
  const sendQueued = () => {
    for (const go of outbox.splice(0)) go()
  }
  const commit: typeof deps.commit = (fn, token) => {
    const ran = deps.commit(fn, token)
    sendQueued()
    return ran
  }
  const defects = deps.defects ?? NO_DEFECTS
  // Дефект самотесту: відповідь скасованої спроби пишеться — і токеном
  // сесії, бо токен спроби її вже не пропустив би.
  const afterCancel = () => defects.has("answer-after-cancel")
  const tokenOf = (attempt: Attempt) =>
    afterCancel() ? session.token() : attempt.token
  // Індекс журналу — черга ключа (§7.1): записи ключа в порядку викликів і
  // спроба, що тримає ключ, доки не осяде разом з перечитуванням
  // підтвердження. Межа журналу рахує мутації, а не ключі (§6.2).
  const journal = new Map<ObjectName, Map<Key, WriteQueue>>()
  let count = 0
  const queueOf = (object: ObjectName, key: Key) =>
    journal.get(object)?.get(key)
  const entryOf = (object: ObjectName, key: Key) =>
    queueOf(object, key)?.entries[0]
  const entriesOf = function* () {
    for (const byKey of journal.values())
      for (const queue of byKey.values()) yield* queue.entries
  }
  const queueFor = (object: ObjectName, key: Key): WriteQueue => {
    let byKey = journal.get(object)
    if (byKey === undefined) journal.set(object, (byKey = new Map()))
    let queue = byKey.get(key)
    if (queue === undefined)
      byKey.set(key, (queue = { entries: [], busy: undefined }))
    return queue
  }
  /** Forgets a key queue with no mutation and no attempt holding the key. */
  const tidy = (object: ObjectName, key: Key) => {
    const byKey = journal.get(object)
    const queue = byKey?.get(key)
    if (queue === undefined || queue.entries.length > 0) return
    if (queue.busy !== undefined) return
    byKey!.delete(key)
    if (byKey!.size === 0) journal.delete(object)
  }
  /**
   * The settled refusals of a free key a new mutation of these fields
   * replaces (§6.5 «Перезаписати»): those whose fields it covers; an erased
   * refusal has no fields left, so any new mutation covers it.
   */
  const covered = (
    queue: WriteQueue | undefined,
    action: JournalEntry["action"],
    values: Values
  ) =>
    (queue?.entries ?? []).filter(
      (e) =>
        e.values === undefined ||
        // Позначка не має полів: інакше вона порожньо «покривала» б кожен
        // `update`, і навпаки; відмову заміняє лише така ж дія.
        (e.action === action &&
          Object.keys(e.values).every((f) => Object.hasOwn(values, f)))
    )
  /** A new mutation of a free key: it replaces the refusals it covers, others stay. */
  const place = (entry: JournalEntry) => {
    const replaced = covered(
      queueOf(entry.object, entry.key),
      entry.action,
      entry.values!
    )
    for (const settled of replaced) {
      // «Перезаписати» — дія користувача над відмовою: її стан термінальний.
      settled.attempt.outside.acknowledged = true
      remove(settled)
    }
    // Після заміни черга могла піти з індексу (`tidy`): беремо її знову.
    queueFor(entry.object, entry.key).entries.push(entry)
    count++
  }
  /** Takes the entry out of its key queue without a notification. */
  const remove = (entry: JournalEntry) => {
    const queue = queueOf(entry.object, entry.key)
    const at = queue?.entries.indexOf(entry) ?? -1
    if (at < 0) return
    queue!.entries.splice(at, 1)
    count--
    tidy(entry.object, entry.key)
  }
  // Спроби, чий `settled` ще не розв'язано, — і ті, що вже поза журналом
  // (скасовані в польоті), і ті, що чекають черги: закриття розв'язує всі.
  const unsettled = new Set<Attempt>()

  const touch = (entry: JournalEntry) => {
    // Ревізія — лише для ключа зі слотом сховища: рядка без слота не
    // показує жоден вигляд.
    if (objectOf(entry.object).rows.get(entry.key) !== undefined)
      rowViews.touch(entry.object, entry.key)
  }

  const changed = (entry: JournalEntry) => {
    entry.views.clear()
    entry.statuses.clear()
    touch(entry)
  }

  const inJournal = (entry: JournalEntry) =>
    queueOf(entry.object, entry.key)?.entries.includes(entry) ?? false

  /**
   * The attempt is still the one of its entry in the journal, head of the key
   * queue or not: an action of an older status does nothing.
   */
  const held = (entry: JournalEntry, attempt: Attempt) =>
    entry.attempt === attempt && inJournal(entry)

  // Хости (`useMutation`) читають стан мутації з журналу: сповіщення — у
  // тому ж flush, що й рядок, на кожному `commit` (стан, що не змінився, —
  // той самий об'єкт, тож хост не рендерить зайвого кадру).
  const listeners = new Set<() => void>()
  let unsent = false
  const notify = () => {
    unsent = false
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (error) {
        deps.log({ kind: "listener-failed", error })
      }
    }
  }
  session.onFlush(notify)
  // Осідання поза `commit` (пізня відповідь скасованої спроби, `close`) — у
  // наступній мікрозадачі, якщо flush не сповістив раніше.
  const statusChanged = () => {
    if (unsent) return
    unsent = true
    queueMicrotask(() => {
      if (unsent) notify()
    })
  }
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  /**
   * The scope of the key at the start of an attempt: the stored row's; for a
   * `create` — its own values' (a root's scope is its id, unknown until the
   * answer; a scope field left to the column `DEFAULT` is unknown too).
   */
  function startScope(
    entry: Pick<JournalEntry, "object" | "key" | "action" | "root" | "values">
  ): string | null | undefined {
    if (entry.action !== "create")
      return objectOf(entry.object).rows.get(entry.key)?.scope
    const o = objectOf(entry.object)
    const field = scopeFieldOf(o.entry)
    if (field === undefined) return null
    const value = entry.values?.[field]
    return entry.root || typeof value !== "string" ? undefined : value
  }

  function newAttempt(
    entry: Pick<JournalEntry, "object" | "key" | "action" | "root" | "values">
  ): Attempt {
    let resolve!: (result: MutationResult) => void
    const settled = new Promise<MutationResult>((r) => (resolve = r))
    const id = nextMutationId()
    const attempt: Attempt = {
      id,
      readEpoch: session.epochs.now(),
      scope: startScope(entry),
      live: true,
      version: 0,
      rebased: false,
      token: session.childToken(() => attempt.live),
      entry: undefined,
      settled,
      lease: undefined,
      result: undefined,
      outside: outside(id),
      resolve(result) {
        if (!unsettled.delete(attempt)) return
        attempt.live = false
        attempt.result = Object.freeze(result)
        resolve(attempt.result)
        statusChanged()
      },
    }
    unsettled.add(attempt)
    return attempt
  }

  /** A mutation refused by the write state: settled failed, never sent. */
  const refused = (code: DataErrorCode): Mutation =>
    settledMutation(nextMutationId(), {
      ok: false,
      error: new DataError(code),
    })

  /**
   * The refusal of a new mutation (`update`, `create`) by the write state
   * before the journal (§7.1): the close reason of a closed core, else
   * `data.journal-full`; `undefined` — admitted.
   */
  const refusedNew = (admitted: WriteAnswer): Mutation | undefined => {
    if (admitted.answer !== "refuse") return undefined
    return admitted.condition === "closed"
      ? closedMutation(session.closed ?? "disposed")
      : refused("data.journal-full")
  }

  const mutationOfAttempt = (attempt: Attempt): Mutation => {
    const source: MutationStatusSource = {
      status: () => statusOf(attempt),
      subscribe,
    }
    return trackedMutation(attempt.id, attempt.settled, source)
  }

  /**
   * The status of the mutation of an attempt (P4-B spec §6.5 «Стан мутації
   * для хоста»): the state and actions of its journal entry while the
   * attempt is that entry's, head of the key queue or not; outside the
   * journal — terminal by its result.
   */
  function statusOf(attempt: Attempt): MutationStatus {
    const entry = attempt.entry
    if (entry === undefined || !held(entry, attempt))
      return outsideStatus(attempt.outside, attempt.result, notify)
    const e = objectOf(entry.object).rows.get(entry.key)
    const removed = e?.removed !== undefined
    const hidden = e?.stale.hidden !== undefined
    const flags = `${removed}/${hidden}`
    let status = entry.statuses.get(flags)
    if (status === undefined) {
      status = Object.freeze({
        id: attempt.id,
        state: entry.state,
        ...(entry.error === undefined ? {} : { error: entry.error }),
        ...actionsOf(entry, removed, hidden),
      })
      entry.statuses.set(flags, status)
    }
    return status
  }

  /** Removes the entry in the current `commit` (one notification with the row). */
  function drop(entry: JournalEntry) {
    remove(entry)
    touch(entry)
  }

  /**
   * Inside a `commit`: the attempt no longer holds its key — it settled, and
   * so did its confirmation re-read, if it set one. The next mutation of the
   * key queue starts in this very `commit` (§7.1 «Черга ключа»).
   */
  function release(entry: JournalEntry, attempt: Attempt) {
    unlease(attempt)
    const queue = queueOf(entry.object, entry.key)
    if (queue === undefined || queue.busy !== attempt) return
    queue.busy = undefined
    advance(entry.object, entry.key)
  }

  /** Releases the lease of the attempt's `run`: its settle is done. */
  function unlease(attempt: Attempt) {
    attempt.lease?.release()
    attempt.lease = undefined
  }

  /** Inside a `commit`: starts the next `queued` mutation of a free key. */
  function advance(object: ObjectName, key: Key) {
    const queue = queueOf(object, key)
    while (queue !== undefined && queue.busy === undefined) {
      const at = queue.entries.findIndex((e) => e.state === "queued")
      if (at < 0) break
      const next = queue.entries[at]!
      // Осілі відмови перед ним лишаються з діями, доки користувач не діє
      // (§6.5): черга їх обходить, а не замінює.
      begin(next, next.attempt)
      // Закрита сесія лишає запис `queued` (його осідає закриття): без
      // зупинки цикл знаходив би той самий запис знову.
      if (next.state === "queued") break
    }
    tidy(object, key)
  }

  /**
   * The cells of a mutation (§7.1 «успадкування»): the
   * value of each given field in the nearest predecessor in `before` — not
   * cancelled, fields not erased — that sends it, else the caller's
   * `baseValues`. A predecessor's value only sets the cell the start
   * pre-check judges; it never decides what is sent.
   */
  function cellsOf(
    entry: Pick<JournalEntry, "baseValues" | "before"> & { values: Values }
  ): Map<string, unknown> {
    const { values, baseValues, before } = entry
    const cells = new Map<string, unknown>()
    for (const field of Object.keys(values)) {
      const carrier = before.find(
        (p) =>
          !p.cancelled &&
          p.values !== undefined &&
          Object.hasOwn(p.values, field)
      )
      if (carrier !== undefined) cells.set(field, carrier.values![field])
      else if (baseValues !== undefined && Object.hasOwn(baseValues, field))
        cells.set(field, baseValues[field])
    }
    return cells
  }

  /**
   * Inside a `commit`: a cancelled mutation no longer gives cells (§7.1
   * «Черга ключа», §6.5): every mutation of the key queue that has not
   * started recomputes its cells without it — from the
   * predecessor before it, else the caller's `baseValues`. Its sent fields
   * stay as they are, and it never settles here.
   */
  function rebaseQueued(object: ObjectName, key: Key) {
    for (const entry of queueOf(object, key)?.entries ?? []) {
      // Стартована спроба клітинки вже звірила (`before` порожній).
      if (entry.state !== "queued" || entry.before.length === 0) continue
      const values = entry.values
      if (values === undefined) continue
      // Чи закомітив скасований попередник, знає лише підтверджений рядок:
      // базу судить передперевірка старту, а не цей перерахунок (§7.1).
      const cells = cellsOf({ ...entry, values })
      if (sameValues(cells, entry.cells)) continue
      entry.cells = cells
      changed(entry)
    }
  }

  /** Inside a `commit`: erases the fields of every mutation of the queue (І6). */
  function eraseQueue(queue: WriteQueue) {
    for (const entry of [...queue.entries]) {
      if (entry.values === undefined) continue
      entry.values = undefined
      if (entry.state === "queued") erased(entry)
      else changed(entry)
    }
  }

  /**
   * Inside a `commit`: a mutation erased before its start never starts — it
   * leaves the journal and settles `failed` with `data.mutation-erased`
   * (§6.5): its values are gone, so neither `retry` nor «Перезаписати».
   */
  function erased(entry: JournalEntry) {
    drop(entry)
    entry.attempt.resolve({
      ok: false,
      error: new DataError("data.mutation-erased"),
    })
  }

  /**
   * The cells of the entry against one row (§7.1 «База — клітинки й
   * версія»): `diverged` — a cell not equal to the row; `checked` — every
   * cell compared (a field the row lacks, or that `fresh` refuses, checks
   * nothing); the version is the row's only when every sent field has a
   * checked cell, else the caller's.
   */
  function against(
    entry: JournalEntry,
    row: { values: Values; version: number } | undefined,
    fresh: (field: string) => boolean
  ): Base {
    const caller = {
      diverged: false,
      checked: entry.cells.size === 0,
      version: entry.expectedVersion,
    }
    if (row === undefined || entry.cells.size === 0) return caller
    let checked = 0
    for (const [field, cell] of entry.cells) {
      if (!Object.hasOwn(row.values, field) || !fresh(field)) continue
      if (!equalValue(row.values[field], cell))
        return { ...caller, diverged: true }
      checked++
    }
    const all = checked === entry.cells.size
    const full = entry.cells.size === Object.keys(entry.values ?? {}).length
    return {
      diverged: false,
      checked: all,
      version: all && full ? row.version : entry.expectedVersion,
    }
  }

  /**
   * The base of an attempt against the confirmed row of the store
   * (`rowConfirmed`): a lazy field absent or stale checks nothing, and so
   * does a row that is not confirmed — missing, `removed`, hidden, with the
   * epoch mark or a known newer version, of another epoch than the current
   * one, or while no current epoch is known (after hydration).
   */
  function baseOf(entry: JournalEntry): Base {
    const o = objectOf(entry.object)
    const e = o.rows.get(entry.key)
    // Базою є лише підтверджений рядок (`rowConfirmed`).
    if (!rowConfirmed(e, session.versions.current()))
      return against(entry, undefined, () => false)
    return against(
      entry,
      { values: e.row.values, version: e.version },
      (field) => !o.lazyFields.includes(field) || !lazyFieldStale(e, field)
    )
  }

  /**
   * The cells against the row a re-read by key answered (§7.1): the answer
   * itself, not the store — so a hidden row and a key without an owner are
   * checked too. It proves under the epoch condition of the stored row
   * (`epochProves`); no row, or a row of no or another epoch, checks nothing.
   */
  const answered = (entry: JournalEntry, outcome: RereadOutcome): Base => {
    const row = outcome.kind === "read" ? outcome.row : undefined
    // Відповідь доводить базу за тією самою умовою епохи, що й рядок
    // сховища: відповідь без епохи чи іншої епохи нічого не звіряє.
    const proves =
      row !== undefined &&
      epochProves(row.versionEpoch, session.versions.current())
    return against(entry, proves ? row : undefined, () => true)
  }

  /**
   * Стани умов допуску запису для спроби ключа; судить їх лише
   * `admitWrite` (спека ядра §5.3 «Допуск запису»). `fresh` — новий запис
   * ключа (`update`), а не спроба запису, що вже в журналі; `diverged` —
   * передперевірка бази на старті спроби; `holder` — спроба, що сама
   * тримає ключ (повтор версійного шляху), тож ключ для неї не зайнятий.
   */
  function judge(
    object: ObjectName,
    key: Key,
    attempt: {
      fresh?: Values
      action?: JournalEntry["action"]
      diverged?: boolean
      holder?: Attempt
    }
  ): WriteAnswer {
    const queue = queueOf(object, key)
    const busy = queue?.busy !== undefined && queue.busy !== attempt.holder
    // Новий запис (`fresh` — його значення) росте журнал, коли стає в чергу
    // чи не покриває жодної осілої відмови вільного ключа.
    const grows =
      attempt.fresh !== undefined &&
      (busy ||
        covered(queue, attempt.action ?? "update", attempt.fresh).length === 0)
    return admitWrite({
      ...NO_WRITE_FACTS,
      closed: !session.token().valid,
      "stale-object": deps.isStale(object),
      "journal-full": grows && count >= JOURNAL_MAX,
      "key-busy": busy,
      "base-diverged": attempt.diverged ?? false,
    })
  }

  function send(entry: JournalEntry, attempt: Attempt, admitted: WriteAnswer) {
    const o = objectOf(entry.object)
    const values = entry.values ?? {}
    // Дріт (ADR-0096): `expectedValues` — клітинки рівно полів `values`
    // (`baseValues` покривають кожне поле, інакше `update` кидає).
    const expected = entry.based
      ? { expectedValues: Object.fromEntries(entry.cells) }
      : {}
    // Локальний ключ слота кореня на дріт не йде: id кореня дає T3.
    const operation: Operation =
      entry.action === "create"
        ? {
            action: "create",
            object: o.ref,
            ...(entry.root ? {} : { id: entry.key }),
            values,
            ...(entry.creatorMember === undefined
              ? {}
              : { creatorMember: entry.creatorMember }),
          }
        : entry.action === "markDeletion"
          ? {
              action: "markDeletion",
              object: o.ref,
              id: entry.key,
              expectedVersion: attempt.version,
              mark: entry.mark!,
            }
          : {
              action: "update",
              object: o.ref,
              id: entry.key,
              expectedVersion: attempt.version,
              values,
              ...expected,
            }
    // Позначений об'єкт запису не приймає (§10): відмова без транспорту, і
    // без `onStaleClient` — відповіді сервера не було.
    if (admitted.answer === "refuse-state" && admitted.code !== undefined) {
      queueMicrotask(() =>
        onResult(
          entry,
          attempt,
          { ok: false, error: { code: admitted.code!, object: o.ref } },
          true
        )
      )
      return
    }
    // Оренда запису на об'єкт — на кожен `run`, до `commit` його осідання
    // (П4-B §8.4, правило 2; §7.1): запис відпущеного каналу не забувається,
    // поки відповідь може лягти в рядки.
    const lease = source.lease()
    lease.issue(new Set([entry.object]))
    attempt.lease = lease
    source.run(operation).then(
      (result) => onResult(entry, attempt, result),
      (error: unknown) => {
        // Дефект шляху запису, а не відмова сервера: `settled` однаково
        // осідає (§7.1 — ніколи не відхиляється).
        deps.log({ kind: "listener-failed", error })
        onResult(entry, attempt, {
          ok: false,
          error: { code: "command.internal" },
        })
      }
    )
  }

  function onResult(
    entry: JournalEntry,
    attempt: Attempt,
    result: CoreRunResult,
    local = false
  ) {
    // Скасовано чи закрито: відповідь нічого не пише (токен спроби). Ключ
    // спроба тримала до цієї відповіді: дві спроби ключа разом не летять.
    if (!attempt.live && !afterCancel()) {
      attempt.resolve(
        result.ok
          ? { ok: true, rows: result.rows.map(() => undefined) }
          : { ok: false, error: result.error }
      )
      if (queueOf(entry.object, entry.key)?.busy === attempt)
        commit(() => release(entry, attempt), session.token())
      unlease(attempt)
      return
    }
    if (!result.ok) {
      fail(entry, attempt, result.error, local)
      return
    }
    if (entry.action === "create") {
      const ran = commit((writer) => {
        const shown = settleCreate(writer, entry, attempt, result)
        // Запис рядка й зняття мутації — одне сповіщення (§7.2, крок 3).
        drop(entry)
        attempt.resolve({ ok: true, rows: [shown] })
        release(entry, attempt)
      }, tokenOf(attempt))
      if (!ran) {
        attempt.resolve({ ok: true, rows: [undefined] })
        unlease(attempt)
      }
      return
    }
    const o = objectOf(entry.object)
    const row = result.rows[0]
    // Рядок `run` — без лінивих колонок (§4.5): змінене ліниве поле він не
    // підтверджує, тож власник отримує його з форми картки до осідання.
    const lazy = o.lazyFields.some((f) => Object.hasOwn(entry.values ?? {}, f))
    const owned = () => (o.rows.get(entry.key)?.owners ?? 0) > 0
    let form: "list" | "card" | undefined
    let separate = false
    // Перечитування ключа без власника нічого не пише (§7.2, крок 5), тож
    // без значень з відповіді (немає `rows` чи інша епоха) він осідає з
    // `rows: [undefined]` без читання.
    const unread = () => {
      drop(entry)
      attempt.resolve({ ok: true, rows: [undefined] })
      release(entry, attempt)
    }
    if (row === undefined) {
      if (!owned()) {
        commit(unread, tokenOf(attempt))
        attempt.resolve({ ok: true, rows: [undefined] })
        return
      }
      form = lazy ? "card" : "list"
    } else {
      const ran = commit((writer) => {
        if (lazy && owned()) {
          form = "card"
          return
        }
        // Повний рядок тієї самої епохи: осідання з рядка `run` без
        // перечитування; ключ без власника не пише нічого (§7.2, крок 5).
        const skipped = writer.writeBack(
          entry.object,
          [row],
          result.epoch,
          attempt.readEpoch
        )
        if (skipped.length > 0) {
          if (owned()) form = lazy ? "card" : "list"
          else unread()
          return
        }
        if (defects.has("settle-separate-commit")) {
          separate = true
          return
        }
        // Запис рядка й зняття мутації — одне сповіщення (§7.2, крок 3); у
        // ньому ж стартує наступна мутація ключа — з уже записаною базою.
        drop(entry)
        attempt.resolve({
          ok: true,
          rows: [marked(entry, attempt) ? undefined : row],
        })
        release(entry, attempt)
      }, tokenOf(attempt))
      if (!ran) {
        attempt.resolve({ ok: true, rows: [undefined] })
        unlease(attempt)
        return
      }
      if (separate) {
        commit(() => {
          drop(entry)
          attempt.resolve({
            ok: true,
            rows: [marked(entry, attempt) ? undefined : row],
          })
          release(entry, attempt)
        }, tokenOf(attempt))
        return
      }
      if (form === undefined) return
    }
    const change = result.changes.find(
      (c) =>
        c.object.kind === o.ref.kind &&
        c.object.name === o.ref.name &&
        sameKey(c.id, entry.key)
    )
    const version = row?.version ?? change?.version ?? attempt.version + 1
    reread(entry, attempt, form, { version, epoch: result.epoch })
  }

  /**
   * The key without a confirmed row of the result: re-read by key before
   * settling (§7.2 step 4); the mutation leaves in the `commit` that writes
   * the re-read row. A failure leaves the key `stale` (`unconfirmed`).
   */
  function reread(
    entry: JournalEntry,
    attempt: Attempt,
    form: "list" | "card",
    unconfirmed: { version: number; epoch: string }
  ) {
    deps.reread(entry.object, entry.key, {
      form,
      unconfirmed,
      onCommit(outcome) {
        if (!attempt.live && !afterCancel()) {
          attempt.resolve({ ok: true, rows: [undefined] })
          release(entry, attempt)
          queueMicrotask(sendQueued)
          return
        }
        const row =
          outcome.kind === "read" && !marked(entry, attempt)
            ? outcome.row
            : undefined
        drop(entry)
        attempt.resolve({ ok: true, rows: [row] })
        release(entry, attempt)
        queueMicrotask(sendQueued)
      },
    })
  }

  /**
   * Inside the `commit` that settles a `create` with any result — the one
   * place of its settle (§7.1). The answer row is written with the start
   * epoch of the attempt through the «buried since start» judgement of its
   * pair (`Writer.writeBack` with `created`); a refusal and `unknown` write nothing — a
   * root's local slot key never reaches the store. Returns the row `settled`
   * carries: none for a rejected row or an answer without one.
   */
  function settleCreate(
    writer: Writer,
    entry: JournalEntry,
    attempt: Attempt,
    answer: Extract<CoreRunResult, { ok: true }> | undefined
  ): ServerRow | undefined {
    const row = answer?.rows[0]
    // Корінь з відомим id: виняток бар'єра скоупу R — до write-back, щоб
    // рядок R не судив знімок, у якого R ще немає (§6.2, правило 4). Ключ
    // винятку — id кореня з відповіді, не вид скоупу.
    if (entry.root && row !== undefined) deps.exceptRoot(row.key)
    const skipped =
      answer === undefined || row === undefined
        ? undefined
        : writer.writeBack(
            entry.object,
            [row],
            answer.epoch,
            attempt.readEpoch,
            {
              created: true,
            }
          )
    // Після write-back, за будь-якого результату — вимога знімка прав (§9.3,
    // Р-338-11): права на новий корінь чи їхня відсутність приходять лише
    // знімком. Читання — по виході з `commit`: область запису транспорту не
    // кличе; на прихованій вкладці таймер не спрацював би, а вимогу шлюз
    // допускає (§5.2).
    if (entry.root) {
      deps.requireRights()
      outbox.push(() => deps.readRights())
    }
    return skipped === undefined || skipped.length > 0 ? undefined : row
  }

  /**
   * A mark newer than the start of the attempt (§7.1): a key or pair
   * tombstone, a `hide` of the key, or an eviction horizon — an evicted
   * tombstone may have been the purge of this key, as on the read path
   * (§6.2 rule 1). `settled` then carries no row.
   */
  function marked(entry: JournalEntry, attempt: Attempt): boolean {
    const { epochs } = session
    const since = (id: string) =>
      epochs.buriedOrEvictedSince(id, attempt.readEpoch)
    const id = keyId(entry.object, entry.key)
    return (
      since(id) ||
      epochs.hiddenSince(id, attempt.readEpoch) ||
      (attempt.scope !== undefined &&
        since(pairId(entry.object, attempt.scope)))
    )
  }

  /**
   * The one retry of the version path (§7.1 «Конфлікт», Р-338-6): the key is
   * re-read by key — the card form for a lazy field — and in the `commit`
   * that settles the re-read the cells are checked against the row the
   * re-read answered (not the store, so a key without an owner too). Every
   * cell checked and equal to a row of another version
   * — the same attempt goes once more with that version and the same
   * fields; otherwise it settles `conflict` with the refusal. The
   * mutation stays `pending` meanwhile, the attempt holds the key.
   */
  function rebase(entry: JournalEntry, attempt: Attempt, error: CommandError) {
    const lazy = objectOf(entry.object).lazyFields.some((f) =>
      Object.hasOwn(entry.values ?? {}, f)
    )
    deps.reread(entry.object, entry.key, {
      form: lazy ? "card" : "list",
      onCommit: (outcome) => {
        queueMicrotask(sendQueued)
        // Осідання першого `run`: повтор бере нову оренду.
        unlease(attempt)
        if (!attempt.live && !afterCancel()) {
          attempt.resolve({ ok: false, error })
          release(entry, attempt)
          return
        }
        // Звірка — з рядком відповіді перечитування; без рядка — нічого не
        // звірено.
        const base =
          entry.values === undefined ? undefined : answered(entry, outcome)
        if (base?.checked === true && base.version !== attempt.version) {
          attempt.version = base.version
          dispatch(
            entry,
            attempt,
            judge(entry.object, entry.key, { holder: attempt })
          )
          return
        }
        entry.state = "conflict"
        entry.error = error
        attempt.resolve({ ok: false, error })
        changed(entry)
        release(entry, attempt)
      },
    })
  }

  function fail(
    entry: JournalEntry,
    attempt: Attempt,
    error: CommandError,
    local: boolean
  ) {
    // Рантайм закрито: ні стану, ні перечитування (§7.3).
    if (
      error.code === "command.unavailable" &&
      error.reason === LIMIT_REASONS.disposed
    ) {
      attempt.resolve({ ok: false, error })
      unlease(attempt)
      return
    }
    const policy = policyOf(error)
    if (policy.state === "closed") {
      // `session-changed` закриває рантайм; без нього (ядро саме) запис
      // просто не лишається висіти в журналі.
      commit(() => {
        drop(entry)
        attempt.resolve({ ok: false, error })
        release(entry, attempt)
      }, tokenOf(attempt))
      attempt.resolve({ ok: false, error })
      return
    }
    // Значень з відповіді немає, тож ключ перечитується; ключ без
    // власника перечитувати нема для кого.
    const owned = (objectOf(entry.object).rows.get(entry.key)?.owners ?? 0) > 0
    // Р-338-6: сервер з `beforeWrite` полів не звіряє, а клієнт про нього не
    // знає — тож за відповіддю `version` спроба з базою має один повтор.
    if (
      !local &&
      error.code === "command.conflict" &&
      error.reason === "version" &&
      entry.based &&
      !attempt.rebased
    ) {
      attempt.rebased = true
      rebase(entry, attempt, error)
      return
    }
    // Ключ створення з id клієнта перечитується, хоч рядка в сховищі й
    // немає (§7.3); ключ слота кореня — лише адреса в журналі: id кореня
    // невідомий, тож перечитувати нічого (§7.3, рядок `unavailable`).
    const rereads =
      policy.reread && !entry.root && (owned || entry.action === "create")
    // Позначку `stale-client` наступник черги мусить побачити на своєму
    // старті (відмова без транспорту), тож ключ звільняється після неї.
    const marks = policy.stale && !local
    commit((writer) => {
      if (entry.action === "create")
        settleCreate(writer, entry, attempt, undefined)
      unlease(attempt)
      entry.state = policy.state as MutationState
      entry.error = error
      attempt.resolve({ ok: false, error })
      changed(entry)
      // Без перечитування підтвердження наступник стартує в цьому ж `commit`.
      if (!rereads && !marks) release(entry, attempt)
    }, tokenOf(attempt))
    attempt.resolve({ ok: false, error })
    unlease(attempt)
    if (marks) {
      deps.staleClient(entry.object)
      commit(() => release(entry, attempt), session.token())
    }
    if (rereads) {
      const lazy = objectOf(entry.object).lazyFields.some((f) =>
        Object.hasOwn(entry.values ?? {}, f)
      )
      // Наступник черги стартує в `commit` осідання перечитування чи на
      // його строку `REREAD_TIMEOUT_MS` (§7.1 «Черга ключа»).
      deps.reread(entry.object, entry.key, {
        form: lazy ? "card" : "list",
        onCommit: () => {
          release(entry, attempt)
          queueMicrotask(sendQueued)
        },
      })
    }
  }

  /**
   * Inside a `commit`: starts an attempt of the entry — a fresh `update`, a
   * `retry` or the next mutation of the key queue; its `run` leaves after
   * the `commit`. The admission judges it here, with the pre-check of its
   * inherited base (§7.1): a diverged base settles `conflict` without a
   * `run`.
   */
  function begin(entry: JournalEntry, attempt: Attempt) {
    const queue = queueFor(entry.object, entry.key)
    attempt.readEpoch = session.epochs.now()
    attempt.scope = startScope(entry)
    entry.attempt = attempt
    entry.statuses.clear()
    entry.error = undefined
    // Старт звіряє клітинки: перерахунку бази від попередників (скасування)
    // вони вже не потребують, а запис не тримає попередників у пам'яті.
    entry.before = []
    // Стертий запис не стартує (І6): значень для `run` немає.
    if (entry.values === undefined) {
      erased(entry)
      return
    }
    const base = baseOf(entry)
    const admitted = judge(entry.object, entry.key, {
      diverged: base.diverged,
    })
    // Інваріант (§7.1): спроба з базою не шле версії, під якою клітинку не
    // звірено з підтвердженим рядком. Незвірена клітинка (лінива відсутня чи
    // застаріла; рядок не підтверджено — немає, прихований, з позначкою епохи
    // чи новішої версії, іншої епохи чи поточна невідома) — спершу
    // перечитування ключа формою картки й звірка з його відповіддю.
    if (admitted.answer === "start" && entry.based && !base.checked) {
      entry.state = "pending"
      queue.busy = attempt
      changed(entry)
      // Читання йде після `commit`: область запису транспорту не кличе.
      outbox.push(() => confirm(entry, attempt))
      return
    }
    proceed(entry, attempt, base, admitted)
  }

  /**
   * The start re-read of an unchecked cell (§7.1 «версія спроби»): the key
   * in card form; in the `commit` that settles it the cells are checked
   * against the answer row. No row — failed, cancelled or timed out,
   * discarded, refused by the gate, the key gone — the attempt settles
   * `failed` with `retry` and sends nothing. The attempt holds the key
   * meanwhile and stays `pending`.
   */
  function confirm(entry: JournalEntry, attempt: Attempt) {
    if (!attempt.live) {
      // Скасовано чи закрито між `commit` і читанням.
      attempt.resolve({
        ok: false,
        error: new DataError("data.mutation-erased"),
      })
      if (queueOf(entry.object, entry.key)?.busy === attempt)
        commit(() => release(entry, attempt), session.token())
      return
    }
    deps.reread(entry.object, entry.key, {
      form: "card",
      onCommit: (outcome) => {
        queueMicrotask(sendQueued)
        // Скасовано чи стерто до відправлення `run` (§6.5).
        if (!attempt.live && !afterCancel()) {
          attempt.resolve({
            ok: false,
            error: new DataError("data.mutation-erased"),
          })
          release(entry, attempt)
          return
        }
        if (entry.values === undefined) {
          erased(entry)
          release(entry, attempt)
          return
        }
        const base = answered(entry, outcome)
        if (!base.diverged && !base.checked) {
          entry.state = "failed"
          entry.error = BASE_UNREAD
          attempt.resolve({ ok: false, error: BASE_UNREAD })
          changed(entry)
          release(entry, attempt)
          return
        }
        const admitted = judge(entry.object, entry.key, {
          diverged: base.diverged,
          holder: attempt,
        })
        proceed(entry, attempt, base, admitted)
      },
    })
  }

  /** Inside a `commit`: the attempt after its base check — a conflict or its `run`. */
  function proceed(
    entry: JournalEntry,
    attempt: Attempt,
    base: Base,
    admitted: WriteAnswer
  ) {
    // Закриття осідає спробу саме; `queue` і `defer` тут неможливі: ключ
    // вільний чи тримає його ця спроба, а умов ТЧ `update` не має.
    if (admitted.answer === "refuse") return
    if (
      admitted.answer === "refuse-state" &&
      admitted.condition === "base-diverged"
    ) {
      entry.state = "conflict"
      entry.error = BASE_DIVERGED
      attempt.resolve({ ok: false, error: BASE_DIVERGED })
      changed(entry)
      release(entry, attempt)
      return
    }
    attempt.version = base.version
    entry.state = "pending"
    queueFor(entry.object, entry.key).busy = attempt
    changed(entry)
    if (defects.has("predict-before-answer")) {
      // Дефект самотесту: значення мутації в рядку сховища до відповіді.
      const e = objectOf(entry.object).rows.get(entry.key)
      if (e?.row !== undefined)
        e.row = {
          ...e.row,
          versionEpoch: heldEpoch(e.row.versionEpoch),
          values: { ...e.row.values, ...entry.values },
        }
    }
    dispatch(entry, attempt, admitted)
  }

  /**
   * Inside a `commit`: queues the `run` of the attempt to go after it. Close
   * between the `commit` and the send has already settled the attempt; values
   * erased meanwhile (a listener of that `commit`'s notification) settle it
   * as erased without a `run` rather than send an empty `update`; a cancel
   * there sends no `run` either but frees the key: no answer would.
   */
  function dispatch(
    entry: JournalEntry,
    attempt: Attempt,
    admitted: WriteAnswer
  ) {
    outbox.push(() => {
      if (!attempt.live) {
        attempt.resolve({
          ok: false,
          error: new DataError("data.mutation-erased"),
        })
        if (queueOf(entry.object, entry.key)?.busy === attempt)
          commit(() => release(entry, attempt), session.token())
        return
      }
      if (entry.values !== undefined) {
        send(entry, attempt, admitted)
        return
      }
      commit(() => {
        erased(entry)
        release(entry, attempt)
      }, session.token())
    })
  }

  /**
   * The actions of a journal entry (§6.5): `failed` — `retry`, `cancel`;
   * `conflict` — `cancel`; `unknown` — `dismiss`; a `removed` row —
   * `cancel` of `pending` too. One table for the row view and the host
   * status; an action of an attempt that is no longer the entry's does
   * nothing.
   */
  function actionsOf(entry: JournalEntry, removed: boolean, hidden: boolean) {
    const { state, attempt } = entry
    const canCancel =
      state === "failed" ||
      state === "conflict" ||
      (removed && state === "pending")
    const canRetry =
      state === "failed" && entry.values !== undefined && !hidden && !removed
    return {
      ...(canRetry ? { retry: () => retry(entry, attempt) } : {}),
      ...(canCancel ? { cancel: () => cancel(entry, attempt) } : {}),
      ...(state === "unknown"
        ? { dismiss: () => dismiss(entry, attempt) }
        : {}),
    }
  }

  function buildView(entry: JournalEntry, e: RowEntry): RowMutation {
    const { state, attempt } = entry
    return Object.freeze({
      id: attempt.id,
      // За `await` запис у черзі рядок показує як `pending` (§7.2, крок 1).
      state: state === "queued" ? "pending" : state,
      ...(entry.error === undefined ? {} : { error: entry.error }),
      ...actionsOf(
        entry,
        e.removed !== undefined,
        e.stale.hidden !== undefined
      ),
    })
  }

  /**
   * «Скасувати» (§6.5): the mutation leaves the journal; the mutations of
   * the key queue that have not started recompute their cells without it
   * (§7.1 «Черга ключа»).
   */
  function cancel(entry: JournalEntry, attempt: Attempt) {
    if (!held(entry, attempt)) return
    commit(() => {
      attempt.live = false
      attempt.outside.acknowledged = true
      entry.cancelled = true
      drop(entry)
      rebaseQueued(entry.object, entry.key)
    }, session.token())
  }

  /**
   * «Скасувати показ» of `unknown` (§6.5): the mutation leaves the journal,
   * but its cells stay with its successors — its `run` may have committed.
   */
  function dismiss(entry: JournalEntry, attempt: Attempt) {
    if (!held(entry, attempt)) return
    commit(() => {
      attempt.live = false
      attempt.outside.acknowledged = true
      drop(entry)
    }, session.token())
  }

  function retry(entry: JournalEntry, attempt: Attempt): Mutation | undefined {
    const e = objectOf(entry.object).rows.get(entry.key)
    const admitted = judge(entry.object, entry.key, {})
    if (
      !held(entry, attempt) ||
      entry.state !== "failed" ||
      entry.values === undefined ||
      e?.stale.hidden !== undefined ||
      e?.removed !== undefined ||
      admitted.answer === "refuse"
    )
      return undefined
    const next = newAttempt(entry)
    next.entry = entry
    commit(() => {
      // Повтор — нова мутація: стан відмови осідає термінальним.
      attempt.outside.acknowledged = true
      if (admitted.answer !== "queue") {
        begin(entry, next)
        return
      }
      // Повтор — нова спроба ключа: поки ключ тримає перечитування
      // підтвердження відмови, вона чекає в черзі (§7.1 «Черга ключа»).
      entry.attempt = next
      entry.state = "queued"
      entry.error = undefined
      changed(entry)
    }, session.token())
    return mutationOfAttempt(next)
  }

  return {
    update(object, key, values, options) {
      const o = objectOf(object)
      const expectedVersion = (options as Partial<UpdateOptions> | undefined)
        ?.expectedVersion
      if (
        typeof expectedVersion !== "number" ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 1
      )
        throw new DataError("data.version-required")
      // Ім'я поза каталогом — дефект викликача: синхронно, до журналу й
      // транспорту, а не відмовою `settled`. Значення, що не кодується, —
      // відмова `command.invalid` з `path` (§7.3), її дає спроба.
      const mapped = operationToWire(index, {
        action: "update",
        object: o.ref,
        id: key,
        expectedVersion,
        values,
      })
      if (!mapped.ok && "unknown" in mapped)
        throw new TypeError(`update: ${object} has no such attribute`)
      const baseValues = (options as Partial<UpdateOptions>).baseValues
      const based = baseValues !== undefined
      // Поле без клітинки не звірити й не покласти в `expectedValues`: така
      // база — помилка викликача, до журналу й транспорту.
      if (
        based &&
        !Object.keys(values).every((f) => Object.hasOwn(baseValues, f))
      )
        throw new TypeError(
          "update: baseValues must cover every field of values"
        )
      const queue = queueOf(object, key)
      // Живі попередники черги ключа (§7.1): їхні значення — клітинки
      // полів, які вони несуть.
      const before = (queue?.entries ?? [])
        .filter(
          (p) =>
            (p.state === "pending" || p.state === "queued") &&
            p.values !== undefined
        )
        .reverse()
      // Хост чує `ok` лише з відповіді сервера на `run` цієї спроби, і
      // `run` несе кожне дане поле (§7.1): поле, рівне базі, теж іде —
      // чи значення між базою й сервером підтверджене, знає лише сервер.
      const sent = Object.freeze({ ...values })
      const base = {
        baseValues: based ? Object.freeze({ ...baseValues }) : undefined,
        based,
        before,
      }
      const cells = cellsOf({ ...base, values: sent })
      // Стан запису — не помилка викликача: та сама форма відмови, що й від
      // сервера (`settled` з `failed`), без журналу й транспорту (§7.1).
      const admitted = judge(object, key, { fresh: sent })
      const refusal = refusedNew(admitted)
      if (refusal !== undefined) return refusal
      const queued = admitted.answer === "queue"
      const attempt = newAttempt({
        object,
        key,
        action: "update",
        root: false,
        values: sent,
      })
      const entry: JournalEntry = {
        object,
        key,
        action: "update",
        mark: undefined,
        root: false,
        creatorMember: undefined,
        policy: "await",
        values: sent,
        ...base,
        expectedVersion,
        cells,
        cancelled: false,
        state: queued ? "queued" : "pending",
        error: undefined,
        attempt,
        views: new Map(),
        statuses: new Map(),
      }
      attempt.entry = entry
      commit(() => {
        if (!queued) {
          place(entry)
          begin(entry, attempt)
          return
        }
        // Ключ зайнятий: запис чекає в черзі, не злитий з попереднім (§7.1).
        const queue = queueFor(object, key)
        queue.entries.push(entry)
        count++
        if (queue.entries[0] === entry) changed(entry)
      }, session.token())
      return mutationOfAttempt(attempt)
    },

    create(object, values, options) {
      const o = objectOf(object)
      // Ознака кореня з власним ядром створення — з каталогу (§7.1).
      const root = o.entry.rootCreate === true
      const creatorMember = (options as Partial<CreateOptions> | undefined)
        ?.creatorMember
      // `creatorMember` поза коренем з творцем — помилка викликача (§7.1).
      if (
        creatorMember !== undefined &&
        o.entry.creatorMembership === undefined
      )
        throw new TypeError(
          `create: ${object} takes no creatorMember (not a scope root with a creator)`
        )
      // Id дає клієнт; у кореня — лише ключ слота журналу, на дріт не йде.
      const key = crypto.randomUUID()
      const mapped = operationToWire(index, {
        action: "create",
        object: o.ref,
        ...(root ? {} : { id: key }),
        values,
        ...(creatorMember === undefined ? {} : { creatorMember }),
      })
      if (!mapped.ok && "unknown" in mapped)
        throw new TypeError(`create: ${object} has no such attribute`)
      const sent = Object.freeze({ ...values })
      const admitted = judge(object, key, { fresh: sent })
      const refusal = refusedNew(admitted)
      if (refusal !== undefined) return refusal
      const shape = {
        object,
        key,
        action: "create" as const,
        mark: undefined,
        root,
        values: sent,
      }
      const attempt = newAttempt(shape)
      const entry: JournalEntry = {
        ...shape,
        creatorMember:
          creatorMember === undefined
            ? undefined
            : Object.freeze({ ...creatorMember }),
        policy: "await",
        baseValues: undefined,
        based: false,
        before: [],
        // Версії в рядка ще немає: `create` її не шле.
        expectedVersion: 0,
        cells: new Map(),
        cancelled: false,
        state: "pending",
        error: undefined,
        attempt,
        views: new Map(),
        statuses: new Map(),
      }
      attempt.entry = entry
      commit(() => {
        place(entry)
        begin(entry, attempt)
      }, session.token())
      return mutationOfAttempt(attempt)
    },

    markDeletion(object, key, mark, options) {
      const o = objectOf(object)
      const expectedVersion = (
        options as Partial<MarkDeletionOptions> | undefined
      )?.expectedVersion
      if (
        typeof expectedVersion !== "number" ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 1
      )
        throw new DataError("data.version-required")
      const mapped = operationToWire(index, {
        action: "markDeletion",
        object: o.ref,
        id: key,
        expectedVersion,
        mark,
      })
      if (!mapped.ok && "unknown" in mapped)
        throw new TypeError(`markDeletion: ${object} has no such attribute`)
      // Позначка не несе полів: клітинок і бази немає, лише версія (§7.1).
      const sent = Object.freeze({})
      const admitted = judge(object, key, {
        fresh: sent,
        action: "markDeletion",
      })
      const refusal = refusedNew(admitted)
      if (refusal !== undefined) return refusal
      const queued = admitted.answer === "queue"
      const shape = {
        object,
        key,
        action: "markDeletion" as const,
        root: false,
        values: sent,
      }
      const attempt = newAttempt(shape)
      const entry: JournalEntry = {
        ...shape,
        mark,
        creatorMember: undefined,
        policy: "await",
        baseValues: undefined,
        based: false,
        before: [],
        expectedVersion,
        cells: new Map(),
        cancelled: false,
        state: queued ? "queued" : "pending",
        error: undefined,
        attempt,
        views: new Map(),
        statuses: new Map(),
      }
      attempt.entry = entry
      commit(() => {
        if (!queued) {
          place(entry)
          begin(entry, attempt)
          return
        }
        const queue = queueFor(object, key)
        queue.entries.push(entry)
        count++
        if (queue.entries[0] === entry) changed(entry)
      }, session.token())
      return mutationOfAttempt(attempt)
    },

    mutationOf(object, key, e) {
      const entry = entryOf(object, key)
      if (entry === undefined) return undefined
      const flags = `${e.removed !== undefined}/${e.stale.hidden !== undefined}`
      let view = entry.views.get(flags)
      if (view === undefined) {
        view = buildView(entry, e)
        entry.views.set(flags, view)
      }
      return { policy: entry.policy, view }
    },

    erase(object, key) {
      const queue = queueOf(object, key)
      if (queue !== undefined) eraseQueue(queue)
    },

    eraseScope(object, scope) {
      // Скоуп — факт ключа, а не запису: черга, чий хоч один запис може
      // бути в парі (скоуп спроби той самий чи невідомий), стирається вся.
      for (const queue of journal.get(object)?.values() ?? []) {
        // `create` кореня до відповіді не належить жодній наявній парі: його
        // скоуп — новий id кореня.
        const inPair = queue.entries.some(
          (entry) =>
            entry.values !== undefined &&
            !entry.root &&
            (entry.attempt.scope === undefined || entry.attempt.scope === scope)
        )
        if (inPair) eraseQueue(queue)
      }
    },

    close(reason) {
      // Спроби черги створено разом із записом, тож закриття осідає й їх.
      const error = closedError(reason)
      for (const attempt of [...unsettled])
        attempt.resolve({ ok: false, error })
      journal.clear()
      count = 0
      // Закриття — поза `commit`: хости дізнаються про осідання одразу.
      notify()
    },

    size: () => count + unsettled.size,

    keyBusy: (object, key) => queueOf(object, key)?.busy !== undefined,

    entries: () =>
      [...entriesOf()].map((entry) => ({
        object: entry.object,
        key: entry.key,
        id: entry.attempt.id,
        policy: entry.policy,
        state: entry.state,
        erased: entry.values === undefined,
      })),
  }
}
