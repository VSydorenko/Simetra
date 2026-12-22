import {
  LIMIT_REASONS,
  operationToWire,
  headerWriteFields,
  isRetryable,
  sectionLineFields,
  type CatalogEntry,
  type CatalogIndex,
  type CommandError,
  type Operation,
  type Reconciliation,
  type WriteFate,
} from "simetra/model"
import {
  DataError,
  count as countOf,
  ident,
  namesOf,
  what,
  type Ident,
  type What,
} from "../errors"
import {
  closedError,
  closedMutation,
  isClosedError,
  nextMutationId,
} from "./closed-mutation"
import { NO_DEFECTS, type Defects } from "./defects"
import { heldEpoch, markedSince } from "./epoch"
import {
  outside,
  outsideStatus,
  recordAction,
  recordExit,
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
  visibleRow,
  type RowEntry,
} from "./object-store"
import { sectionConfirmed, type SectionEntry } from "./section-store"
import type { Scope, Session } from "./session"
import { NO_FIELD_MUTATIONS, equalValue, type RowViews } from "./snapshot"
import type { CoreRunResult, StoreSource, WriteLease } from "./source"
import {
  NO_WRITE_FACTS,
  admitWrite,
  type WriteAnswer,
} from "./sync/write-admission"
import { fateAtClose, fateOf, notSent } from "./write-fate"
import type {
  ClosedError,
  CloseReason,
  CoreLogEntry,
  FieldMutation,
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

/**
 * What the requester of «section confirmed before a write» hears (sync kernel
 * spec §5.2): `confirmed` — an own read of the section proved it; `gave-up` —
 * the retry budget ran out or the section can no longer be read (released,
 * purged, owner removed, stale object, discard limit): the write settles
 * `conflict`.
 */
export type SectionOutcome = "confirmed" | "gave-up"

/** The cells of a mutation checked against one row (`client-write.md` «`update`: база — клітинки й версія»). */
interface Base {
  readonly diverged: boolean
  /** Every cell was compared with the row. */
  readonly checked: boolean
  /** The `expectedVersion` the attempt sends. */
  readonly version: number
}

/*
 * Журнал власних мутацій (`docs/architecture/client-write.md`): `update` і
 * `create` з політикою `await`, без рядків у журналі — показ бере
 * підтверджений рядок сховища, а журнал дає рядку лише стан і дії. Мутації
 * одного ключа — черга ключа (`client-write.md` «Черга ключа запису й доказ бази»): наступна стартує лише в `commit`, що
 * осідає попередню разом з її перечитуванням підтвердження. Кожна зміна
 * журналу — усередині `commit`, тож разом із записом рядка вона дає одне
 * сповіщення.
 */

/** The options of `update` (`docs/architecture/client-write.md` «`update`: база — клітинки й версія»). */
export interface UpdateOptions {
  /** The confirmed version of the key the edit is based on. */
  readonly expectedVersion: number
  /**
   * The value of each field of `values` when the edit began (its base
   * cell, in the main language); a field without one is `DataError`
   * `data.base-values-incomplete`. Every given field is sent, even one equal to its base: only the
   * server's answer to the attempt's own `run` settles it `ok` (`client-write.md` «`update`: база — клітинки й версія»). The
   * cells are checked
   * against the confirmed row — or the answer of a re-read by key — before
   * the attempt and go on the wire as `expectedValues`; without a row to
   * check them the attempt settles `failed` without a `run`; a version
   * refusal gets one retry over a re-read row whose cells still match.
   * Without it — the explicit draft mode — every given field is sent too;
   * the cells are only those inherited from earlier queued mutations of the
   * key, and the attempt sends the row version only when every sent field
   * has such a cell checked against the row, otherwise the version the
   * server answered for the write of the nearest live predecessor that
   * settled `ok` with a proved base (`client-write.md` «Черга ключа запису й доказ бази»), and without one
   * `expectedVersion`.
   */
  readonly baseValues?: Values
}

/** The options of `markDeletion` (`docs/architecture/client-write.md`): the version path only. */
export interface MarkDeletionOptions {
  /**
   * The confirmed version of the key the mark is based on. Behind a live
   * predecessor in the key queue the mark sends the version the server
   * answered for the write of the nearest one that settled `ok`, when its
   * chain proves no foreign write since this version (`client-write.md` «Черга ключа запису й доказ бази»).
   */
  readonly expectedVersion: number
}

/** The options of `updateLine` (`docs/architecture/client-write.md` «Дельта ТЧ»). */
export interface UpdateLineOptions {
  /**
   * The value of each field of `values` in the line when the edit began (its
   * base cell); a field without one is `DataError` `data.base-values-incomplete`. The cells are checked
   * against the line in the confirmed section before the attempt: a
   * difference settles `conflict` without a `run`.
   */
  readonly baseValues: Values
}

/** The options of `create` (`docs/architecture/client-write.md`, «`create` кореня виду скоупу»). */
export interface CreateOptions {
  /**
   * The creator's membership row of a new scope kind root, by the logical
   * names of the membership catalog; only for an entry with
   * `creatorMembership`, otherwise `DataError` `data.creator-member-not-taken`.
   */
  readonly creatorMember?: Values
}

/** The journal of own mutations of one core. */
export interface Overlay {
  /**
   * Starts an `update` (`docs/architecture/client-write.md`). Throws synchronously, before the
   * journal and the transport, only for a caller error, as a `DataError`:
   * `data.unknown-object` for a name outside the catalog,
   * `data.base-values-incomplete` for `baseValues` that do not cover every
   * field of `values`, `data.version-required`. A refusal
   * by the write state — `data.journal-full` — is a mutation that settles
   * with that `DataError` and stays `refused`, the
   * journal and the row unchanged. A key
   * whose attempt is in flight or not yet confirmed takes the mutation into
   * its queue (`queued`); it starts once the one before it settles. The confirmed row
   * of the own write (its `run` answer or the confirmation re-read) is judged
   * by the filter of every live `full` and `window` view of the object that
   * holds the key, once the key queue empties with no refusal left
   * unresolved (while a successor waits or a refusal awaits `cancel`,
   * `dismiss` or `retry`, the row stays): a view whose filter refuses it drops the row without a
   * re-read, one that still accepts it but whose sort field changed keeps it
   * in place and gets `needsRefresh`.
   */
  update(
    object: ObjectName,
    key: Key,
    values: Values,
    options: UpdateOptions
  ): Mutation
  /**
   * Starts a `create` with the `await` policy (`docs/architecture/client-write.md`): the writer
   * generates the id (`crypto.randomUUID`) and `values` never carry the key,
   * except for a scope kind root, whose id T3 generates; the values go as
   * given, `create` fills none. The confirmed
   * row of the answer becomes, once and first, part of every live `full` and
   * `window` view of the object whose filter accepts it — unless its pair was
   * purged or denied since the start of the attempt. Throws synchronously
   * only for a caller error, as a `DataError`: `data.unknown-object` for a
   * name outside the catalog, `data.field-not-writable` for the key or the
   * version of the row in `values` or in `creatorMember`, or for an
   * attribute without the insert grant in either,
   * `data.creator-member-not-taken` for `creatorMember` on an entry without
   * `creatorMembership`.
   */
  create(object: ObjectName, values: Values, options?: CreateOptions): Mutation
  /**
   * Starts a `markDeletion` with the `await` policy (`docs/architecture/client-write.md`): by id
   * and version, no cells (the version path only); behind a live
   * predecessor in the key queue with a proved base the version comes from
   * its answer. It always sends a `run`,
   * even when the mark equals the current value, and settles `ok` only from
   * the server's answer to it; it goes through the key queue and the write
   * admission like `update`, and a failed one is replaced only by another
   * `markDeletion`. The confirmed row of the own write is judged once the key
   * queue empties and no refusal is left unresolved, as for `update`: a view whose filter refuses it drops the
   * row without a re-read. Throws synchronously, before the journal and the
   * transport, only for a caller error, as a `DataError`: `data.unknown-object` for a
   * name outside the catalog, `data.version-required`.
   */
  markDeletion(
    object: ObjectName,
    key: Key,
    mark: boolean,
    options: MarkDeletionOptions
  ): Mutation
  /**
   * Starts a line delta of a tabular section (`docs/architecture/client-write.md`
   * «Дельта ТЧ»). The contract, the synchronous errors included, is the one of
   * `DataWriter.addLine` (`data/data-writer.ts`).
   */
  addLine(
    object: ObjectName,
    owner: Key,
    section: string,
    line: Key,
    values: Values
  ): Mutation
  /** {@link addLine}: the changed fields of one line with their bases. */
  updateLine(
    object: ObjectName,
    owner: Key,
    section: string,
    line: Key,
    values: Values,
    options: UpdateLineOptions
  ): Mutation
  /** {@link addLine}: removes one line. */
  removeLine(
    object: ObjectName,
    owner: Key,
    section: string,
    line: Key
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
  /** Key queues the journal index holds, with or without a mutation (inspection). */
  queues(): number
  /** The mutations in the journal, each key queue in order (inspection). */
  entries(): JournalInspection[]
  /**
   * Whether an attempt of the key is in flight or its confirmation re-read
   * has not settled: a new mutation of the key waits in its queue
   * (inspection).
   */
  keyBusy(object: ObjectName, key: Key): boolean
  /**
   * Whether the key queue holds a mutation in any state or a confirmed own
   * write still waiting to be judged (`client-data.md` «Стани рядка й правило стабільності»). A change of the answer always
   * touches the row views of the key.
   */
  ownPending(object: ObjectName, key: Key): boolean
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
 * One attempt of a mutation: one `run` (`client-write.md` «Спроба й write-back»), plus at most one more after
 * a version refusal (the retry of the version path) under the same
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
  /** The one retry of the version path was taken (`client-write.md` «Конфлікт»). */
  rebased: boolean
  token: GenerationToken
  /** The journal entry the attempt is of; `undefined` until it is made. */
  entry: JournalEntry | undefined
  readonly settled: Promise<MutationResult>
  /**
   * The write lease of the `run` in flight (`realtime.md` «Свіжість після розриву»): held from the send
   * to the `commit` of its settle; a retry of the version path takes a new one.
   */
  lease: WriteLease | undefined
  /** What `settled` resolved with: the status reads it synchronously. */
  result: MutationResult | undefined
  /**
   * A line delta waits for «section confirmed before a write» (sync kernel
   * spec §5.2): lifts the requirement with the attempt; `undefined` — none
   * stands for it.
   */
  lift: (() => void) | undefined
  /** The full array of lines the delta sends, built at its start. */
  lines: readonly Values[] | undefined
  /**
   * The delta's `run` committed: the header row of its answer (`undefined` —
   * none), the epoch of the answer and the stored values before it. The
   * attempt waits for the re-read of the section before it settles (`client-write.md`
   * «Спроба й write-back»); the row is written in the `commit` of that settle.
   */
  ran:
    | {
        readonly row: ServerRow | undefined
        readonly epoch: Extract<CoreRunResult, { ok: true }>["epoch"]
        readonly prior: Values | undefined
      }
    | undefined
  /** The status of the mutation once it is outside the journal. */
  readonly outside: Outside
  /** The attempt was handed to `source.run` at least once; never reset. */
  sent: boolean
  /**
   * The fate of the last answer to its `run` (`applied` for an `ok`);
   * `undefined` before it and while a re-send is in flight. The close reads it.
   */
  answered: WriteFate | undefined
  /**
   * The `key` of an `ok` result: the key of the
   * entry; a root `create` has none until its answer names the root.
   */
  key: Key | undefined
  resolve(result: Settle): void
}

/**
 * What a settle path hands {@link Attempt.resolve}: the `key` and the slot
 * rule of `rows` are added there, once for every path.
 */
type Settle =
  | { readonly ok: true; readonly rows: readonly (ServerRow | undefined)[] }
  | Extract<MutationResult, { ok: false }>

/** The state a refusal leaves in the journal. */
type RefusedState = Exclude<MutationState, "pending">

/**
 * How one attempt settles (`settle` in {@link createOverlay}). `withdrawn` —
 * the section requirement and the lease go, and `settled` resolves with the
 * result the place gives; the journal is not touched: the entry has already
 * left it, or stays in it as it is.
 */
type Outcome =
  | {
      readonly kind: "ok"
      readonly rows: Extract<Settle, { ok: true }>["rows"]
      /** The own write confirmed its row: it waits to be judged. */
      readonly confirmed?: ConfirmedWrite | undefined
    }
  | {
      readonly kind: "refused"
      readonly state: RefusedState
      readonly error: CommandError
    }
  | { readonly kind: "erased" }
  | { readonly kind: "closed"; readonly error: ClosedError }
  | { readonly kind: "withdrawn"; readonly result: Settle }

/** The confirmed values of an own write and the stored ones before it. */
interface ConfirmedWrite {
  readonly prior: Values | undefined
  readonly values: Values
}

/**
 * The own mutation of a row view: its write mode, its actions and the field
 * mutations of the key queue.
 */
export interface OwnMutation {
  readonly policy: WritePolicy
  readonly view: RowMutation
  readonly fields: Readonly<Record<string, FieldMutation>>
}

/** The line of a tabular section a delta addresses. */
interface LineDelta {
  readonly section: string
  readonly line: Key
}

/** How an entry left its key queue; `retry` is no exit: the entry stays. */
type ExitKind =
  "committed" | "cancelled" | "dismissed" | "replaced" | "erased" | "closed"

/** What an exit of its kind means for the host and for the key queue. */
interface ExitRule {
  /** The user acted on the mutation: its host status is terminal. */
  readonly byUser: boolean
  /** The mutations made after the entry still take its cells and version. */
  readonly feeds: boolean
}

/*
 * Клітинок не дають лише скасований і замінений: їхнього значення не
 * підтверджено, і користувач від нього відмовився. `dismissed` дає: `run`
 * мутації `unknown` міг закомітитись (`client-write.md` «Черга ключа запису й
 * доказ бази»).
 */
const EXITS: Readonly<Record<ExitKind, ExitRule>> = {
  committed: { byUser: false, feeds: true },
  cancelled: { byUser: true, feeds: false },
  dismissed: { byUser: true, feeds: true },
  replaced: { byUser: true, feeds: false },
  erased: { byUser: false, feeds: true },
  closed: { byUser: false, feeds: true },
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
  readonly action:
    | "update"
    | "create"
    | "markDeletion"
    | "addLine"
    | "updateLine"
    | "removeLine"
  /** The mark of a `markDeletion`; `undefined` for the other actions. */
  readonly mark: boolean | undefined
  /**
   * The line a delta addresses (`client-write.md` «Дельта ТЧ»); `undefined` for the
   * header actions. Its `values` are the fields of that line, never of the
   * header: cells and «Перезаписати» match by (section, line, field).
   */
  readonly delta: LineDelta | undefined
  /** A `create` of a scope kind root: no id is sent (P4 spec §6.13). */
  readonly root: boolean
  /** The `creatorMember` of a root `create`. */
  readonly creatorMember: Values | undefined
  /** The write mode: the row view reads the shown values through it. */
  readonly policy: WritePolicy
  /**
   * The sent fields: every field the caller gave (`client-write.md` «`update`: база — клітинки й версія»). `undefined` —
   * erased by a purge or `removed`: no `retry`, no start.
   */
  values: Values | undefined
  /** The caller's `baseValues`. */
  readonly baseValues: Values | undefined
  /**
   * The version the attempt sends without a checked cell: the caller's, or —
   * fixed at the first start, only with a proved base — the version the
   * server answered for the write of the nearest live predecessor in the
   * key queue (`client-write.md` «Черга ключа запису й доказ бази»).
   */
  expectedVersion: number
  /**
   * The base cells of the sent fields (`client-write.md` «`update`: база — клітинки й версія»):
   * the value of the nearest live predecessor in the key queue that carries
   * the field, else the caller's `baseValues`.
   */
  cells: ReadonlyMap<string, unknown>
  /**
   * The live predecessors in the key queue when the mutation was made,
   * nearest first: its cells come from them until it starts.
   */
  before: readonly JournalEntry[]
  /**
   * The version the server answered for its committed write — the row of the
   * `run` answer, else its change (`client-write.md` «Черга ключа запису й доказ бази»): a successor of the
   * version path sends it.
   */
  writtenVersion: number | undefined
  /**
   * The proved base of its version path (`client-write.md` «Черга ключа запису й доказ бази»): the version
   * its chain of own version-path writes starts from, set when it inherited
   * a version; `undefined` — the version it sent itself.
   */
  provedBase: number | undefined
  /**
   * How the server judged its `update` (`client-write.md` «Черга ключа запису й доказ бази»): the answer of the
   * `run`, next to `writtenVersion`; `undefined` — no answer yet or not an
   * `update`.
   */
  reconciliation: Reconciliation | null | undefined
  /**
   * Only an entry with `baseValues`: the version its nearest live predecessor
   * wrote and the base that predecessor proved, taken at the start. It is no
   * base yet: the chain base is computed after the entry settles, from the
   * version it finally sent.
   */
  link: { readonly writtenVersion: number; readonly base: number } | undefined
  /**
   * How the entry left its key queue; `undefined` — it has not. It is a fact
   * of the entry for its successors, while `Outside` holds the end of one
   * attempt for its host: a `retry` ends the attempt and leaves the entry.
   */
  left: ExitKind | undefined
  /** The caller gave `baseValues`: `expectedValues` on the wire, one retry. */
  readonly based: boolean
  state: JournalState
  error: CommandError | undefined
  attempt: Attempt
  /** Row mutation views by the {@link actionsKey} they were built for. */
  readonly views: Map<string, RowMutation>
  /** Field mutation views by field, of a row with values (`RowView.fields`). */
  readonly carried: Map<string, FieldMutation>
  /** Host statuses (`useMutation`) by the {@link actionsKey} of the store row. */
  readonly statuses: Map<string, MutationStatus>
}

/**
 * What a new mutation brings to its entry; every other field of the entry
 * starts the same for all of them (`admitNew`).
 */
type EntrySpec = Pick<
  JournalEntry,
  "object" | "key" | "action" | "root" | "values" | "expectedVersion"
> &
  Partial<
    Pick<
      JournalEntry,
      | "mark"
      | "delta"
      | "creatorMember"
      | "baseValues"
      | "based"
      | "before"
      | "cells"
    >
  >

/** The actions each journal state gives, over all row variants. */
interface StateActions {
  readonly queued: { readonly cancel?: undefined }
  readonly pending: { readonly cancel?: () => void }
  readonly failed: {
    readonly retry?: (() => Mutation | undefined) | undefined
    readonly cancel: () => void
  }
  readonly conflict: {
    readonly cancel: () => void
    readonly overwrite?: undefined
  }
  readonly unknown: { readonly dismiss: () => void }
}

/**
 * The action table: one row per journal state, so a new state does not compile
 * without its actions.
 */
export type ActionTable = {
  readonly [S in JournalState]: (
    entry: JournalEntry,
    removed: boolean,
    hidden: boolean
  ) => StateActions[S]
}

/**
 * The facts of the store row that change the actions of a journal state:
 * `removed` for `queued` and `pending` (`cancel`),
 * values shown for `failed` and `conflict` (`retry`, `overwrite`), none for
 * `unknown` (`dismiss` in every variant).
 */
function actionsKey(
  state: JournalEntry["state"],
  removed: boolean,
  hidden: boolean
): string {
  switch (state) {
    case "queued":
    case "pending":
      return removed ? "removed" : "kept"
    case "failed":
    case "conflict":
      return removed || hidden ? "no-values" : "values"
    case "unknown":
      return "any"
  }
}

/** The key queue of the journal (`client-write.md` «Черга ключа запису й доказ бази»). */
interface WriteQueue {
  /** The mutations of the key in call order; rows show one by `shownEntry`. */
  readonly entries: JournalEntry[]
  /**
   * The attempt that holds the key: in flight, or settled with its
   * confirmation re-read still open; `undefined` — the key is free.
   */
  busy: Attempt | undefined
  /**
   * A confirmed own write of the current run of the queue waits to be judged
   * by the filter of the views (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»): `before` — the stored row values before
   * the first of them. Judged once, when the queue empties and no refusal
   * (`failed`, `conflict`, `unknown`) awaits the user. `scope` — the
   * stored scope of the confirmed row, `undefined` — unknown: the purge of a
   * pair erases the judge of its scope.
   */
  judge:
    | {
        readonly before: Values | undefined
        readonly values: Values
        readonly scope: string | null | undefined
      }
    | undefined
}

/*
 * Розбіжна база — `conflict` без `run` (`client-write.md` «`update`: база — клітинки й версія»): та сама відповідь, яку дав би
 * CAS за полями сервера (ADR-0096).
 */
const BASE_DIVERGED: CommandError = Object.freeze(
  notSent({ code: "command.conflict", reason: "fields" })
)

/*
 * Перечитування не дало рядка, з яким звірити клітинки (`client-write.md` «`update`: база — клітинки й версія», «Версія спроби»): спроба з
 * базою не йде з версією, під якою клітинку не звірено, — `failed` з
 * повтором, без `run`. Власна причина відрізняє її від недоступного сервера.
 */
const BASE_UNREAD: CommandError = Object.freeze(
  notSent({ code: "command.unavailable", reason: LIMIT_REASONS.baseUnread })
)

/** The write is committed, but its answer writes nothing: `ok` without a row. */
const UNWRITTEN: Outcome = {
  kind: "withdrawn",
  result: { ok: true, rows: [undefined] },
}

/*
 * Відмови дельти рядка ТЧ без `run` (`client-write.md` «Дельта ТЧ»): `conflict` з
 * причиною — передперевірка старту, а не помилка розробника.
 */
/** The owner is `removed` or its pair purged: no section to change. */
const OWNER_REMOVED: CommandError = Object.freeze(
  notSent({ code: "command.conflict", reason: "owner-removed" })
)
/** No own read proved the section within the budget, or none can. */
const SECTION_UNCONFIRMED: CommandError = Object.freeze(
  notSent({ code: "command.conflict", reason: "section-unconfirmed" })
)
/** `updateLine`, `removeLine`: the line is gone (removed in parallel). */
const LINE_MISSING: CommandError = Object.freeze(
  notSent({ code: "command.conflict", reason: "line-missing" })
)
/** `addLine`: the line is already there; no silent second insert. */
const LINE_PRESENT: CommandError = Object.freeze(
  notSent({ code: "command.conflict", reason: "line-present" })
)

/**
 * The priority of a journal state in the row it shows: a refusal that waits for the user outranks the attempts under way.
 */
const RANK: Readonly<Record<JournalState, number>> = {
  conflict: 3,
  failed: 2,
  unknown: 1,
  pending: 0,
  queued: 0,
}

const sameKey = (a: Key, b: Key) => a.toLowerCase() === b.toLowerCase()

/** The same address of fields: the header, or the same line of one section. */
const sameLine = (a: LineDelta | undefined, b: LineDelta | undefined) =>
  a === undefined || b === undefined
    ? a === b
    : a.section === b.section && sameKey(a.line, b.line)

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
 * Стан запису з відмови (`client-write.md` «Помилки»): спершу доля, потім код. Доля не
 * `not_applied` (`applied` — запис стоїть, а рядків і `changes` немає;
 * `unknown` — відповідь загубилась) — стан `unknown`, перечитування ключа,
 * лише `dismiss`: повтор чи повтор версійного шляху дав би дубль запису.
 * `not_applied` — таблиця за кодом: `reread` — перечитати ключ за ключем
 * (лише з власником); `stale` — позначка й запит `version`, без повтору;
 * `close` — сесію закрито, мутація нічого не показує. `unavailable` і
 * `internal` перечитують ключ: рядок міг змінитися поруч, хоч ця спроба й
 * не записала. Чи дає `failed` повтор — вирішує таблиця повторюваних кодів
 * T0 (`isRetryable`), не цей перелік.
 */
interface Policy {
  readonly state: RefusedState | "closed"
  readonly reread: boolean
  readonly stale: boolean
}

function policyOf(error: CommandError): Policy {
  // `session-changed` закриває сесію за будь-якої долі: мутація виходить
  // `dropped`, стан журналу їй не потрібен.
  if (
    error.code === "command.unauthenticated" &&
    error.reason === LIMIT_REASONS.sessionChanged
  )
    return { state: "closed", reread: false, stale: false }
  if (fateOf(error) !== "not_applied")
    return { state: "unknown", reread: true, stale: false }
  switch (error.code) {
    case "command.conflict":
      return { state: "conflict", reread: true, stale: false }
    case "command.forbidden":
    case "command.internal":
    case "command.unavailable":
      return { state: "failed", reread: true, stale: false }
    case "command.stale-client":
      return { state: "failed", reread: false, stale: true }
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
  /**
   * Whether the object is marked stale-client: no write passes
   * (`docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»).
   */
  isStale(object: ObjectName): boolean
  /** A server refusal `stale-client`: `onStaleClient` and a `version` request. */
  staleClient(object: ObjectName): void
  /**
   * Inside the settle `commit` of a scope kind root `create`: puts the rights
   * snapshot requirement on the service target
   * (`docs/architecture/client-data.md` «Кеш прав клієнта» «Свіжість»).
   */
  requireRights(): void
  /**
   * Inside the settle `commit` of a scope kind root `create` whose answer
   * carries the root id R — the key of its answer row, or without a row the
   * id of the one `create` change of the root object in its `changes` —
   * before its write-back: registers the barrier exception for the pairs of
   * scope R (`docs/architecture/client-data.md` «Сховища, власність рядка й
   * версія», «Виняток `create` кореня»).
   */
  exceptRoot(scope: Key): void
  /** Reads the rights snapshot for that requirement; called after the `commit`. */
  readRights(): void
  /** The writer of the scope of a re-read's `commit` (`createWriter`). */
  writerOf(scope: Scope): Writer
  /** Re-reads the key by key (`rereadKey`). */
  reread(object: ObjectName, key: Key, options: RereadOptions): void
  /**
   * Sets «section confirmed before a write» on the held section view of the
   * owner (`CoreInternals.confirmSection`) and returns its lift; `done` may
   * run before the return, inside the caller's `commit`. No requirement —
   * `"unheld"`: no held view; `"purged"`: its pair was purged.
   */
  confirmSection(
    object: ObjectName,
    owner: Key,
    section: string,
    done: (outcome: SectionOutcome) => void
  ): (() => void) | "unheld" | "purged"
  /** A `section` view of the owner's section is held. */
  sectionHeld(object: ObjectName, owner: Key, section: string): boolean
  log(entry: CoreLogEntry): void
  /** `CoreLimits.journalMax`: the journal limit, a key queue included (`client-data.md` «Сховища, власність рядка й версія»). */
  journalMax: number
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
  // Писар поточного `commit`: суд власного запису (`release`) іде в тому
  // самому `commit`, що й осідання, а `release` писаря не отримує.
  let current: Writer | undefined
  const within = <T>(writer: Writer, fn: () => T): T => {
    const outer = current
    current = writer
    try {
      return fn()
    } finally {
      current = outer
    }
  }
  const commit: typeof deps.commit = (fn, token) => {
    const ran = deps.commit((writer) => within(writer, () => fn(writer)), token)
    sendQueued()
    return ran
  }
  /** `onCommit` of a re-read: the same writer for the settle inside it. */
  const atScope =
    (fn: (outcome: RereadOutcome) => void) =>
    (outcome: RereadOutcome, scope: Scope) =>
      within(deps.writerOf(scope), () => fn(outcome))
  const defects = deps.defects ?? NO_DEFECTS
  // Дефект самотесту: відповідь скасованої спроби пишеться — і токеном
  // сесії, бо токен спроби її вже не пропустив би.
  const afterCancel = () => defects.has("answer-after-cancel")
  // Дефект самотесту: стан і `retry` відмови не читають долі — кожна
  // відмова для них `not_applied`.
  const judged = (error: CommandError): CommandError =>
    defects.has("fate-ignored") ? { ...error, fate: "not_applied" } : error
  const tokenOf = (attempt: Attempt) =>
    afterCancel() ? session.token() : attempt.token
  // Індекс журналу — черга ключа (`client-write.md` «Черга ключа запису й доказ бази»): записи ключа в порядку викликів і
  // спроба, що тримає ключ, доки не осяде разом з перечитуванням
  // підтвердження. Межа журналу рахує мутації, а не ключі.
  const journal = new Map<ObjectName, Map<Key, WriteQueue>>()
  let count = 0
  const queueOf = (object: ObjectName, key: Key) =>
    journal.get(object)?.get(key)
  /**
   * The mutation a row of the key shows:
   * the live entry of the key queue in the state of the highest priority —
   * `conflict` > `failed` > `unknown` > `pending` (`queued` shows as
   * `pending`); of equals, the older.
   */
  const shownEntry = (object: ObjectName, key: Key) => {
    let shown: JournalEntry | undefined
    for (const entry of queueOf(object, key)?.entries ?? []) {
      // Строга нерівність: за рівного пріоритету лишається старший запис.
      if (shown === undefined || RANK[entry.state] > RANK[shown.state])
        shown = entry
    }
    return shown
  }
  // Власна мутація чи відкладений суд: одне місце, з якого B2 (#798)
  // читає, чи ключ ще належить журналу.
  const pending = (queue: WriteQueue | undefined) =>
    queue !== undefined &&
    (queue.entries.length > 0 || queue.judge !== undefined)
  const entriesOf = function* () {
    for (const byKey of journal.values())
      for (const queue of byKey.values()) yield* queue.entries
  }
  const queueFor = (object: ObjectName, key: Key): WriteQueue => {
    let byKey = journal.get(object)
    if (byKey === undefined) journal.set(object, (byKey = new Map()))
    let queue = byKey.get(key)
    if (queue === undefined)
      byKey.set(
        key,
        (queue = { entries: [], busy: undefined, judge: undefined })
      )
    return queue
  }
  /**
   * Forgets a key queue with no mutation, no attempt holding the key and no
   * own write waiting to be judged.
   */
  const tidy = (object: ObjectName, key: Key) => {
    const byKey = journal.get(object)
    const queue = byKey?.get(key)
    if (queue === undefined || queue.entries.length > 0) return
    if (queue.busy !== undefined) return
    // Черга лише із судом лишається: інакше суд зник би разом із нею.
    if (queue.judge !== undefined) return
    byKey!.delete(key)
    if (byKey!.size === 0) journal.delete(object)
  }
  /**
   * The settled refusals of a free key a new mutation of these fields
   * replaces (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»): those whose fields it covers; an erased
   * refusal has no fields left, so any new mutation covers it.
   */
  const covered = (
    queue: WriteQueue | undefined,
    action: JournalEntry["action"],
    values: Values,
    delta: LineDelta | undefined
  ) =>
    (queue?.entries ?? []).filter(
      (e) =>
        e.values === undefined ||
        // Позначка не має полів: інакше вона порожньо «покривала» б кожен
        // `update`, і навпаки; відмову заміняє лише така ж дія. Дельта
        // покриває лише дельту того самого рядка: поля — його, не шапки.
        (e.action === action &&
          sameLine(e.delta, delta) &&
          Object.keys(e.values).every((f) => Object.hasOwn(values, f)))
    )
  /** A new mutation of a free key: it replaces the refusals it covers, others stay. */
  const place = (entry: JournalEntry) => {
    const replaced = covered(
      queueOf(entry.object, entry.key),
      entry.action,
      entry.values!,
      entry.delta
    )
    // «Перезаписати» — дія користувача над відмовою. Відкладений суд тут не
    // йде: він чекає нової мутації — її `release`, `cancel` чи `dismiss`.
    for (const settled of replaced) leave(settled, "replaced")
    // Після заміни черга могла піти з індексу (`tidy`): беремо її знову.
    queueFor(entry.object, entry.key).entries.push(entry)
    count++
  }
  // Спроби, чий `settled` ще не розв'язано, — і ті, що вже поза журналом
  // (скасовані в польоті), і ті, що чекають черги: закриття розв'язує всі.
  const unsettled = new Set<Attempt>()

  const touchKey = (object: ObjectName, key: Key) => {
    // Ревізія — лише для ключа зі слотом сховища: рядка без слота не
    // показує жоден вигляд.
    if (objectOf(object).rows.get(key) !== undefined)
      rowViews.touch(object, key)
  }
  const touch = (entry: JournalEntry) => touchKey(entry.object, entry.key)
  const invalidateKey = (object: ObjectName, key: Key) => {
    if (objectOf(object).rows.get(key) !== undefined)
      rowViews.invalidate(object, key)
  }

  /**
   * The one writer of `queue.judge`: a change of `ownPending`
   * touches the key, and a lifted judge lets an empty queue be forgotten.
   */
  const setJudge = (
    object: ObjectName,
    key: Key,
    queue: WriteQueue,
    judge: WriteQueue["judge"]
  ) => {
    const was = pending(queue)
    queue.judge = judge
    // Предикат читають вигляди рядка (B2): зміна без `leave`/`changed` мусить
    // дати нову ревізію, інакше вигляд лишився б на старій відповіді.
    if (pending(queue) !== was) touchKey(object, key)
    // `tidy` у `leave`/`free`/`advance` міг іти, поки суд ще стояв: без
    // цього порожня черга лишилась би в журналі назавжди.
    if (judge === undefined) tidy(object, key)
  }

  const changed = (entry: JournalEntry) => {
    entry.views.clear()
    entry.carried.clear()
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
    // `resolve` живе, доки жива спроба: замикає лише ім'я об'єкта, бо весь
    // аргумент тримав би попередників черги (`before`), яких `begin` відпускає.
    const { object } = entry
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
      lift: undefined,
      lines: undefined,
      ran: undefined,
      outside: outside(id),
      sent: false,
      answered: undefined,
      // Локальний ключ слота кореня — лише адреса журналу, не ключ рядка.
      key: entry.root ? undefined : entry.key,
      resolve(result) {
        if (!unsettled.delete(attempt)) return
        attempt.live = false
        attempt.result = Object.freeze(
          result.ok
            ? {
                ok: true,
                key: attempt.key,
                rows: result.rows.map((row) => shownRow(object, row)),
              }
            : result
        )
        resolve(attempt.result)
        statusChanged()
      },
    }
    unsettled.add(attempt)
    return attempt
  }

  /**
   * The row of an `ok` result by its store slot at the settle: a slot `hidden` or `removed` gives none, as its `RowView`
   * shows no values. The slot is the answer row's key — a root `create`'s
   * entry key is only its local journal slot. No slot (a key without an
   * owner) keeps the row: `marked` already judged it.
   */
  function shownRow(
    object: ObjectName,
    row: ServerRow | undefined
  ): ServerRow | undefined {
    if (row === undefined) return undefined
    const e = objectOf(object).rows.get(row.key)
    return e !== undefined &&
      (e.removed !== undefined || e.stale.hidden !== undefined)
      ? undefined
      : row
  }

  /** A mutation refused by the full journal: `refused`, never sent. */
  const journalFull = (text: What): Mutation =>
    settledMutation(nextMutationId(), {
      ok: false,
      error: new DataError("data.journal-full", text),
    })

  /** The erasure error: names the action and object of the entry, never its key. */
  const erasedError = (action?: Ident, object?: Ident) =>
    new DataError(
      "data.mutation-erased",
      action === undefined || object === undefined
        ? what`A mutation was erased before it started`
        : what`${action} on ${object} was erased before it started`
    )

  /** An attempt that ended before its `run`: the entry is already out. */
  const neverSent = (entry: JournalEntry): Outcome => ({
    kind: "withdrawn",
    result: {
      ok: false,
      error: erasedError(ident(entry.action), ident(entry.object)),
    },
  })

  /**
   * The refusal of a new mutation (`update`, `create`) by the write state
   * before the journal (`client-write.md`, «Мутація»): the close reason of a closed core, else
   * `data.journal-full`; `undefined` — admitted.
   */
  const refusedNew = (
    admitted: WriteAnswer,
    action: Ident,
    object: Ident
  ): Mutation | undefined => {
    if (admitted.answer !== "refuse") return undefined
    return admitted.condition === "closed"
      ? closedMutation(session.closed ?? "disposed")
      : journalFull(
          what`${action} on ${object} was refused: the journal holds ${countOf(deps.journalMax)} mutations`
        )
  }

  /**
   * The one way a new mutation enters the journal (`client-write.md`,
   * «Допуск»): a refusal of the judgement is the result; otherwise the entry
   * is placed and begins, or — the key busy — waits in its queue, not merged
   * with the previous one.
   */
  function admitNew(admitted: WriteAnswer, spec: EntrySpec): Mutation {
    const refusal = refusedNew(admitted, ident(spec.action), ident(spec.object))
    if (refusal !== undefined) return refusal
    const queued = admitted.answer === "queue"
    const attempt = newAttempt(spec)
    const entry: JournalEntry = {
      mark: undefined,
      delta: undefined,
      creatorMember: undefined,
      baseValues: undefined,
      based: false,
      before: [],
      cells: new Map(),
      ...spec,
      policy: "await",
      writtenVersion: undefined,
      provedBase: undefined,
      reconciliation: undefined,
      link: undefined,
      left: undefined,
      state: queued ? "queued" : "pending",
      error: undefined,
      attempt,
      views: new Map(),
      carried: new Map(),
      statuses: new Map(),
    }
    attempt.entry = entry
    commit(() => {
      if (!queued) {
        place(entry)
        begin(entry, attempt)
        return
      }
      const queue = queueFor(entry.object, entry.key)
      queue.entries.push(entry)
      count++
      if (queue.entries[0] === entry) changed(entry)
      // Не-головний запис рядка не змінює, лише проєкцію (`fields`): вигляд
      // застарів, а ревізія шапки — та сама.
      else invalidateKey(entry.object, entry.key)
    }, session.token())
    return mutationOfAttempt(attempt)
  }

  const mutationOfAttempt = (attempt: Attempt): Mutation => {
    const source: MutationStatusSource = {
      status: () => statusOf(attempt),
      subscribe,
    }
    return trackedMutation(attempt.id, attempt.settled, source)
  }

  /**
   * The status of the mutation of an attempt: the
   * state and actions of its journal entry while the attempt is that
   * entry's, head of the key queue or not; outside the journal — by its
   * result and exit (`refused`, `dropped`, `settled`).
   */
  function statusOf(attempt: Attempt): MutationStatus {
    const entry = attempt.entry
    if (entry === undefined || !held(entry, attempt))
      return outsideStatus(attempt.outside, attempt.result, notify)
    const e = objectOf(entry.object).rows.get(entry.key)
    const removed = e?.removed !== undefined
    const hidden = e?.stale.hidden !== undefined
    // Той самий об'єкт, поки публічний статус не змінився (`client-data.md` «Стани рядка й правило стабільності», «Стан мутації для хоста»): ключ — лише
    // факти, що змінюють дії стану; `queued` дій не має.
    const flags =
      entry.state === "queued" ? "" : actionsKey(entry.state, removed, hidden)
    let status = entry.statuses.get(flags)
    if (status === undefined) {
      status = Object.freeze(journalStatus(entry, removed, hidden))
      entry.statuses.set(flags, status)
    }
    return status
  }

  /**
   * The member of a journal entry's status: exactly
   * the actions of its state, the same closures as the row view; an action
   * the row variant does not give is `undefined`.
   */
  function journalStatus(
    entry: JournalEntry,
    removed: boolean,
    hidden: boolean
  ): MutationStatus {
    const id = entry.attempt.id
    if (entry.state === "queued") return { id, state: "queued" }
    const row = buildView(entry, removed, hidden)
    switch (row.state) {
      case "pending":
        return {
          id,
          state: row.state,
          cancel: "cancel" in row ? row.cancel : undefined,
        }
      case "failed":
        return {
          id,
          state: row.state,
          error: row.error,
          retry: "retry" in row ? row.retry : undefined,
          cancel: row.cancel,
        }
      case "conflict":
        return {
          id,
          state: row.state,
          error: row.error,
          cancel: row.cancel,
          overwrite: "overwrite" in row ? row.overwrite : undefined,
        }
      case "unknown":
        return { id, state: row.state, error: row.error, dismiss: row.dismiss }
    }
  }

  /**
   * Inside a `commit`: the one exit of an entry from its key queue (one
   * notification with the row). The judge of the own write, the release of
   * the key and the cells of the successors are the caller's: they differ by
   * the place of the exit, not by its kind.
   */
  function leave(entry: JournalEntry, kind: ExitKind) {
    const queue = queueOf(entry.object, entry.key)
    const at = queue?.entries.indexOf(entry) ?? -1
    // Запис виходить один раз: повторний вихід не міняє ні виду, ні лічильника.
    if (at >= 0) {
      queue!.entries.splice(at, 1)
      count--
      entry.left = kind
      if (EXITS[kind].byUser) recordAction(entry.attempt.outside)
      tidy(entry.object, entry.key)
    }
    touch(entry)
  }

  /**
   * The one settle of an attempt, inside a `commit` unless `withdrawn`: the
   * section requirement and the lease go first, then the state of the entry or
   * its {@link leave}, then `settled`, the judge of the own write and the views
   * of a refusal that stays. The place releases the key: an erasure also comes
   * from the settle of a read, where no write may start.
   */
  function settle(entry: JournalEntry, attempt: Attempt, outcome: Outcome) {
    // Вимога — до `release` місця: наступник ставить свою на ту саму ТЧ.
    attempt.lift?.()
    attempt.lift = undefined
    unlease(attempt)
    switch (outcome.kind) {
      case "ok":
        leave(entry, "committed")
        attempt.resolve({ ok: true, rows: outcome.rows })
        // Після `leave` черга вже може не мати записів, та в індексі вона
        // лишається: її тримає спроба (`busy`), доки місце не викличе
        // `release`, — тож суд має куди стати.
        if (outcome.confirmed !== undefined) confirmed(entry, outcome.confirmed)
        return
      case "refused":
        entry.state = outcome.state
        entry.error = outcome.error
        attempt.resolve({ ok: false, error: outcome.error })
        changed(entry)
        return
      case "erased":
      case "closed": {
        // Стерта не має значень, тож ні `retry`, ні «Перезаписати»; за
        // `session-changed` запис просто не лишається висіти в журналі.
        const error =
          outcome.kind === "closed"
            ? outcome.error
            : erasedError(ident(entry.action), ident(entry.object))
        recordExit(attempt.outside, { state: "dropped", error })
        leave(entry, outcome.kind)
        attempt.resolve({ ok: false, error })
        return
      }
      case "withdrawn":
        attempt.resolve(outcome.result)
    }
  }

  /** The entry still gives its cells and version to its successors. */
  const feeds = (p: JournalEntry) => p.left === undefined || EXITS[p.left].feeds

  /**
   * Inside a `commit`: the attempt no longer holds its key; nothing starts
   * here. Returns the queue it freed, `undefined` — the attempt did not hold
   * the key.
   */
  function free(entry: JournalEntry, attempt: Attempt): WriteQueue | undefined {
    const queue = queueOf(entry.object, entry.key)
    if (queue === undefined || queue.busy !== attempt) return undefined
    queue.busy = undefined
    tidy(entry.object, entry.key)
    return queue
  }

  /**
   * Inside a `commit`: the attempt no longer holds its key — it settled, and
   * so did its confirmation re-read, if it set one. The next mutation of the
   * key queue starts in this very `commit` (`client-write.md` «Черга ключа запису й доказ бази»).
   */
  function release(entry: JournalEntry, attempt: Attempt) {
    const queue = free(entry, attempt)
    if (queue === undefined) return
    advance(entry.object, entry.key)
    // Суд власного запису — після старту наступника: `judgeIfDone` бачить
    // зайнятий ключ і чекає кінця черги.
    judgeIfDone(entry.object, entry.key, queue)
  }

  /**
   * Inside a `commit`: the key queue is empty and holds no unresolved refusal —
   * the confirmed row of the own write is judged by the filter of the views
   * (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»). While a successor waits the row stays in the views and the store
   * (the successor takes its base from it); while a refusal (`failed`,
   * `conflict`, `unknown`) waits for the user, the row stays too, or the
   * refused edit would vanish from where the user saw it. The judge is
   * pending across both until `release`, `cancel` or `dismiss` lands.
   */
  function judgeIfDone(object: ObjectName, key: Key, queue: WriteQueue) {
    const judged = queue.judge
    if (judged === undefined || queue.busy !== undefined) return
    if (
      queue.entries.some(
        (e) =>
          e.state === "failed" ||
          e.state === "conflict" ||
          e.state === "unknown"
      )
    )
      return
    setJudge(object, key, queue, undefined)
    if (current === undefined)
      throw new Error("the own write is judged outside the settle commit")
    current.judgeOwn(object, key, judged.values, judged.before)
  }

  /**
   * Inside the settle `commit`: the own write of the key confirmed its row
   * (the `run` answer or the confirmation re-read); `prior` — the stored
   * values before it. The first one of the queue run fixes `before`, also
   * when it is `undefined` (the values were not visible): the judge then
   * has no baseline for the sort field. An erased mutation sets no judge.
   */
  function confirmed(entry: JournalEntry, { prior, values }: ConfirmedWrite) {
    // Стерту мутацію (права, `removed`, `purge`) вже знято з ключа: її пізнє
    // осідання не повертає суд, який стирання зняло.
    if (entry.values === undefined) return
    const queue = queueOf(entry.object, entry.key)
    // Судиться саме останній підтверджений рядок власного запису, а не рядок
    // сховища: після відмови перечитування могло принести чужий (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»).
    // База — лише значення перед першим записом черги: невідома база не
    // підміняється значеннями перед наступником, які вже могло принести
    // чуже читання за ключем — без бази поле сортування не судиться.
    // Скоуп суду — слота після запису рядка (спека розміщення рядка §5.2): `purge` пари, куди
    // рядок пішов, стирає й суд. Корінь `create` сюди не доходить: `create`
    // осідає без `confirmed`, а ключ його черги лише адреса слота журналу.
    if (queue !== undefined)
      setJudge(entry.object, entry.key, queue, {
        before: queue.judge === undefined ? prior : queue.judge.before,
        values,
        scope: objectOf(entry.object).rows.get(entry.key)?.scope,
      })
  }

  /** The stored visible values of the key: the base of the own write's judge. */
  function storedValues(entry: JournalEntry): Values | undefined {
    const e = objectOf(entry.object).rows.get(entry.key)
    return e === undefined ? undefined : visibleRow(e)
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
      // (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»): черга їх обходить, а не замінює.
      begin(next, next.attempt)
      // Закрита сесія лишає запис `queued` (його осідає закриття): без
      // зупинки цикл знаходив би той самий запис знову.
      if (next.state === "queued") break
    }
    tidy(object, key)
  }

  /**
   * The cells of a mutation (`client-write.md` «Черга ключа запису й доказ бази»): the
   * value of each given field in the nearest predecessor in `before` — not
   * cancelled, fields not erased — that sends it, else the caller's
   * `baseValues`. A predecessor's value only sets the cell the start
   * pre-check judges; it never decides what is sent.
   */
  function cellsOf(
    entry: Pick<JournalEntry, "baseValues" | "before" | "delta"> & {
      values: Values
    }
  ): Map<string, unknown> {
    const { values, baseValues, before } = entry
    const cells = new Map<string, unknown>()
    for (const field of Object.keys(values)) {
      // Клітинка — (поле) шапки чи (ТЧ, рядок, поле) дельти: поле рядка не
      // дає клітинки шапці, і навпаки (`docs/architecture/client-write.md`
      // «Дельта ТЧ»).
      const carrier = before.find(
        (p) =>
          feeds(p) &&
          sameLine(p.delta, entry.delta) &&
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
   * Inside a `commit`: a cancelled mutation no longer gives cells (`client-write.md`
   * «Черга ключа запису й доказ бази»): every mutation of the key queue that has not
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
      // базу судить передперевірка старту, а не цей перерахунок.
      const cells = cellsOf({ ...entry, values })
      if (sameValues(cells, entry.cells)) continue
      entry.cells = cells
      changed(entry)
    }
  }

  /**
   * Inside a `commit`: erases the fields of every mutation of the queue (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»).
   * A started line delta whose section requirement stands before its `run`
   * leaves it and settles erased at once, as on a cancel (sync kernel spec
   * §5.2: the requirement lifts with an erased attempt). After its `run` it
   * settles `ok` with the outcome of the re-read.
   */
  function eraseQueue(object: ObjectName, key: Key, queue: WriteQueue) {
    let waiting: JournalEntry | undefined
    for (const entry of [...queue.entries]) {
      if (entry.values === undefined) continue
      entry.values = undefined
      const { attempt } = entry
      if (entry.state === "queued") settle(entry, attempt, { kind: "erased" })
      else if (attempt.ran === undefined && attempt.lift !== undefined) {
        // Без полів `run` уже не піде: вимога ТЧ лише перечитувала б ТЧ до
        // бюджету (спека ядра §5.2, «стерта» поряд зі «скасована»).
        settle(entry, attempt, { kind: "erased" })
        waiting = entry
      } else changed(entry)
    }
    // Лише звільнення, без `advance`: стерто всю чергу, тож стартувати нікому,
    // а стирання йде й у `commit` осідання читання, де старту запису не місце.
    if (waiting !== undefined) free(waiting, waiting.attempt)
    // Ключ стерто (права, `removed`): суд відкладеного запису втрачає сенс —
    // і в черзі без записів, що тримає лише суд.
    setJudge(object, key, queue, undefined)
  }

  /**
   * Inside a `commit`: a cancelled line delta whose section requirement still
   * stands leaves it — lifted before the caller releases the key (the
   * successor sets its own on the same section) and settled as a cancel.
   * `false` — no requirement stands: its outcome was heard, and the
   * `commit` of that outcome settles the attempt and releases the key.
   */
  function unwait(entry: JournalEntry, attempt: Attempt): boolean {
    if (attempt.lift === undefined) return false
    settle(entry, attempt, { kind: "withdrawn", result: cancelled(attempt) })
    return true
  }

  /**
   * The result of a cancelled delta: the erasure error before its `run`, `ok`
   * without a row after it. Its end outside the journal is already recorded by
   * the exit of the entry (`client-data.md` «Стани рядка й правило стабільності», «Стан мутації для хоста»).
   */
  function cancelled(attempt: Attempt): Settle {
    if (attempt.ran !== undefined) return { ok: true, rows: [undefined] }
    return {
      ok: false,
      error: erasedError(
        attempt.entry && ident(attempt.entry.action),
        attempt.entry && ident(attempt.entry.object)
      ),
    }
  }

  /**
   * The cells of the entry against one row (`client-write.md` «`update`: база — клітинки й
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
   * The cells against the row a re-read by key answered (`client-write.md` «`update`: база — клітинки й версія»): the answer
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
   * передперевірка бази на старті спроби; `unconfirmed` — дельта рядка,
   * чию ТЧ ще не підтверджено (`defer`), тож розбіжності вона ще не
   * судить; `holder` — спроба, що сама тримає ключ (повтор версійного
   * шляху, старт дельти), тож ключ для неї не зайнятий.
   */
  function judge(
    object: ObjectName,
    key: Key,
    attempt: {
      fresh?: Values
      action?: JournalEntry["action"]
      delta?: LineDelta
      diverged?: boolean
      unconfirmed?: boolean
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
        covered(queue, attempt.action ?? "update", attempt.fresh, attempt.delta)
          .length === 0)
    return admitWrite({
      ...NO_WRITE_FACTS,
      closed: !session.token().valid,
      "stale-object": deps.isStale(object),
      "journal-full": grows && count >= deps.journalMax,
      "key-busy": busy,
      "base-diverged": attempt.diverged ?? false,
      "section-unconfirmed": attempt.unconfirmed ?? false,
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
    const operation = (): Operation =>
      entry.delta !== undefined
        ? deltaOperation(entry, attempt)
        : entry.action === "create"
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
    // Позначений об'єкт запису не приймає (ядро даних «Звірка сумісності й
    // контракт сесії»): відмова без транспорту, і без `onStaleClient` —
    // відповіді сервера не було.
    if (admitted.answer === "refuse-state" && admitted.code !== undefined) {
      queueMicrotask(() =>
        onResult(
          entry,
          attempt,
          {
            ok: false,
            error: notSent({ code: admitted.code!, object: o.ref }),
          },
          true
        )
      )
      return
    }
    // Оренда запису на об'єкт — на кожен `run`, до `commit` його осідання
    // (`docs/architecture/realtime.md` «Свіжість після розриву»): запис
    // відпущеного каналу не забувається,
    // поки відповідь може лягти в рядки.
    const lease = source.lease()
    lease.issue(new Set([entry.object]))
    attempt.lease = lease
    // Ознака «передано джерелу» — до виклику: закриття під час `run` уже
    // не може сказати `not_applied` (`docs/architecture/client-write.md` «Помилки»).
    attempt.sent = true
    attempt.answered = undefined
    source.run(operation()).then(
      (result) => {
        attempt.answered = result.ok ? "applied" : fateOf(result.error)
        onResult(entry, attempt, result)
      },
      (error: unknown) => {
        // Дефект шляху запису, а не відмова сервера: `settled` однаково
        // осідає (`client-write.md`, «Мутація»: ніколи не відхиляється). Чи дійшов `run` до
        // сервера, невідомо — `unknown`.
        deps.log({ kind: "listener-failed", error })
        const failure: CommandError = {
          code: "command.internal",
          fate: "unknown",
        }
        attempt.answered = fateOf(failure)
        onResult(entry, attempt, { ok: false, error: failure })
      }
    )
  }

  /**
   * The wire of a line delta (`client-write.md` «Дельта ТЧ»): the full array of
   * the section built at the start with `expectedVersion` = its
   * `ownerVersion`; no `expectedValues` — CAS by fields does not cover lines.
   */
  function deltaOperation(entry: JournalEntry, attempt: Attempt): Operation {
    // Порожній масив видалив би всі рядки ТЧ: без масиву старту — дефект.
    if (attempt.lines === undefined)
      throw new Error("a line delta is sent only with the array of its start")
    return {
      action: "update",
      object: objectOf(entry.object).ref,
      id: entry.key,
      expectedVersion: attempt.version,
      tabularSections: { [entry.delta!.section]: [...attempt.lines] },
    }
  }

  function onResult(
    entry: JournalEntry,
    attempt: Attempt,
    result: CoreRunResult,
    local = false
  ) {
    const row = result.ok ? result.rows[0] : undefined
    // unreachable: `null` дають лише операції без рядка, видимого клієнту
    // (`ROWLESS_OPERATIONS`), а журнал їх не будує.
    if (row === null)
      throw new Error("unreachable: the journal runs no rowless operation")
    // Ключ кореня — з відповіді, на кожному шляху осідання `ok` нижче.
    if (entry.root && result.ok) attempt.key = rootKeyOf(entry, result)
    // Скасовано чи закрито: відповідь нічого не пише (токен спроби). Ключ
    // спроба тримала до цієї відповіді: дві спроби ключа разом не летять.
    if (!attempt.live && !afterCancel()) {
      settle(entry, attempt, {
        kind: "withdrawn",
        result: result.ok
          ? { ok: true, rows: result.rows.map(() => undefined) }
          : { ok: false, error: result.error },
      })
      if (queueOf(entry.object, entry.key)?.busy === attempt)
        commit(() => release(entry, attempt), session.token())
      return
    }
    if (!result.ok) {
      fail(entry, attempt, result.error, local)
      return
    }
    if (entry.delta !== undefined) {
      ranDelta(entry, attempt, result, row)
      return
    }
    if (entry.action === "create") {
      const ran = commit((writer) => {
        const shown = settleCreate(writer, entry, attempt, result, row)
        // Запис рядка й зняття мутації — одне сповіщення (`client-write.md` «Спроба й write-back»).
        settle(entry, attempt, { kind: "ok", rows: [shown] })
        release(entry, attempt)
      }, tokenOf(attempt))
      if (!ran) settle(entry, attempt, UNWRITTEN)
      return
    }
    const o = objectOf(entry.object)
    const change = result.changes.find(
      (c) =>
        c.object.kind === o.ref.kind &&
        c.object.name === o.ref.name &&
        sameKey(c.id, entry.key)
    )
    // Версія власного запису — з відповіді сервера, а не з рядка сховища:
    // ключ без власника рядка не пише, а перечитування могло принести чужий
    // новіший рядок, який наступник шляху версії перекрив би.
    entry.writtenVersion = row?.version ?? change?.version
    entry.reconciliation = result.reconciliation
    settleChain(entry, attempt)
    const prior = storedValues(entry)
    // Рядок `run` — без лінивих колонок (`data-read.md` «Конверт і обробник»): змінене ліниве поле він не
    // підтверджує, тож власник отримує його з форми картки до осідання.
    const lazy = o.lazyFields.some((f) => Object.hasOwn(entry.values ?? {}, f))
    const owned = () => (o.rows.get(entry.key)?.owners ?? 0) > 0
    let form: "list" | "card" | undefined
    let separate = false
    // Перечитування ключа без власника нічого не пише (`client-write.md` «Спроба й write-back»), тож
    // без значень з відповіді (немає `rows` чи інша епоха) він осідає з
    // `rows: [undefined]` без читання.
    const unread = () => {
      settle(entry, attempt, { kind: "ok", rows: [undefined] })
      release(entry, attempt)
    }
    if (row === undefined) {
      if (!owned()) {
        if (!commit(unread, tokenOf(attempt))) settle(entry, attempt, UNWRITTEN)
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
        // перечитування; ключ без власника не пише нічого.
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
        const own = { prior, values: row.values }
        if (defects.has("settle-separate-commit")) {
          confirmed(entry, own)
          separate = true
          return
        }
        // Запис рядка й зняття мутації — одне сповіщення (`client-write.md` «Спроба й write-back»); у
        // ньому ж стартує наступна мутація ключа — з уже записаною базою.
        settle(entry, attempt, {
          kind: "ok",
          rows: [marked(entry, attempt) ? undefined : row],
          confirmed: own,
        })
        release(entry, attempt)
      }, tokenOf(attempt))
      if (!ran) {
        settle(entry, attempt, UNWRITTEN)
        return
      }
      if (separate) {
        commit(() => {
          settle(entry, attempt, {
            kind: "ok",
            rows: [marked(entry, attempt) ? undefined : row],
          })
          release(entry, attempt)
        }, tokenOf(attempt))
        return
      }
      if (form === undefined) return
    }
    const version = row?.version ?? change?.version ?? attempt.version + 1
    reread(entry, attempt, form, { version, epoch: result.epoch }, prior)
  }

  /**
   * The key without a confirmed row of the result: re-read by key before
   * settling (`client-write.md` «Спроба й write-back»); the mutation leaves in the `commit` that writes
   * the re-read row. A failure leaves the key `stale` (`unconfirmed`).
   */
  function reread(
    entry: JournalEntry,
    attempt: Attempt,
    form: "list" | "card",
    unconfirmed: { version: number; epoch: string },
    prior: Values | undefined
  ) {
    deps.reread(entry.object, entry.key, {
      form,
      unconfirmed,
      onCommit: atScope((outcome) => {
        if (!attempt.live && !afterCancel()) {
          settle(entry, attempt, UNWRITTEN)
          release(entry, attempt)
          queueMicrotask(sendQueued)
          return
        }
        const row =
          outcome.kind === "read" && !marked(entry, attempt)
            ? outcome.row
            : undefined
        settle(entry, attempt, {
          kind: "ok",
          rows: [row],
          // Рядок перечитування підтверджує власний запис так само, як рядок
          // `run` (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»): суд — по спорожнінні черги.
          confirmed: row && { prior, values: row.values },
        })
        release(entry, attempt)
        queueMicrotask(sendQueued)
      }),
    })
  }

  /**
   * Inside the `commit` that settles a `create` with any result: its
   * write-back step, before the {@link settle} the place calls
   * (`client-write.md`, «`create`»). The answer row is written with the start
   * epoch of the attempt through the «buried since start» judgement of its
   * pair (`Writer.writeBack` with `created`); a refusal and `unknown` write nothing — a
   * root's local slot key never reaches the store. Returns the row `settled`
   * carries: none for a rejected row or an answer without one.
   */
  function settleCreate(
    writer: Writer,
    entry: JournalEntry,
    attempt: Attempt,
    answer?: Extract<CoreRunResult, { ok: true }>,
    row?: ServerRow
  ): ServerRow | undefined {
    // Корінь з відомим id: виняток бар'єра скоупу R — до write-back, щоб
    // рядок R не судив знімок, у якого R ще немає (`client-data.md` «Сховища, власність рядка й версія», «Виняток `create` кореня»). Ключ
    // винятку — ключ рядка відповіді; без рядка — id єдиної зміни `create`
    // кореня з `changes` (`attempt.key`): R чекає знімка, а не
    // відмовляє. Без рядка й не рівно одна така зміна — винятку немає;
    // локальний ключ слота — лише адреса журналу.
    const root = row !== undefined ? row.key : attempt.key
    if (entry.root && root !== undefined) deps.exceptRoot(root)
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
    // Після write-back, за будь-якого результату — вимога знімка прав (ядро
    // даних «Кеш прав клієнта» «Свіжість», «Сховища, власність рядка й версія», «Виняток `create` кореня»): права на новий
    // корінь чи їхня відсутність приходять лише знімком. Читання — по виході з
    // `commit`: область запису транспорту не кличе; на прихованій вкладці
    // таймер не спрацював би, а вимогу шлюз допускає (спека ядра §5.2).
    if (entry.root) {
      deps.requireRights()
      outbox.push(() => deps.readRights())
    }
    return skipped === undefined || skipped.length > 0 ? undefined : row
  }

  /**
   * The key of a root `create`: the id of the one
   * `create` change of the root object in the answer of its `run` — the
   * answer budget does not cut `changes`; none when there is not exactly one.
   */
  function rootKeyOf(
    entry: JournalEntry,
    answer: Extract<CoreRunResult, { ok: true }>
  ): Key | undefined {
    const ref = objectOf(entry.object).ref
    const created = answer.changes.filter(
      (c) =>
        c.operation === "create" &&
        c.object.kind === ref.kind &&
        c.object.name === ref.name
    )
    return created.length === 1 ? created[0]!.id : undefined
  }

  /**
   * A mark newer than the start of the attempt (`markedSince`, `client-write.md` «Спроба й write-back»):
   * `settled` then carries no row.
   */
  function marked(entry: JournalEntry, attempt: Attempt): boolean {
    return markedSince(
      session.epochs,
      entry.object,
      entry.key,
      attempt.scope,
      attempt.readEpoch
    )
  }

  /**
   * The one retry of the version path (`client-write.md` «Конфлікт»): the key is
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
      onCommit: atScope((outcome) => {
        queueMicrotask(sendQueued)
        // Осідання першого `run`: повтор бере нову оренду.
        unlease(attempt)
        if (!attempt.live && !afterCancel()) {
          settle(entry, attempt, {
            kind: "withdrawn",
            result: { ok: false, error },
          })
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
        settle(entry, attempt, { kind: "refused", state: "conflict", error })
        release(entry, attempt)
      }),
    })
  }

  function fail(
    entry: JournalEntry,
    attempt: Attempt,
    error: CommandError,
    local: boolean
  ) {
    const unapplied: Outcome = {
      kind: "withdrawn",
      result: { ok: false, error },
    }
    // Рантайм закрито: ні стану, ні перечитування (`client-write.md` «Помилки»).
    if (
      error.code === "command.unavailable" &&
      error.reason === LIMIT_REASONS.disposed
    ) {
      settle(entry, attempt, unapplied)
      return
    }
    const policy = policyOf(judged(error))
    if (policy.state === "closed") {
      if (!isClosedError(error))
        throw new Error(`unreachable: the closed policy for ${error.code}`)
      const ran = commit(() => {
        settle(entry, attempt, { kind: "closed", error })
        release(entry, attempt)
      }, tokenOf(attempt))
      if (!ran) settle(entry, attempt, unapplied)
      return
    }
    // Значень з відповіді немає, тож ключ перечитується; ключ без
    // власника перечитувати нема для кого.
    const owned = (objectOf(entry.object).rows.get(entry.key)?.owners ?? 0) > 0
    // `docs/architecture/client-write.md` «Конфлікт»: сервер з `beforeWrite` полів не звіряє, а спосіб
    // звірки клієнт дізнається лише з відповіді (`reconciliation`) — тож за
    // відмовою `version` спроба з базою має один повтор.
    if (
      !local &&
      fateOf(judged(error)) === "not_applied" &&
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
    // немає (`client-write.md` «Помилки»); ключ слота кореня — лише адреса в журналі: id кореня
    // невідомий, тож перечитувати нічого.
    const rereads =
      policy.reread && !entry.root && (owned || entry.action === "create")
    // Позначку `stale-client` наступник черги мусить побачити на своєму
    // старті (відмова без транспорту), тож ключ звільняється після неї.
    const marks = policy.stale && !local
    const { state } = policy
    const ran = commit((writer) => {
      if (entry.action === "create") settleCreate(writer, entry, attempt)
      settle(entry, attempt, { kind: "refused", state, error })
      // Без перечитування підтвердження наступник стартує в цьому ж `commit`.
      if (!rereads && !marks) release(entry, attempt)
    }, tokenOf(attempt))
    if (!ran) settle(entry, attempt, unapplied)
    if (marks) {
      deps.staleClient(entry.object)
      commit(() => release(entry, attempt), session.token())
    }
    if (rereads) {
      const lazy = objectOf(entry.object).lazyFields.some((f) =>
        Object.hasOwn(entry.values ?? {}, f)
      )
      // Наступник черги стартує в `commit` осідання перечитування чи на
      // його строку `REREAD_TIMEOUT_MS` (`client-write.md` «Черга ключа запису й доказ бази»).
      deps.reread(entry.object, entry.key, {
        form: lazy ? "card" : "list",
        onCommit: atScope(() => {
          release(entry, attempt)
          queueMicrotask(sendQueued)
        }),
      })
    }
  }

  /**
   * Inside a `commit`: starts an attempt of the entry — a fresh `update`, a
   * `retry` or the next mutation of the key queue; its `run` leaves after
   * the `commit`. The admission judges it here, with the pre-check of its
   * inherited base (`client-write.md` «`update`: база — клітинки й версія», «Передперевірка на старті»): a diverged base settles `conflict` without a
   * `run`.
   */
  function begin(entry: JournalEntry, attempt: Attempt) {
    const queue = queueFor(entry.object, entry.key)
    attempt.readEpoch = session.epochs.now()
    attempt.scope = startScope(entry)
    entry.attempt = attempt
    entry.statuses.clear()
    entry.error = undefined
    inherit(entry)
    // Старт звіряє клітинки: перерахунку бази від попередників (скасування)
    // вони вже не потребують, а запис не тримає попередників у пам'яті.
    entry.before = []
    // Стертий запис не стартує (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»): значень для `run` немає.
    if (entry.values === undefined) {
      // Вона вже не почнеться: виходить `dropped` з `data.mutation-erased`.
      settle(entry, attempt, { kind: "erased" })
      return
    }
    if (entry.delta !== undefined) {
      beginDelta(entry, attempt)
      return
    }
    const base = baseOf(entry)
    const admitted = judge(entry.object, entry.key, {
      diverged: base.diverged,
    })
    // Інваріант (`client-write.md` «`update`: база — клітинки й версія», «Версія спроби»): спроба з базою не шле версії, під якою клітинку не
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
   * The base a settled write of the key queue proves (`client-write.md` «Черга ключа запису й доказ бази»):
   * the version its chain of version-judged writes starts from, `undefined` —
   * it proves nothing. A write without `baseValues` went the version path
   * from the version it sent, itself or through the chain it proved. A write
   * with `baseValues` proves its base only when the server judged it by
   * version (`beforeWrite`, ADR-0096): judged by fields, the server let it
   * pass over a foreign change of the other fields, and its answer says
   * nothing about the gap before it.
   */
  function proofOf(p: JournalEntry): number | undefined {
    if (p.writtenVersion === undefined) return undefined
    if (p.based)
      return p.reconciliation === "version" ? p.provedBase : undefined
    return p.provedBase !== undefined && p.attempt.version === p.expectedVersion
      ? p.provedBase
      : p.attempt.version
  }

  /** The nearest live predecessor of the key queue. */
  function nearestOf(entry: JournalEntry): JournalEntry | undefined {
    return entry.before.find((p) => feeds(p) && p.values !== undefined)
  }

  /**
   * The chain base of an entry with `baseValues`, computed when it
   * settles `ok` and was judged by version, never at its start: the start,
   * its re-read and `rebase` change `attempt.version`. The chain goes on only
   * when the version it finally sent is the one its nearest predecessor
   * wrote and that predecessor proved a base; else it proves just the version
   * it sent.
   */
  function settleChain(entry: JournalEntry, attempt: Attempt) {
    if (
      !entry.based ||
      entry.reconciliation !== "version" ||
      entry.writtenVersion === undefined
    )
      return
    const link = entry.link
    entry.provedBase =
      link !== undefined && attempt.version === link.writtenVersion
        ? link.base
        : attempt.version
  }

  /**
   * The version of the version path (`client-write.md` «Черга ключа запису й доказ бази»): a mutation
   * without `baseValues` that had a live predecessor at the call takes the
   * version the server answered for the write of the nearest one not
   * cancelled — only with a proved base (`proofOf`): that one settled `ok`
   * and went by version from the version this caller saw, itself or through
   * a chain it proved the same way. Otherwise — a predecessor refused,
   * without an answer or judged by fields — the caller's version, which the
   * server judges. An entry with `baseValues` keeps its own version, but
   * notes the link of the chain its own proof may continue.
   */
  function inherit(entry: JournalEntry) {
    entry.link = undefined
    // Дельта: версію дає `ownerVersion`.
    if (entry.delta !== undefined) return
    const nearest = nearestOf(entry)
    if (nearest === undefined || nearest.writtenVersion === undefined) return
    // Доказ попередника: ланцюг чи власна версія, що він слав. Повтор
    // (`retry`) бере ту саму версію, як і клітинки.
    const base = proofOf(nearest)
    if (base === undefined) return
    // З `baseValues` версію дає звірка клітинок; база ланцюга рахується
    // після осідання, тож тут лише ланка.
    if (entry.based) {
      entry.link = { writtenVersion: nearest.writtenVersion, base }
      return
    }
    if (base !== entry.expectedVersion) return
    entry.provedBase = base
    entry.expectedVersion = nearest.writtenVersion
  }

  /**
   * The start re-read of an unchecked cell (`client-write.md` «`update`: база — клітинки й версія», «Версія спроби»): the key
   * in card form; in the `commit` that settles it the cells are checked
   * against the answer row. No row — failed, cancelled or timed out,
   * discarded, refused by the gate, the key gone — the attempt settles
   * `failed` with `retry` and sends nothing. The attempt holds the key
   * meanwhile and stays `pending`.
   */
  function confirm(entry: JournalEntry, attempt: Attempt) {
    if (!attempt.live) {
      // Скасовано чи закрито між `commit` і читанням.
      settle(entry, attempt, neverSent(entry))
      if (queueOf(entry.object, entry.key)?.busy === attempt)
        commit(() => release(entry, attempt), session.token())
      return
    }
    deps.reread(entry.object, entry.key, {
      form: "card",
      onCommit: atScope((outcome) => {
        queueMicrotask(sendQueued)
        // Скасовано чи стерто до відправлення `run`.
        if (!attempt.live && !afterCancel()) {
          settle(entry, attempt, neverSent(entry))
          release(entry, attempt)
          return
        }
        if (entry.values === undefined) {
          settle(entry, attempt, { kind: "erased" })
          release(entry, attempt)
          return
        }
        const base = answered(entry, outcome)
        if (!base.diverged && !base.checked) {
          settle(entry, attempt, {
            kind: "refused",
            state: "failed",
            error: BASE_UNREAD,
          })
          release(entry, attempt)
          return
        }
        const admitted = judge(entry.object, entry.key, {
          diverged: base.diverged,
          holder: attempt,
        })
        proceed(entry, attempt, base, admitted)
      }),
    })
  }

  /**
   * Inside a `commit`: the start of a line delta (`client-write.md` «Дельта ТЧ»). The
   * attempt holds the owner key and stays `pending`; the write admission
   * defers it while «section confirmed before a write» stands, and only an
   * own read that proves the section lets the pre-check of the line run
   * (`deltaConfirmed`). An owner `removed`, or a section that cannot be
   * confirmed — no held view, its pair purged — settles `conflict` without
   * a `run`.
   */
  function beginDelta(entry: JournalEntry, attempt: Attempt) {
    const header = objectOf(entry.object).rows.get(entry.key)
    if (header?.removed !== undefined) {
      refuseDelta(entry, attempt, OWNER_REMOVED)
      return
    }
    const admitted = judge(entry.object, entry.key, {
      holder: attempt,
      unconfirmed: true,
    })
    // Закриття осідає спробу саме; позначений об'єкт — відмова без
    // транспорту, як в `update`: ТЧ для неї не читається.
    if (admitted.answer === "refuse") return
    if (admitted.answer !== "defer") {
      // Масиву немає: відмова з кодом осідає без транспорту (`send`).
      proceed(
        entry,
        attempt,
        { diverged: false, checked: false, version: entry.expectedVersion },
        admitted
      )
      return
    }
    entry.state = "pending"
    queueFor(entry.object, entry.key).busy = attempt
    changed(entry)
    waitSection(entry, attempt)
  }

  /**
   * Inside a `commit`: sets «section confirmed before a write» for the
   * attempt — before its pre-check, or after its `run` committed (the
   * re-read before the settle). The outcome comes in the
   * flush of the deciding `commit`, or at once inside this one (the gate
   * refuses the read): the journal is changed only in its own `commit` after
   * it, never inside `done`.
   */
  function waitSection(entry: JournalEntry, attempt: Attempt) {
    const { section } = entry.delta!
    // Наслідок уже знято з вимогою: далі спробу осідає лише його `commit`
    // (і скасування до нього — теж він).
    let heard = false
    const lift = deps.confirmSection(
      entry.object,
      entry.key,
      section,
      (outcome) => {
        heard = true
        attempt.lift = undefined
        outbox.push(() => sectionSettled(entry, attempt, outcome))
        queueMicrotask(sendQueued)
      }
    )
    if (typeof lift === "function") {
      if (!heard) attempt.lift = lift
      return
    }
    // Перечитувати нічого: запис уже зафіксовано — осідає одразу.
    if (attempt.ran !== undefined) {
      finishDelta(entry, attempt)
      return
    }
    refuseDelta(
      entry,
      attempt,
      lift === "purged" ? OWNER_REMOVED : SECTION_UNCONFIRMED
    )
  }

  /** The outcome of the section requirement, in a `commit` of the journal. */
  function sectionSettled(
    entry: JournalEntry,
    attempt: Attempt,
    outcome: SectionOutcome
  ) {
    commit(() => {
      // Скасовано після наслідку (вимоги вже не було що знімати): осідання
      // й ключ — тут. Закриття сюди не доходить: токен сесії недійсний.
      if (!attempt.live || !held(entry, attempt)) {
        settle(entry, attempt, {
          kind: "withdrawn",
          result: cancelled(attempt),
        })
        release(entry, attempt)
        return
      }
      // Повтор після `run`: успіх зафіксовано за будь-якого наслідку; ТЧ,
      // якої не підтверджено, лишається `stale` (рядки старші за шапку).
      if (attempt.ran !== undefined) {
        finishDelta(entry, attempt)
        return
      }
      if (entry.values === undefined) {
        settle(entry, attempt, { kind: "erased" })
        release(entry, attempt)
        return
      }
      if (outcome === "gave-up") {
        refuseDelta(entry, attempt, SECTION_UNCONFIRMED)
        return
      }
      deltaConfirmed(entry, attempt)
    }, session.token())
  }

  /**
   * Inside a `commit`: the section is confirmed — the start pre-check of the
   * delta. The lines and `expectedVersion` come from one entry of the
   * section store: the full subset whose `ownerVersion` equals the confirmed
   * header version, judged again now (a later answer of the deciding
   * `commit` may have moved the header): not so — `conflict` without a
   * `run`. Then the line: missing (`updateLine`, `removeLine`), present
   * (`addLine`), or a cell not equal to it — `conflict` without a `run`;
   * otherwise the full array with the delta goes with `ownerVersion`.
   */
  function deltaConfirmed(entry: JournalEntry, attempt: Attempt) {
    const o = objectOf(entry.object)
    const header = o.rows.get(entry.key)
    if (header?.removed !== undefined) {
      refuseDelta(entry, attempt, OWNER_REMOVED)
      return
    }
    const subset = o.sections.get(entry.key, entry.delta!.section)
    if (!sectionConfirmed(header, subset, session.versions.current())) {
      refuseDelta(entry, attempt, SECTION_UNCONFIRMED)
      return
    }
    const built = applyDelta(entry, subset)
    attempt.lines = built.lines
    const admitted = judge(entry.object, entry.key, {
      diverged: built.error !== undefined,
      holder: attempt,
    })
    proceed(
      entry,
      attempt,
      {
        diverged: built.error !== undefined,
        checked: true,
        version: subset.ownerVersion,
      },
      admitted,
      built.error
    )
  }

  /**
   * The delta over the full subset: the whole array to send, or the
   * refusal of the pre-check. A line goes with its key and attributes; its
   * owner and number are the server's (the array order gives the number).
   */
  function applyDelta(
    entry: JournalEntry,
    subset: SectionEntry
  ):
    | { lines: readonly Values[]; error?: undefined }
    | {
        lines: undefined
        error: CommandError
      } {
    const { section, line } = entry.delta!
    const values = entry.values!
    const s = objectOf(entry.object).entry.tabularSections.find(
      (t) => t.name === section
    )!
    // На дроті рядок — ключ і реквізити вставки: T3 звіряє рядок ТЧ з ключами
    // вставки (`tabularSections.insert`), інакше — `stale-client`. Решту
    // наявного рядка ядро бази зберігає саме: `UPDATE` рядка бере колонку, якої
    // елемент не несе, з наявного рядка (`CASE WHEN x.e ? c THEN v.c ELSE r.c`,
    // `compiler/catalog-command/units.ts`); власника й номер дає ядро.
    const sent = sectionLineFields(s).map((f) => f.name)
    const wire = (v: Values): Values =>
      Object.fromEntries(
        sent.filter((f) => Object.hasOwn(v, f)).map((f) => [f, v[f]])
      )
    const at = subset.lines.findIndex((l) => sameKey(l.key, line))
    const lines = subset.lines.map((l) => wire(l.values))
    switch (entry.action) {
      case "addLine":
        if (at >= 0) return { lines: undefined, error: LINE_PRESENT }
        return { lines: [...lines, { ...values, [s.keyName]: line }] }
      case "removeLine":
        if (at < 0) return { lines: undefined, error: LINE_MISSING }
        return { lines: lines.filter((_, i) => i !== at) }
      default: {
        if (at < 0) return { lines: undefined, error: LINE_MISSING }
        const current = subset.lines[at]!.values
        for (const [field, cell] of entry.cells)
          if (!equalValue(current[field] ?? null, cell ?? null))
            return { lines: undefined, error: BASE_DIVERGED }
        return {
          lines: lines.map((l, i) => (i === at ? { ...l, ...values } : l)),
        }
      }
    }
  }

  /**
   * A delta's `run` committed (`client-write.md` «Спроба й write-back»): the attempt settles
   * only after the section is re-read — the same requirement «section
   * confirmed», the one path of a section proof — and the header row of its
   * answer goes through `writeBack` in that settle `commit` (`finishDelta`).
   * It settles `ok` with whichever outcome (the write is committed); a
   * section not re-read stays stale, its lines older than the header, and is
   * no base of the next delta.
   */
  function ranDelta(
    entry: JournalEntry,
    attempt: Attempt,
    result: Extract<CoreRunResult, { ok: true }>,
    row: ServerRow | undefined
  ) {
    // Версія шапки, яку записала дельта (`client-write.md` «Черга ключа запису й доказ бази»).
    entry.writtenVersion = row?.version
    // Рядок шапки чекає осідання: запис підтвердженого рядка й зняття
    // мутації — одне сповіщення (`client-write.md` «Спроба й write-back»), тож до нього кадр показує
    // старий рядок з `pending`, а не рядок `run` з мутацією в журналі.
    const answer = { row, epoch: result.epoch, prior: storedValues(entry) }
    const ran = commit(() => {
      attempt.ran = answer
      waitSection(entry, attempt)
    }, tokenOf(attempt))
    if (!ran) settle(entry, attempt, UNWRITTEN)
  }

  /**
   * Inside a `commit`: the delta settles `ok`. The header row of its `run`
   * goes through `writeBack` in this very `commit`, whatever the outcome of
   * the section re-read (confirmed, budget spent, unreadable): the confirmed
   * row and the removal of the mutation are one notification (`client-write.md`
   * «Спроба й write-back»). `settled` carries the confirmed owner row of the store — the row of
   * its `run` or the newer one the re-read brought; none when `writeBack`
   * skipped the answer or a mark came since the start.
   */
  function finishDelta(entry: JournalEntry, attempt: Attempt) {
    const ran = attempt.ran!
    if (current === undefined)
      throw new Error("a delta settles outside the settle commit")
    const written =
      ran.row !== undefined &&
      current.writeBack(entry.object, [ran.row], ran.epoch, attempt.readEpoch)
        .length === 0
    const e = objectOf(entry.object).rows.get(entry.key)
    const shown =
      written &&
      !marked(entry, attempt) &&
      rowConfirmed(e, session.versions.current())
    settle(entry, attempt, {
      kind: "ok",
      rows: [shown ? e.row : undefined],
      confirmed: written
        ? { prior: ran.prior, values: ran.row!.values }
        : undefined,
    })
    release(entry, attempt)
  }

  /** Inside a `commit`: the delta settles `conflict` without a `run`. */
  function refuseDelta(
    entry: JournalEntry,
    attempt: Attempt,
    error: CommandError
  ) {
    settle(entry, attempt, { kind: "refused", state: "conflict", error })
    release(entry, attempt)
  }

  /** Inside a `commit`: the attempt after its base check — a conflict or its `run`. */
  function proceed(
    entry: JournalEntry,
    attempt: Attempt,
    base: Base,
    admitted: WriteAnswer,
    diverged: CommandError = BASE_DIVERGED
  ) {
    // Закриття осідає спробу саме; `queue` тут неможливий: ключ вільний чи
    // тримає його ця спроба; `defer` дельти судить `beginDelta`.
    if (admitted.answer === "refuse") return
    if (
      admitted.answer === "refuse-state" &&
      admitted.condition === "base-diverged"
    ) {
      settle(entry, attempt, {
        kind: "refused",
        state: "conflict",
        error: diverged,
      })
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
        settle(entry, attempt, neverSent(entry))
        if (queueOf(entry.object, entry.key)?.busy === attempt)
          commit(() => release(entry, attempt), session.token())
        return
      }
      if (entry.values !== undefined) {
        send(entry, attempt, admitted)
        return
      }
      commit(() => {
        settle(entry, attempt, { kind: "erased" })
        release(entry, attempt)
      }, session.token())
    })
  }

  const cancelOf = (entry: JournalEntry) => {
    const { attempt } = entry
    return () => cancel(entry, attempt)
  }

  /**
   * The actions of a journal entry by its state and the row variant: every action of the state is a field, one that
   * depends on facts is `undefined` without them. A row with values —
   * `failed`: `retry` (`undefined` after a purge or `removed` erased the
   * fields, or when the refusal is not {@link isRetryable}), `cancel`;
   * `conflict`: `cancel`, `overwrite` (`undefined` until #813). A `hidden`
   * or `removed` row gives no `retry` or `overwrite`: its values are not the
   * user's to repeat; `removed` cancels `pending` too.
   * `unknown` — `dismiss`. One table for the row view, the field views and
   * the host status; an action of an attempt that is no longer the entry's
   * does nothing.
   */
  const actionTable: ActionTable = {
    queued: (_, removed) => (removed ? { cancel: undefined } : {}),
    pending: (entry, removed) => (removed ? { cancel: cancelOf(entry) } : {}),
    failed: (entry, removed, hidden) => {
      const cancel = cancelOf(entry)
      if (removed || hidden) return { cancel }
      const { attempt } = entry
      return {
        retry:
          entry.values === undefined || !isRetryable(judged(entry.error!))
            ? undefined
            : () => retry(entry, attempt),
        cancel,
      }
    },
    conflict: (entry, removed, hidden) =>
      removed || hidden
        ? { cancel: cancelOf(entry) }
        : { cancel: cancelOf(entry), overwrite: undefined },
    unknown: (entry) => {
      const { attempt } = entry
      return { dismiss: () => dismiss(entry, attempt) }
    },
  }

  /** The actions of the entry's row of {@link actionTable} for `state`. */
  const actionsOf = <S extends JournalState>(
    state: S,
    entry: JournalEntry,
    removed: boolean,
    hidden: boolean
  ): StateActions[S] => actionTable[state](entry, removed, hidden)

  function buildView(
    entry: JournalEntry,
    removed: boolean,
    hidden: boolean
  ): RowMutation {
    const { state, attempt } = entry
    // Той самий ключ, що й у статусу: статус і вигляд рядка ділять замикання.
    const flags = actionsKey(state, removed, hidden)
    let view = entry.views.get(flags)
    if (view !== undefined) return view
    const id = attempt.id
    switch (state) {
      case "queued":
      case "pending":
        // За `await` запис у черзі рядок показує як `pending` (`client-write.md` «Спроба й write-back»).
        view = Object.freeze({
          id,
          state: "pending",
          ...actionsOf(state, entry, removed, hidden),
        })
        break
      // Стан відмови журнал ставить лише разом з її помилкою.
      case "failed":
        view = Object.freeze({
          id,
          state,
          error: entry.error!,
          ...actionsOf(state, entry, removed, hidden),
        })
        break
      case "conflict":
        view = Object.freeze({
          id,
          state,
          error: entry.error!,
          ...actionsOf(state, entry, removed, hidden),
        })
        break
      case "unknown":
        view = Object.freeze({
          id,
          state,
          error: entry.error!,
          ...actionsOf(state, entry, removed, hidden),
        })
    }
    entry.views.set(flags, view)
    return view
  }

  /**
   * The field mutation of one header field the entry carries (`FieldMutation`): `resolve: "field"` — an `update` with
   * `baseValues` of this one field, with the actions of the row view of the
   * entry (the same closures); `"row"` — several fields, no actions.
   */
  function carriedOf(entry: JournalEntry, field: string): FieldMutation {
    let view = entry.carried.get(field)
    if (view !== undefined) return view
    const { state, attempt } = entry
    const base = { id: attempt.id, value: entry.values?.[field] }
    if (state === "queued" || state === "pending")
      view = Object.freeze({ ...base, state })
    else {
      const error = entry.error!
      const field1 =
        entry.action === "update" &&
        entry.baseValues !== undefined &&
        entry.values !== undefined &&
        Object.keys(entry.values).length === 1
      const row = buildView(entry, false, false)
      if (!field1) {
        view = Object.freeze(
          state === "conflict"
            ? {
                ...base,
                state,
                error,
                resolve: "row" as const,
                server: undefined,
              }
            : { ...base, state, error, resolve: "row" as const }
        )
      } else if (row.state === "failed")
        view = Object.freeze({
          ...base,
          state: row.state,
          error,
          resolve: "field" as const,
          retry: "retry" in row ? row.retry : undefined,
          cancel: row.cancel,
        })
      else if (row.state === "conflict")
        view = Object.freeze({
          ...base,
          state: row.state,
          error,
          resolve: "field" as const,
          server: undefined,
          cancel: row.cancel,
          overwrite: "overwrite" in row ? row.overwrite : undefined,
        })
      else if (row.state === "unknown")
        view = Object.freeze({
          ...base,
          state: row.state,
          error,
          resolve: "field" as const,
          dismiss: row.dismiss,
        })
    }
    entry.carried.set(field, view!)
    return view!
  }

  /**
   * `RowView.fields` of a key: every header field in
   * the values of a live entry of the key queue, carried by the newest such
   * entry. Erased entries and line deltas carry no header field.
   */
  function fieldsOf(
    queue: WriteQueue
  ): Readonly<Record<string, FieldMutation>> {
    const owners = new Map<string, JournalEntry>()
    for (const entry of queue.entries) {
      if (entry.values === undefined || entry.delta !== undefined) continue
      for (const field of Object.keys(entry.values)) owners.set(field, entry)
    }
    if (owners.size === 0) return NO_FIELD_MUTATIONS
    // Без прототипу (як `NO_FIELD_MUTATIONS`): ім'я реквізиту `constructor`
    // чи `__proto__` — звичайний ключ словника.
    const fields = Object.create(null) as Record<string, FieldMutation>
    for (const [field, entry] of owners) fields[field] = carriedOf(entry, field)
    return Object.freeze(fields)
  }

  /**
   * «Скасувати» (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»): the mutation leaves the journal; the mutations of
   * the key queue that have not started recompute their cells without it
   * (`client-write.md` «Черга ключа запису й доказ бази»).
   */
  function cancel(entry: JournalEntry, attempt: Attempt) {
    if (!held(entry, attempt)) return
    commit(() => {
      const queue = queueOf(entry.object, entry.key)
      attempt.live = false
      leave(entry, "cancelled")
      rebaseQueued(entry.object, entry.key)
      // Дельта, що чекає вимоги ТЧ, відповіді не дочекається: ключ звільняє
      // скасування, а наступник стартує з перерахованими клітинками.
      if (unwait(entry, attempt)) release(entry, attempt)
      // Відмову розв'язано: відкладений суд власного запису (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»).
      if (queue !== undefined) judgeIfDone(entry.object, entry.key, queue)
    }, session.token())
  }

  /**
   * «Скасувати показ» of `unknown` (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»): the mutation leaves the journal,
   * but its cells stay with its successors — its `run` may have committed.
   */
  function dismiss(entry: JournalEntry, attempt: Attempt) {
    if (!held(entry, attempt)) return
    commit(() => {
      const queue = queueOf(entry.object, entry.key)
      attempt.live = false
      leave(entry, "dismissed")
      if (queue !== undefined) judgeIfDone(entry.object, entry.key, queue)
    }, session.token())
  }

  function retry(entry: JournalEntry, attempt: Attempt): Mutation | undefined {
    const e = objectOf(entry.object).rows.get(entry.key)
    const admitted = judge(entry.object, entry.key, {})
    if (!held(entry, attempt) || admitted.answer === "refuse") return undefined
    // Замикання могло пережити свій стан і варіант рядка: чи повтор ще дія,
    // каже лише таблиця дій на нинішньому рядку.
    const actions = actionsOf(
      entry.state,
      entry,
      e?.removed !== undefined,
      e?.stale.hidden !== undefined
    )
    if (!("retry" in actions) || actions.retry === undefined) return undefined
    const next = newAttempt(entry)
    next.entry = entry
    commit(() => {
      // Повтор — нова мутація: стан відмови осідає термінальним.
      recordAction(attempt.outside)
      if (admitted.answer !== "queue") {
        begin(entry, next)
        return
      }
      // Повтор — нова спроба ключа: поки ключ тримає перечитування
      // підтвердження відмови, вона чекає в черзі (`client-write.md` «Черга ключа запису й доказ бази»).
      entry.attempt = next
      entry.state = "queued"
      entry.error = undefined
      changed(entry)
    }, session.token())
    return mutationOfAttempt(next)
  }

  /** The live predecessors of a new mutation of the key, nearest first. */
  const liveBefore = (object: ObjectName, key: Key) =>
    (queueOf(object, key)?.entries ?? [])
      .filter(
        (p) =>
          (p.state === "pending" || p.state === "queued") &&
          p.values !== undefined
      )
      .reverse()

  /**
   * The caller error of a name outside the catalog in `values`. The unknown
   * name is the caller's and is never repeated: `what` lists the attributes
   * the object (or the section) declares. A name inside `creatorMember` is
   * judged against the membership object: `membership` names it and lists
   * its attributes instead.
   */
  function unknownAttribute(
    action: "create" | "update" | "addLine" | "updateLine" | "removeLine",
    object: Ident,
    attributes: readonly { readonly name: string }[],
    membership?: CatalogEntry
  ): DataError<"data.unknown-attribute"> {
    return new DataError(
      "data.unknown-attribute",
      membership === undefined
        ? what`${ident(action)} on ${object}: values name a field that is not an attribute; attributes: ${namesOf(attributes)}`
        : what`${ident(action)} on ${object}: creatorMember names a field that is not an attribute of the membership object ${ident(`${membership.kind}.${membership.name}`)}; attributes: ${namesOf(membership.attributes)}`
    )
  }

  // Ім'я поля з `values` потрапляє в `what` лише знайдене в каталозі:
  // ключ чи версія (поза атрибутами) лишаються без імені.
  const knownField = (
    fields: readonly { readonly name: string }[],
    name: string
  ): What => {
    const field = fields.find((f) => f.name === name)
    return field === undefined
      ? what`a field outside the attributes`
      : what`${ident(field.name)}`
  }

  /**
   * Caller errors of the header `values` of `create` and `update` and of the
   * `creatorMember` record: a name outside the fields the operation writes
   * (`headerWriteFields`) — the key, the version or an attribute without the
   * grant.
   */
  function refuseUnwritable(
    action: "create" | "update",
    objectName: Ident,
    entry: CatalogEntry,
    values: Values,
    source: "values" | "creatorMember" = "values"
  ): void {
    // Той самий перелік судить T3 (`operationFits` через `objectColumns`):
    // поле поза ним пішло б на дріт, і T3 відмовив би `stale-client` —
    // хибно, бо каталоги збігаються. Гранти — статичні колонки ролі команд
    // (однакові для всіх користувачів; право судить сервер), тож це помилка
    // викликача, а не відмова права.
    const writable = headerWriteFields(entry, action)
    const writes = new Set(writable.map((f) => f.name))
    const refused = Object.keys(values).find((name) => !writes.has(name))
    if (refused !== undefined)
      throw new DataError(
        "data.field-not-writable",
        source === "values"
          ? what`${ident(action)} on ${objectName}: values name ${knownField(entry.attributes, refused)}, which the ${ident(action)} does not write; it writes: ${namesOf(writable)}`
          : what`${ident(action)} on ${objectName}: creatorMember names ${knownField(entry.attributes, refused)}, which the membership object ${ident(`${entry.kind}.${entry.name}`)} does not write; it writes: ${namesOf(writable)}`
      )
  }

  /**
   * A line delta of a tabular section (`client-write.md` «Дельта ТЧ»): a mutation of
   * the owner key through the one admission shell of the journal. Caller
   * errors throw before the journal and the transport.
   */
  function lineDelta(
    action: "addLine" | "updateLine" | "removeLine",
    objectName: ObjectName,
    owner: Key,
    sectionName: string,
    line: Key,
    values: Values,
    baseValues?: Values
  ): Mutation {
    const o = objectOf(objectName)
    const object = o.name
    const on = ident(object)
    const s = o.entry.tabularSections.find((t) => t.name === sectionName)
    if (s === undefined)
      throw new DataError(
        "data.unknown-section",
        what`${ident(action)} on ${on}: the section name is not a section of the object; sections: ${namesOf(o.entry.tabularSections)}`
      )
    const section = s.name
    const sn = ident(section)
    // Поля, які рядок бере: вставка — з `insert`, зміна — ще й з `update`.
    const carried = new Set(sectionLineFields(s).map((f) => f.name))
    const takes = s.attributes.filter(
      (a) => carried.has(a.name) && (action !== "updateLine" || a.update)
    )
    // Ключ рядка адресує `line`, а власник і номер рядка — серверні.
    const reserved = [s.keyName, s.parentName, s.lineNumberName].find((f) =>
      Object.hasOwn(values, f)
    )
    if (reserved !== undefined)
      throw new DataError(
        "data.field-not-writable",
        what`${ident(action)} on ${on}.${sn}: values name ${ident(reserved)}, the key, the owner or the number of a line; the line takes: ${namesOf(takes)}`
      )
    // Поле, якого T3 не приймає на рядку (не вставки) чи не змінює в наявному
    // рядку (не зміни), загубилось би мовчки або зробило б об'єкт
    // несумісним: помилка викликача.
    const writable = (f: string) => {
      const a = s.attributes.find((x) => x.name === f)
      return (
        a === undefined ||
        (carried.has(f) && (action !== "updateLine" || a.update))
      )
    }
    const untaken = Object.keys(values).find((f) => !writable(f))
    if (untaken !== undefined)
      throw new DataError(
        "data.field-not-writable",
        what`${ident(action)} on ${on}.${sn}: values name ${knownField(s.attributes, untaken)}, which the line does not take; the line takes: ${namesOf(takes)}`
      )
    const mapped = operationToWire(index, {
      action: "update",
      object: o.ref,
      id: owner,
      expectedVersion: 1,
      tabularSections: { [section]: [{ ...values, [s.keyName]: line }] },
    })
    if (!mapped.ok && "unknown" in mapped)
      throw unknownAttribute(action, on, s.attributes)
    if (
      action === "updateLine" &&
      (baseValues === undefined ||
        !Object.keys(values).every((f) => Object.hasOwn(baseValues, f)))
    )
      throw new DataError(
        "data.base-values-incomplete",
        what`updateLine on ${on}.${sn}: baseValues do not cover every field of values`
      )
    // Неповний масив тихо видалив би незавантажені рядки: без повної
    // підмножини й без вигляду, що її прочитає, — помилка розробника. Власник
    // `removed` рядків не має: його дельта — `conflict` на старті.
    if (
      o.rows.get(owner)?.removed === undefined &&
      !deps.sectionHeld(object, owner, section) &&
      o.sections.get(owner, section)?.complete !== true
    )
      throw new DataError(
        "data.tabular-incomplete",
        what`${ident(action)} on ${on}.${sn} needs the full section, which is neither held nor complete`
      )
    const sent = Object.freeze({ ...values })
    const delta: LineDelta = Object.freeze({ section, line })
    const base = {
      baseValues:
        baseValues === undefined ? undefined : Object.freeze({ ...baseValues }),
      // Дріт дельти — масив з версією власника, без `expectedValues`, і без
      // повтору версійного шляху (`docs/architecture/client-write.md` «Конфлікт»).
      based: false,
      before: liveBefore(object, owner),
      delta,
    }
    const cells = cellsOf({ ...base, values: sent })
    return admitNew(judge(object, owner, { fresh: sent, action, delta }), {
      object,
      key: owner,
      action,
      root: false,
      values: sent,
      ...base,
      // Версію дельти дає `ownerVersion` підтвердженої ТЧ на старті.
      expectedVersion: 0,
      cells,
    })
  }

  return {
    update(object, key, values, options) {
      const o = objectOf(object)
      const on = ident(o.name)
      const expectedVersion = (options as Partial<UpdateOptions> | undefined)
        ?.expectedVersion
      if (
        typeof expectedVersion !== "number" ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 1
      )
        throw new DataError(
          "data.version-required",
          what`update on ${on} has no valid expectedVersion`
        )
      // Ім'я поза каталогом — дефект викликача: синхронно, до журналу й
      // транспорту, а не відмовою `settled`. Значення, що не кодується, —
      // відмова `command.invalid` з `path` (`client-write.md` «Помилки»), її дає спроба.
      const mapped = operationToWire(index, {
        action: "update",
        object: o.ref,
        id: key,
        expectedVersion,
        values,
      })
      if (!mapped.ok && "unknown" in mapped)
        throw unknownAttribute("update", on, o.entry.attributes)
      refuseUnwritable("update", on, o.entry, values)
      const baseValues = (options as Partial<UpdateOptions>).baseValues
      const based = baseValues !== undefined
      // Поле без клітинки не звірити й не покласти в `expectedValues`: така
      // база — помилка викликача, до журналу й транспорту.
      if (
        based &&
        !Object.keys(values).every((f) => Object.hasOwn(baseValues, f))
      )
        throw new DataError(
          "data.base-values-incomplete",
          what`update on ${on}: baseValues do not cover every field of values`
        )
      // Живі попередники черги ключа (`client-write.md` «Черга ключа запису й доказ бази»): їхні значення — клітинки
      // полів, які вони несуть.
      const before = liveBefore(object, key)
      // Хост чує `ok` лише з відповіді сервера на `run` цієї спроби, і
      // `run` несе кожне дане поле (`client-write.md` «`update`: база — клітинки й версія», «Дріт»): поле, рівне базі, теж іде —
      // чи значення між базою й сервером підтверджене, знає лише сервер.
      const sent = Object.freeze({ ...values })
      const base = {
        baseValues: based ? Object.freeze({ ...baseValues }) : undefined,
        based,
        before,
        delta: undefined,
      }
      const cells = cellsOf({ ...base, values: sent })
      // Стан запису — не помилка викликача: та сама форма відмови, що й від
      // сервера (`settled` з `failed`), без журналу й транспорту.
      return admitNew(judge(object, key, { fresh: sent }), {
        object,
        key,
        action: "update",
        root: false,
        values: sent,
        ...base,
        expectedVersion,
        cells,
      })
    },

    create(object, values, options) {
      const o = objectOf(object)
      const on = ident(o.name)
      // Ознака кореня з власним ядром створення — з каталогу.
      const root = o.entry.rootCreate === true
      const creatorMember = (options as Partial<CreateOptions> | undefined)
        ?.creatorMember
      // `creatorMember` поза коренем з творцем — помилка викликача (`client-write.md`, «`create`»).
      if (
        creatorMember !== undefined &&
        o.entry.creatorMembership === undefined
      )
        throw new DataError(
          "data.creator-member-not-taken",
          what`create on ${on}: the object takes no creatorMember`
        )
      // Id генерує writer; у кореня — лише ключ слота журналу, на дріт не йде.
      const key = crypto.randomUUID()
      const mapped = operationToWire(index, {
        action: "create",
        object: o.ref,
        ...(root ? {} : { id: key }),
        values,
        ...(creatorMember === undefined ? {} : { creatorMember }),
      })
      // Запис членства творця T3 звіряє з грантом вставки довідника членства
      // так само, як `values` (`operationFits`): те саме правило.
      const membership =
        o.entry.creatorMembership === undefined
          ? undefined
          : index.byId.get(o.entry.creatorMembership)
      if (!mapped.ok && "unknown" in mapped)
        // Невідоме ім'я всередині `creatorMember` — з довідника членства,
        // тож текст називає його, а не `values` кореня.
        throw unknownAttribute(
          "create",
          on,
          o.entry.attributes,
          mapped.unknown.object === o.entry.creatorMembership
            ? membership
            : undefined
        )
      refuseUnwritable("create", on, o.entry, values)
      if (creatorMember !== undefined && membership !== undefined)
        refuseUnwritable(
          "create",
          on,
          membership,
          creatorMember,
          "creatorMember"
        )
      const sent = Object.freeze({ ...values })
      // Ключ щойно згенерований, тож допуск його в чергу не ставить.
      return admitNew(judge(object, key, { fresh: sent }), {
        object,
        key,
        action: "create",
        root,
        values: sent,
        creatorMember:
          creatorMember === undefined
            ? undefined
            : Object.freeze({ ...creatorMember }),
        // Версії в рядка ще немає: `create` її не шле.
        expectedVersion: 0,
      })
    },

    markDeletion(object, key, mark, options) {
      const o = objectOf(object)
      const on = ident(o.name)
      const expectedVersion = (
        options as Partial<MarkDeletionOptions> | undefined
      )?.expectedVersion
      if (
        typeof expectedVersion !== "number" ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 1
      )
        throw new DataError(
          "data.version-required",
          what`markDeletion on ${on} has no valid expectedVersion`
        )
      const mapped = operationToWire(index, {
        action: "markDeletion",
        object: o.ref,
        id: key,
        expectedVersion,
        mark,
      })
      // Позначка не несе імен полів: гілка недосяжна, код для неї не потрібен.
      if (!mapped.ok && "unknown" in mapped)
        throw new Error("unreachable: markDeletion carries no field names")
      // Позначка не несе полів: клітинок і бази немає, лише версія.
      const sent = Object.freeze({})
      return admitNew(
        judge(object, key, { fresh: sent, action: "markDeletion" }),
        {
          object,
          key,
          action: "markDeletion",
          root: false,
          values: sent,
          mark,
          // Позначка клітинок не дає, але версію успадковує.
          before: liveBefore(object, key),
          expectedVersion,
        }
      )
    },

    addLine: (object, owner, section, line, values) =>
      lineDelta("addLine", object, owner, section, line, values),
    updateLine: (object, owner, section, line, values, options) =>
      lineDelta(
        "updateLine",
        object,
        owner,
        section,
        line,
        values,
        (options as Partial<UpdateLineOptions> | undefined)?.baseValues
      ),
    removeLine: (object, owner, section, line) =>
      lineDelta("removeLine", object, owner, section, line, {}),

    mutationOf(object, key, e) {
      const entry = shownEntry(object, key)
      if (entry === undefined) return undefined
      const removed = e.removed !== undefined
      const hidden = e.stale.hidden !== undefined
      return {
        policy: entry.policy,
        view: buildView(entry, removed, hidden),
        // Варіант без значень полів не несе.
        fields:
          removed || hidden
            ? NO_FIELD_MUTATIONS
            : fieldsOf(queueOf(object, key)!),
      }
    },

    erase(object, key) {
      const queue = queueOf(object, key)
      if (queue !== undefined) eraseQueue(object, key, queue)
    },

    eraseScope(object, scope) {
      // Скоуп — факт ключа, а не запису: черга, чий хоч один запис може
      // бути в парі (скоуп спроби той самий чи невідомий), стирається вся.
      // Знімок пар: стирання забуває черги з індексу.
      for (const [key, queue] of [...(journal.get(object) ?? [])]) {
        // `create` кореня до відповіді не належить жодній наявній парі: його
        // скоуп — новий id кореня.
        const inPair =
          queue.entries.some(
            (entry) =>
              entry.values !== undefined &&
              !entry.root &&
              (entry.attempt.scope === undefined ||
                entry.attempt.scope === scope)
          ) ||
          // Черга, що тримає лише суд, — за скоупом підтвердженого рядка
          // (спека розміщення рядка §5.2). Записи черги судить їхній скоуп: суд не стирає мутацій,
          // що вже пішли за рядком в іншу пару.
          (queue.entries.length === 0 &&
            queue.judge !== undefined &&
            (queue.judge.scope === undefined || queue.judge.scope === scope))
        if (inPair) eraseQueue(object, key, queue)
      }
    },

    close(reason) {
      // Спроби черги створено разом із записом, тож закриття осідає й їх.
      // Причина закриття долі не несе: доля — кожної спроби своя (`client-write.md` «Помилки»).
      const errorOf = (attempt: Attempt): ClosedError => ({
        ...closedError(reason),
        fate: fateAtClose(attempt),
      })
      // Вихід — помилка закриття і для відмови, що чекала в журналі: її
      // `result` лишається давньою відмовою сервера (`dropped`).
      for (const entry of entriesOf())
        recordExit(entry.attempt.outside, {
          state: "dropped",
          error: errorOf(entry.attempt),
        })
      for (const attempt of [...unsettled]) {
        const error = errorOf(attempt)
        recordExit(attempt.outside, { state: "dropped", error })
        attempt.resolve({ ok: false, error })
      }
      journal.clear()
      count = 0
      // Закриття — поза `commit`: хости дізнаються про осідання одразу.
      notify()
    },

    size: () => count + unsettled.size,

    queues: () => [...journal.values()].reduce((n, byKey) => n + byKey.size, 0),

    keyBusy: (object, key) => queueOf(object, key)?.busy !== undefined,

    ownPending: (object, key) => pending(queueOf(object, key)),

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
