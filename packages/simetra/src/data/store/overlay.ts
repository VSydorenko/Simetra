import {
  LIMIT_REASONS,
  dayWithoutTime,
  isMomentOfSentDay,
  operationToWire,
  headerWriteFields,
  isAboutAnother,
  isRetryable,
  type CatalogEntry,
  type CatalogIndex,
  type CommandError,
  type MetadataRef,
  type WriteFate,
  frozenValues,
  scopeFieldOf,
} from "simetra/model"
import {
  DataError,
  count as countOf,
  ident,
  knownField,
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
import {
  carriesContent,
  commandPackage,
  isRowKey,
  type PerformableAction,
} from "./command-package"
import { bareRefusal } from "./bare-refusal"
import { NO_DEFECTS, type Defects } from "./defects"
import { heldEpoch, isVersionEpoch, markedSince } from "./epoch"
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
  type RowEntry,
} from "./object-store"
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
  SectionLines,
  ServerRow,
  Values,
  WritePolicy,
  Writer,
  WrittenVersions,
} from "./types"
import type { RereadOutcome } from "./sync/flight"
import type { rereadKey } from "./writer"

type RereadOptions = Parameters<typeof rereadKey>[3]

/** The cells of a mutation checked against one row (`client-write.md` «`update`: база — клітинки й версія»). */
interface Base {
  readonly diverged: boolean
  /** Every cell was compared with the row. */
  readonly checked: boolean
  /** The `expectedVersion` the attempt sends. */
  readonly version: number
  /** The version epoch `version` belongs to; `null` — not known. */
  readonly epoch: string | null
  /**
   * The cells `expectedValues` carries: those of the mutation, a day without a
   * time replaced by the moment of the checked row.
   */
  readonly cells: JournalEntry["cells"]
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
   * The row version epoch `expectedVersion` belongs to, as the row showed it
   * (`RowView.versionEpoch`) or the last own write left it
   * (`MutationResult.versionEpoch`). A draft that outlives the shown row
   * must pass the pair, taken when the edit began; a command over the row
   * shown now may omit it. Without it the core takes the epoch of the
   * stored row while its version equals `expectedVersion`, else the epoch of
   * the session. That fallback is not a protection: it does not see a row
   * already re-read in a new epoch under the same number. A value that is not
   * an epoch is `DataError` `data.version-required`.
   */
  readonly versionEpoch?: string
  /**
   * The value the user saw in each field of `values` when the edit began
   * (its base cell, in the main language); a field without one is `DataError`
   * `data.base-values-incomplete`. A field equal to its base is not sent, and an update with no field
   * left settles `ok` at once, outside the journal (`client-write.md` «`update`: база — клітинки й версія»). The
   * cells of the sent fields are checked
   * against the confirmed row — or the answer of a re-read by key — before
   * the attempt and go on the wire as `expectedValues`; without a row to
   * check them the attempt settles `failed` without a `run`; a version
   * refusal gets one retry over a re-read row whose cells still match.
   * Without it — the explicit draft mode — every given field is sent,
   * nothing is checked before the attempt, and it sends `expectedVersion` as
   * given: behind an own write of the same key still in flight it settles
   * `conflict`, even over other fields. To send it after that write, wait for
   * its `settled` and take the pair of the last element of `writtenVersions`
   * and `versionEpoch` of the result, or give `baseValues` (`client-write.md` «Черга ключа
   * запису й доказ бази»).
   */
  readonly baseValues?: Values
}

/** The options of `markDeletion` (`docs/architecture/client-write.md`): the version path only. */
export interface MarkDeletionOptions {
  /**
   * The confirmed version of the key the mark is based on. While the mark
   * waits in the key queue, an own write that settles `ok` over this very
   * version moves it to the one it left (`client-write.md` «Черга ключа запису й доказ бази»).
   */
  readonly expectedVersion: number
  /**
   * The row version epoch `expectedVersion` belongs to, by the rule of
   * {@link UpdateOptions.versionEpoch}: a mark of the row shown now may omit
   * it, a mark decided over an older view must pass the pair; the fallback is
   * not a protection.
   */
  readonly versionEpoch?: string
}

/** The options of `create` (`docs/architecture/client-write.md`, «`create` кореня виду скоупу»). */
export interface CreateOptions {
  /**
   * The key of the new row, a lowercase UUID the caller took once; the writer
   * generates one without it. Every attempt to save the same new row passes
   * the same key: the primary key then gives no second row, whatever became
   * of the first attempt. A create with the key of a settled refusal, `unknown`
   * too, takes its place in the journal whatever fields it carries. Throws
   * `DataError` `data.create-key-busy` while a mutation of the key has not
   * settled, and `data.create-key-invalid` for another form of a key or for a
   * scope kind root, which gets its key from the server.
   */
  readonly key?: Key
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
   * re-read, one that still accepts it keeps it in place. A changed sort field
   * shows in `needsRefresh` of the view as soon as the row shows it.
   */
  update(
    object: ObjectName,
    key: Key,
    values: Values,
    options: UpdateOptions,
    /** The lines of the row, only from `perform`, whose `checkCall` has judged them. */
    tabularSections?: SectionLines
  ): Mutation
  /**
   * Starts a `create` with the `await` policy (`docs/architecture/client-write.md`): the id is
   * `options.key`, the same for every attempt to save one new row, or one the
   * writer generates (`crypto.randomUUID`); T3 generates the id of a scope
   * kind root. `values` never carry the key; they go as given, `create` fills
   * none. A `create` of a key takes out a settled refusal of its earlier
   * `create`, whatever fields it carries. The confirmed
   * row of the answer becomes, once and first, part of every live `full` and
   * `window` view of the object whose filter accepts it — unless its pair was
   * purged or denied since the start of the attempt. Throws synchronously
   * only for a caller error, as a `DataError`: `data.unknown-object` for a
   * name outside the catalog, `data.field-not-writable` for the key or the
   * version of the row in `values` or in `creatorMember`, or for an
   * attribute without the insert grant in either,
   * `data.creator-member-not-taken` for `creatorMember` on an entry without
   * `creatorMembership`, `data.create-key-invalid` for a key that is not a
   * lowercase UUID or is given for a scope kind root, `data.create-key-busy`
   * while a mutation of the key has not settled.
   *
   * `tabularSections` — the lines of the row, only from `perform`, whose
   * `checkCall` has judged them.
   */
  create(
    object: ObjectName,
    values: Values,
    options?: CreateOptions,
    tabularSections?: SectionLines
  ): Mutation
  /**
   * Starts a `markDeletion` with the `await` policy (`docs/architecture/client-write.md`): by id
   * and version, no cells (the version path only); an own write it waited
   * for moves the version it was made over. It always sends a `run`,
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
   * Starts a `post` of a row, with its new `values` and `tabularSections` in
   * the same package or without any (`client-write.md` «Пакет команди»). The caller errors are those
   * of {@link update}. While another own mutation of the key has not settled the
   * call settles `refused` with `data.key-busy`, the journal unchanged: after
   * its refusal the server would post the row without what the user has just
   * entered. A `retry` of a refused `post` follows the same rule.
   */
  post(
    object: ObjectName,
    key: Key,
    values: Values,
    options: MarkDeletionOptions,
    tabularSections?: SectionLines
  ): Mutation
  /** Creates a row and posts it in one package; otherwise as {@link create}. */
  postNew(
    object: ObjectName,
    values: Values,
    options: CreateOptions,
    tabularSections?: SectionLines
  ): Mutation
  /** Starts an `unpost`: by id and version, through the key queue. */
  unpost(object: ObjectName, key: Key, options: MarkDeletionOptions): Mutation
  /** The mutation a row view of the entry shows (`createRowViews`). */
  mutationOf(object: ObjectName, key: Key, e: RowEntry): OwnMutation | undefined
  /** Inside a `commit`: a purge or `removed` erased the fields of the key queue. */
  erase(object: ObjectName, key: Key): void
  /**
   * Inside a `commit`: the slot of the row is gone; `hidden` — its access was
   * still being checked. The refusals of its key queue, also those yet to
   * come, then keep only {@link bareRefusal}; the values stay for `retry`.
   */
  slotDropped(object: ObjectName, key: Key, hidden: boolean): void
  /**
   * Inside a `commit`: a read found no row of a key without a slot. The same as
   * {@link slotDropped} of a hidden row, except a mutation that creates the row:
   * until its answer the row is absent by right.
   */
  absent(object: ObjectName, key: Key): void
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
   * A reader of the content of every mutation in the journal, bound to the
   * entry itself: it still answers after the entry has left (inspection).
   */
  contents(): (() => MutationContent | undefined)[]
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
  /**
   * The version epoch `version` belongs to (`client-write.md` «Версія
   * спроби»), never set without it; `null` — not known, nothing is sent.
   */
  epoch: string | null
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
   * The versions around its committed `run`, as the server answered: the one
   * under the row lock before its first operation, and the one each operation
   * left, `null` — none; `undefined` — no `ok` answer.
   */
  written:
    | {
        readonly before: number | null
        readonly after: readonly (number | null)[]
        readonly epoch: string
      }
    | undefined
  /** The last refusal its `run` got; a re-send keeps it until its own answer. */
  refusal: CommandError | undefined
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
  | {
      readonly ok: true
      readonly rows: Extract<MutationResult, { ok: true }>["rows"]
    }
  | Extract<MutationResult, { ok: false }>

/** The state a refusal leaves in the journal. */
type RefusedState = Exclude<MutationState, "pending">

/**
 * How one attempt settles (`settle` in {@link createOverlay}). `withdrawn` —
 * the lease goes, and `settled` resolves with the result the place gives; the
 * journal is not touched: the entry has already left it, or stays in it as it
 * is.
 */
type Outcome =
  | {
      readonly kind: "ok"
      readonly rows: Extract<Settle, { ok: true }>["rows"]
      /** The values of the row the own write confirmed: they wait to be judged. */
      readonly confirmed?: Values | undefined
    }
  | {
      readonly kind: "refused"
      readonly state: RefusedState
      readonly error: CommandError
    }
  | { readonly kind: "erased" }
  | { readonly kind: "closed"; readonly error: ClosedError }
  | { readonly kind: "withdrawn"; readonly result: Settle }

/**
 * The own mutation of a row view: its write mode, its actions and the field
 * mutations of the key queue.
 */
export interface OwnMutation {
  readonly policy: WritePolicy
  readonly view: RowMutation
  readonly fields: Readonly<Record<string, FieldMutation>>
}

/** How an entry left its key queue; `retry` is no exit: the entry stays. */
type ExitKind =
  "committed" | "cancelled" | "dismissed" | "replaced" | "erased" | "closed"

/** Whether the user acted on the mutation: its host status is then terminal. */
const BY_USER: Readonly<Record<ExitKind, boolean>> = {
  committed: false,
  cancelled: true,
  dismissed: true,
  replaced: true,
  erased: false,
  closed: false,
}

/**
 * What a mutation writes, kept and erased as one: a header cannot go while its
 * lines stay.
 */
export interface MutationContent {
  /**
   * The sent fields: every given one, but an `update` with `baseValues` drops
   * those equal to their base (`client-write.md` «`update`: база — клітинки й версія»).
   */
  readonly values: Values
  /** The lines of the row, checked and copied before the journal. */
  readonly tabularSections?: SectionLines | undefined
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
  readonly action: PerformableAction
  /** Команда створює рядок: `create` чи `post` нового рядка. */
  readonly creates: boolean
  /** The attempt writes fields or lines; kept when {@link content} is erased. */
  readonly carries: boolean
  /** The mark of a `markDeletion`; `undefined` for the other actions. */
  readonly mark: boolean | undefined
  /** A `create` of a scope kind root: no id is sent (P4 spec §6.13). */
  readonly root: boolean
  /** The `creatorMember` of a root `create`. */
  readonly creatorMember: Values | undefined
  /** The write mode: the row view reads the shown values through it. */
  readonly policy: WritePolicy
  /**
   * `undefined` — erased by a purge or `removed`: no `retry`, no start; or let
   * go once the mutation is over ({@link forget} in {@link createOverlay}).
   */
  content: MutationContent | undefined
  /**
   * The version the attempt sends without a checked cell: the caller's; of a
   * mark and of an edit over a day without a time — moved by the own writes it
   * waited for ({@link moveVersions}).
   */
  expectedVersion: number
  /**
   * The version epoch `expectedVersion` belongs to, also in a later `retry`:
   * by `callEpochOf` at the call.
   */
  readonly callEpoch: string | null
  /**
   * The base cells of the sent fields (`client-write.md` «`update`: база — клітинки й версія»):
   * the caller's `baseValues`; only a refused edit it covers hands its own
   * over ({@link supersede}), and a day without a time becomes a moment as the
   * attempt starts ({@link proceed}). Empty without a base and once erased.
   */
  cells: ReadonlyMap<string, unknown>
  /**
   * An own write of this queue sent every day without a time among the cells,
   * and `expectedVersion` is a version own writes left: only then the time of
   * the row of that version is the one the server gave that day
   * ({@link moveVersions}, {@link against}).
   */
  overOwnDay: boolean
  /** The caller gave `baseValues`: `expectedValues` on the wire, one retry. */
  readonly based: boolean
  state: JournalState
  error: CommandError | undefined
  /**
   * The slot of the row was last dropped while `hidden`, or a read found no
   * row after it: until a slot stands again nobody confirmed the access, so a
   * refusal, also a later one, is {@link bareRefusal}.
   */
  concealed: boolean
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
  | "object"
  | "key"
  | "action"
  | "creates"
  | "root"
  | "content"
  | "expectedVersion"
> &
  Partial<
    Pick<
      JournalEntry,
      "mark" | "creatorMember" | "based" | "cells" | "callEpoch"
    >
  >

/** The content of an action that writes no field. */
const NO_CONTENT: MutationContent = Object.freeze({
  values: Object.freeze({}),
})

/** What a mutation needs to cover a refusal, in the journal or before it. */
type Covering = Pick<EntrySpec, "action" | "creates" | "content" | "based">

/** The header fields a mutation carries; an erased one carries none. */
const headerOf = (entry: Pick<JournalEntry, "content">): Values =>
  entry.content?.values ?? {}

/** The tabular sections a mutation carries, by the same rule. */
const linesIn = (entry: Pick<JournalEntry, "content">): SectionLines =>
  entry.content?.tabularSections ?? {}

const carriesAll = (newer: object, refused: object): boolean =>
  Object.keys(refused).every((name) => Object.hasOwn(newer, name))

/** The actions each journal state gives, over all row variants. */
interface StateActions {
  readonly queued: { readonly cancel?: undefined }
  readonly pending: { readonly cancel?: () => boolean }
  readonly failed: {
    readonly retry?: (() => Mutation | undefined) | undefined
    readonly cancel: () => boolean
  }
  readonly conflict: {
    readonly cancel: () => boolean
    readonly overwrite?: undefined
  }
  readonly unknown: { readonly dismiss: () => boolean }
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
 * The facts of the store row that change what a journal state gives:
 * `removed` for `queued` and `pending` (`cancel`), values shown for the
 * states with a refusal: its actions (`retry`, `overwrite`) and whether its
 * error is whole ({@link bareRefusal}).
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
    case "unknown":
      return removed || hidden ? "no-values" : "values"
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
   * by the filter of the views (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»). Judged once, when the queue empties and no refusal
   * (`failed`, `conflict`, `unknown`) awaits the user. `scope` — the
   * stored scope of the confirmed row, `undefined` — unknown: the purge of a
   * pair erases the judge of its scope.
   */
  judge:
    | {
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

/*
 * Стан запису з відмови (`client-write.md` «Помилки»): спершу доля, потім код. Доля не
 * `not_applied` (`applied` — запис стоїть, а рядків і `changes` немає;
 * `unknown` — відповідь загубилась) — стан `unknown`, перечитування ключа,
 * лише `dismiss`: повтор чи повтор версійного шляху дав би дубль запису.
 * `not_applied` — таблиця за кодом: `reread` — перечитати ключ за ключем
 * (лише з власником); `stale` — позначка й запит `version`, без повтору;
 * `close` — сесію закрито, мутація нічого не показує. `unavailable` і
 * `internal` перечитують ключ: рядок міг змінитися поруч, хоч ця спроба й
 * не записала. `conflict` про інший об'єкт чи регістр (його пише хук тією
 * самою транзакцією) — `failed`: цього рядка ніхто не міняв, тож питати
 * людину, чиє значення лишити, нема про що. Чи дає `failed` повтор — вирішує
 * таблиця повторюваних кодів T0 (`isRetryable`), не цей перелік.
 */
interface Policy {
  readonly state: RefusedState | "closed"
  readonly reread: boolean
  readonly stale: boolean
}

function policyOf(error: CommandError, own: MetadataRef): Policy {
  // `session-changed` і `disposed` закривають сесію за будь-якої долі: мутація
  // виходить `dropped`, стан журналу їй не потрібен.
  if (
    (error.code === "command.unauthenticated" &&
      error.reason === LIMIT_REASONS.sessionChanged) ||
    (error.code === "command.unavailable" &&
      error.reason === LIMIT_REASONS.disposed)
  )
    return { state: "closed", reread: false, stale: false }
  if (fateOf(error) !== "not_applied")
    return { state: "unknown", reread: true, stale: false }
  switch (error.code) {
    case "command.conflict":
      return {
        state: isAboutAnother(error.object, own) ? "failed" : "conflict",
        reread: true,
        stale: false,
      }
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

/**
 * Caller errors of the header `values` of `create`, `update` and `fill` and of
 * the `creatorMember` record: a name outside the fields the operation writes
 * (`headerWriteFields`) — the key, the version or an attribute without the
 * grant. `call` — what the caller called, for the text of the error.
 */
export function refuseUnwritable(
  action: "create" | "update",
  call: What,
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
        ? what`${call}: values name ${knownField(entry.attributes, refused)}, which the ${ident(action)} does not write; it writes: ${namesOf(writable)}`
        : what`${call}: creatorMember names ${knownField(entry.attributes, refused)}, which the membership object ${ident(`${entry.kind}.${entry.name}`)} does not write; it writes: ${namesOf(writable)}`
    )
}

export function createOverlay(deps: {
  session: Session
  source: StoreSource
  index: CatalogIndex
  /** The time zone of the project. */
  timezone: string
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
  log(entry: CoreLogEntry): void
  /** `CoreLimits.journalMax`: the journal limit, a key queue included (`client-data.md` «Сховища, власність рядка й версія»). */
  journalMax: number
  /** Deliberate defects of the model test's self-check. */
  defects?: Defects
}): Overlay {
  const { session, source, index, timezone, objectOf, rowViews } = deps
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
    // Черга тримає свій суд, доки його не виконано чи не знято.
    if (queue.judge !== undefined) return
    byKey!.delete(key)
    if (byKey!.size === 0) journal.delete(object)
  }
  /**
   * «Що покрито» (`client-write.md` «`update`: база — клітинки й версія»): a
   * refusal is covered by a mutation that writes the same way
   * ({@link sameWrite}) and carries all its fields and tabular sections, one
   * with a base only by an edit with a base; an erased one by any mutation. A refused creation is
   * covered by any creation of its key: the row is one, and its author gives it
   * whole. The caller gives a newer mutation.
   */
  const covers = (newer: Covering, refused: JournalEntry) =>
    refused.error !== undefined &&
    (refused.content === undefined ||
      // Позначка не має полів: без звірки дії вона порожньо «покривала» б
      // кожен `update`, і навпаки.
      (sameWrite(newer, refused) &&
        // Мутація без бази не доводить, що людина бачила відмовлене значення.
        (!refused.based || newer.based === true) &&
        // Рядки, яких нова мутація не несе, зникли б із журналу без згоди.
        (refused.creates ||
          (carriesAll(headerOf(newer), refused.content.values) &&
            carriesAll(linesIn(newer), linesIn(refused))))))
  /**
   * Чи пишуть обидві мутації рядок однаково: та сама дія або збереження й `post`
   * з вмістом — після відмови проведення людина виправляє введене й лише
   * зберігає.
   * `unknown` проведення збереження не вирішує: воно не каже, чи проведено
   * документ.
   */
  const sameWrite = (newer: Covering, refused: JournalEntry): boolean => {
    if (newer.creates || refused.creates)
      return newer.creates && refused.creates
    if (newer.action === refused.action) return true
    if (newer.action === "post") return refused.action === "update"
    return (
      newer.action === "update" &&
      refused.action === "post" &&
      refused.state !== "unknown" &&
      // Без вмісту відмова лише про проведення: збереження її не вирішує.
      Object.keys({ ...headerOf(refused), ...linesIn(refused) }).length > 0
    )
  }
  // Спроби, чий `settled` ще не розв'язано, — і ті, що вже поза журналом
  // (скасовані в польоті), і ті, що чекають черги: закриття розв'язує всі.
  const unsettled = new Set<Attempt>()
  const unsettledKey = (object: ObjectName, key: Key) =>
    [...unsettled].some(
      ({ entry }) => entry?.object === object && entry.key === key
    )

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
    // `tidy` у `leave`/`advance` міг іти, поки суд ще стояв: без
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
    entry: Pick<JournalEntry, "object" | "key" | "creates" | "root" | "content">
  ): string | null | undefined {
    if (!entry.creates) return objectOf(entry.object).rows.get(entry.key)?.scope
    const o = objectOf(entry.object)
    const field = scopeFieldOf(o.entry)
    if (field === undefined) return null
    const value = headerOf(entry)[field]
    return entry.root || typeof value !== "string" ? undefined : value
  }

  function newAttempt(
    entry: Pick<JournalEntry, "object" | "key" | "creates" | "root" | "content">
  ): Attempt {
    let resolve!: (result: MutationResult) => void
    const settled = new Promise<MutationResult>((r) => (resolve = r))
    const id = nextMutationId()
    const { object } = entry
    const attempt: Attempt = {
      id,
      readEpoch: session.epochs.now(),
      scope: startScope(entry),
      live: true,
      version: 0,
      epoch: null,
      rebased: false,
      token: session.childToken(() => attempt.live),
      entry: undefined,
      settled,
      lease: undefined,
      result: undefined,
      written: undefined,
      refusal: undefined,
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
                ...writtenBy(attempt),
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

  /**
   * `post` за власною мутацією ключа, що ще не осіла: `refused`, без `run` і без
   * зміни журналу — для нового `post` і для `retry` відмовленого; `undefined` —
   * такої мутації немає чи дія інша.
   */
  // Після відмови попередника версія рядка та сама, і сервер провів би документ
  // без щойно введеного; після його `ok` версія викликача однаково застаріла.
  const postBusy = (
    action: PerformableAction,
    object: ObjectName,
    key: Key
  ): Mutation | undefined =>
    action === "post" && unsettledKey(object, key)
      ? settledMutation(nextMutationId(), {
          ok: false,
          error: new DataError(
            "data.key-busy",
            what`post on ${ident(objectOf(object).name)} was refused: an earlier mutation of the row has not settled`
          ),
        })
      : undefined

  /** The erasure error: names the action and object of the entry, never its key. */
  const erasedError = (action: Ident, object: Ident) =>
    new DataError(
      "data.mutation-erased",
      what`${action} on ${object} was erased before it started`
    )

  /** What a committed attempt left on its row, see {@link WrittenVersions}. */
  // Епоху судить мить осідання: перед ним може стояти перечитування. Сесія ще
  // без епохи суперечити відповіді не може, а пара порівнюється лише зі своєю
  // епохою. Епохою сесії вона не стає: її дає читання (`Session.acceptEpoch`).
  function writtenBy({ written }: Attempt): WrittenVersions {
    const after = written?.after ?? [null]
    const epoch = written?.epoch
    const current = session.versions.current()
    const known = after.filter((version) => version !== null)
    return epoch === undefined ||
      known.length < after.length ||
      (current !== null && epoch !== current)
      ? { writtenVersions: after.map(() => undefined), versionEpoch: undefined }
      : { writtenVersions: known, versionEpoch: epoch }
  }

  /**
   * `rows` закоміченої спроби, з яких відомий лише останній, — по елементу на
   * операцію: перечитування показує рядок після всього пакета.
   */
  const lastRow = (
    { written }: Attempt,
    row?: ServerRow
  ): readonly (ServerRow | undefined)[] => [
    ...(written?.after ?? [null]).slice(1).map(() => undefined),
    row,
  ]

  /**
   * The one end of an attempt that is over before its place settles it — the
   * user took the mutation out, or the session closed (`client-write.md`
   * «Помилки»). `settled` says what its `run` did by the last answer: an `ok`
   * — `ok` without a row, a refusal — that refusal, none — erased, nothing was
   * sent. Then the key goes to the next mutation.
   */
  function withdraw(entry: JournalEntry, attempt: Attempt) {
    settle(entry, attempt, {
      kind: "withdrawn",
      result:
        attempt.written !== undefined
          ? {
              ok: true,
              rows: lastRow(attempt),
            }
          : {
              ok: false,
              // Мутації в журналі вже немає, тож стирання її не знайде.
              error:
                attempt.refusal === undefined
                  ? erasedError(ident(entry.action), ident(entry.object))
                  : bareRefusal(attempt.refusal),
            },
    })
    if (current !== undefined) release(entry, attempt)
    // Після закриття ключа вже ніхто не тримає: `commit` лише писав би в журнал.
    else if (queueOf(entry.object, entry.key)?.busy === attempt)
      commit(() => release(entry, attempt), session.token())
  }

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
   * The epoch the caller's `expectedVersion` belongs to (`client-write.md`
   * «Версія спроби»): the caller's; without it the one of the stored row whose
   * version it is; else the session's.
   */
  function callEpochOf(
    action: PerformableAction,
    o: ObjectState,
    key: Key,
    options: UpdateOptions | MarkDeletionOptions
  ): string | null {
    const { expectedVersion, versionEpoch } = options
    // Не-епоха не дорівнює жодній епосі, тож тихо стала б «іншою».
    if (versionEpoch !== undefined && !isVersionEpoch(versionEpoch))
      throw new DataError(
        "data.version-required",
        what`${ident(action)} on ${ident(o.name)} got a versionEpoch that is not a row version epoch`
      )
    const e = o.rows.get(key)
    // Рядок ще може стояти в епосі до перемикання, і номер викликача — з неї.
    const held = e?.version === expectedVersion ? e.versionEpoch : null
    return versionEpoch ?? held ?? session.versions.current()
  }

  /**
   * The one way a new mutation enters the journal (`client-write.md`,
   * «Допуск»): a refusal of the judgement is the result; otherwise the entry
   * is placed and begins, or — the key busy — waits in its queue, not merged
   * with the previous one.
   */
  function admitNew(spec: EntrySpec): Mutation {
    const busy = postBusy(spec.action, spec.object, spec.key)
    if (busy !== undefined) return busy
    const admitted = judge(spec.object, spec.key, { fresh: spec })
    const refusal = refusedNew(admitted, ident(spec.action), ident(spec.object))
    if (refusal !== undefined) return refusal
    const queued = admitted.answer === "queue"
    const attempt = newAttempt(spec)
    const entry: JournalEntry = {
      mark: undefined,
      creatorMember: undefined,
      based: false,
      cells: new Map(),
      callEpoch: session.versions.current(),
      ...spec,
      carries:
        spec.creates ||
        (spec.content !== undefined && carriesContent(spec.content)),
      policy: "await",
      overOwnDay: false,
      // Стан до старту: передачу бази судять раніше, ніж `begin`.
      state: "queued",
      error: undefined,
      concealed: false,
      attempt,
      views: new Map(),
      carried: new Map(),
      statuses: new Map(),
    }
    attempt.entry = entry
    commit(() => {
      const queue = queueFor(entry.object, entry.key)
      queue.entries.push(entry)
      count++
      // Відкладений суд тут не йде: він чекає нової мутації — її `release`,
      // `cancel` чи `dismiss`.
      supersede(entry.object, entry.key, entry)
      if (!queued) begin(entry, attempt)
      else if (queue.entries[0] === entry) changed(entry)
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
   * Whether a refusal of the entry may be shown whole: its row gives values.
   * Without a slot (a `create`, a write with no view) nothing hides it, unless
   * the entry is `concealed`.
   */
  const showsValues = ({ object, key, concealed }: JournalEntry): boolean => {
    const e = objectOf(object).rows.get(key)
    return e === undefined
      ? !concealed
      : e.removed === undefined && e.stale.hidden === undefined
  }

  /** Until a slot stands again, the refusals of the entry are bare. */
  const conceal = (entry: JournalEntry): void => {
    entry.concealed = true
    if (entry.error === undefined) return
    entry.error = bareRefusal(entry.error)
    stripResult(entry.attempt)
    changed(entry)
  }

  /**
   * Leaves of the result of an attempt only what an erased refusal keeps
   * ({@link bareRefusal}): its status outside the journal reads the result,
   * and no later erasure finds an attempt that left or was replaced. What
   * `settled` already gave is its holder's.
   */
  function stripResult(attempt: Attempt) {
    const { result } = attempt
    if (result === undefined || result.ok || result.error instanceof DataError)
      return
    attempt.result = Object.freeze({
      ok: false,
      error: bareRefusal(result.error),
    })
    attempt.outside.cache = undefined
  }

  /**
   * Inside a `commit`: the one exit of an entry from its key queue (one
   * notification with the row). The judge of the own write, the release of
   * the key are the caller's: they differ by the place of the exit, not by
   * its kind.
   */
  function leave(entry: JournalEntry, kind: ExitKind) {
    stripResult(entry.attempt)
    const queue = queueOf(entry.object, entry.key)
    const at = queue?.entries.indexOf(entry) ?? -1
    // Запис виходить один раз: повторний вихід не міняє ні виду, ні лічильника.
    if (at >= 0) {
      queue!.entries.splice(at, 1)
      count--
      if (BY_USER[kind]) recordAction(entry.attempt.outside)
      tidy(entry.object, entry.key)
    }
    touch(entry)
  }

  /**
   * Lets the content of a mutation that is over go: out of the journal and with
   * its attempt settled. The attempt lives as long as the `Mutation` the
   * application holds, and would keep the input of the user after a loss of
   * access.
   */
  // Не в `leave`: скасована в польоті ще дістане відповідь, а після `ok` суд
  // власного запису відрізняє за вмістом стерту мутацію.
  function forget(entry: JournalEntry) {
    if (!inJournal(entry) && !unsettled.has(entry.attempt))
      entry.content = undefined
  }

  const isDay = (entry: CatalogEntry, field: string, value: unknown) => {
    const attribute = entry.attributes.find((a) => a.name === field)
    return (
      attribute !== undefined && dayWithoutTime(attribute, value) !== undefined
    )
  }
  /** Дні без часу серед клітинок: людина бачила власний запис, що ще летів. */
  const dayCells = ({ object, cells }: JournalEntry) =>
    [...cells].filter(([field, cell]) =>
      isDay(objectOf(object).entry, field, cell)
    )
  const sentDaysOf = (written: JournalEntry, next: JournalEntry) =>
    dayCells(next).every(([field, day]) => headerOf(written)[field] === day)

  /**
   * Inside a `commit`: the one rule of the version in the key queue
   * (`client-write.md` «Черга ключа запису й доказ бази»): only a mark and
   * an edit over a day without a time move. An own `ok` write took the row from
   * `before` to `after`, so a newer one still waiting that was made over
   * `before` in the epoch of the answer (`callEpoch`, also one the caller gave)
   * takes `after`. A foreign change leaves `before` unequal, and the server
   * refuses the caller's version honestly. A mark writes no field. A day has no
   * moment to compare until the write that sent it gives it one, so only that
   * write vouches for the time of the row it left (`overOwnDay`), and the own
   * writes after it carry that on. The version of the caller vouches for
   * nothing: its row may already hold a foreign time while the own answer still
   * travels.
   * Another `update` never moves: with a base its checked cells choose the
   * version, without one the caller's version is all that shows the server a
   * value its author has not seen.
   */
  function moveVersions(entry: JournalEntry, attempt: Attempt) {
    // Без епохи сесії невідомо, над якою версією зроблено позначку в черзі.
    if (!epochProves(attempt.written?.epoch, session.versions.current())) return
    const after = writtenBy(attempt).writtenVersions.at(-1)
    if (after === undefined) return
    let newer = false
    for (const next of queueOf(entry.object, entry.key)?.entries ?? []) {
      if (
        newer &&
        next.state === "queued" &&
        (next.action === "markDeletion" || dayCells(next).length > 0) &&
        next.callEpoch === session.versions.current() &&
        next.expectedVersion === attempt.written?.before
      ) {
        next.expectedVersion = after
        next.overOwnDay ||= sentDaysOf(entry, next)
      }
      // Старша — повторена, поки ця летіла: свою версію вона лишає.
      newer ||= next === entry
    }
  }

  /**
   * Inside a `commit`, wherever the queue changes: the one rule by which a
   * covered refusal leaves the journal (`client-write.md` «`update`: база —
   * клітинки й версія»). `answered` — the mutation just called or settled `ok`:
   * only it takes out an `unknown`, whose fate the user has not seen otherwise.
   * A refused edit that wrote nothing hands its bases to the nearest newer
   * mutation of its fields, only when that one covers it, has not
   * started and was made from the refused values: they never reached the server.
   */
  function supersede(object: ObjectName, key: Key, answered?: JournalEntry) {
    // Знімок: сусідом старшої відмови є й та, що виходить у цьому ж проході.
    const entries = [...(queueOf(object, key)?.entries ?? [])]
    entries.forEach((refused, at) => {
      const newer = entries.slice(at + 1)
      if (
        !newer.some(
          (e) =>
            (refused.state !== "unknown" || e === answered) &&
            covers(e, refused)
        )
      )
        return
      // Без бази чи стерта клітинок не має.
      const fields = refused.based ? [...refused.cells.keys()] : []
      const nearest = newer.find((e) =>
        fields.some((f) => Object.hasOwn(headerOf(e), f))
      )
      if (
        nearest?.state === "queued" &&
        fateOf(refused.error!) === "not_applied" &&
        covers(nearest, refused) &&
        fields.every((f) =>
          equalValue(nearest.cells.get(f), headerOf(refused)[f])
        )
      )
        nearest.cells = new Map([...nearest.cells, ...refused.cells])
      leave(refused, "replaced")
      forget(refused)
    })
  }

  /**
   * The one settle of an attempt, inside a `commit` unless `withdrawn`: the
   * lease goes first, then the state of the entry or its {@link leave}, then
   * `settled`, the judge of the own write and the views of a refusal that
   * stays. The place releases the key: an erasure also comes from the settle of
   * a read, where no write may start.
   */
  function settle(entry: JournalEntry, attempt: Attempt, outcome: Outcome) {
    unlease(attempt)
    switch (outcome.kind) {
      case "ok":
        moveVersions(entry, attempt)
        // До виходу: покриває `unknown` саме ця мутація, доки вона в черзі.
        supersede(entry.object, entry.key, entry)
        leave(entry, "committed")
        attempt.resolve({
          ok: true,
          rows: outcome.rows,
        })
        // Після `leave` черга вже може не мати записів, та в індексі вона
        // лишається: її тримає спроба (`busy`), доки місце не викличе
        // `release`, — тож суд має куди стати.
        if (outcome.confirmed !== undefined) confirmed(entry, outcome.confirmed)
        break
      case "refused": {
        // Значення стерто, доки відповідь летіла, чи прихований рядок покинув
        // сховище: повної відмови вже ніхто не поверне на екран.
        const slot = objectOf(entry.object).rows.get(entry.key)
        const error =
          entry.content === undefined || (slot === undefined && entry.concealed)
            ? bareRefusal(outcome.error)
            : outcome.error
        entry.state = outcome.state
        entry.error = error
        attempt.resolve({
          ok: false,
          error: showsValues(entry) ? error : bareRefusal(error),
        })
        changed(entry)
        supersede(entry.object, entry.key)
        break
      }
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
        break
      }
      case "withdrawn":
        attempt.resolve(outcome.result)
    }
    forget(entry)
  }

  /**
   * Inside a `commit`: the attempt no longer holds its key — it settled, and
   * so did its confirmation re-read, if it set one. The next mutation of the
   * key queue starts in this very `commit` (`client-write.md` «Черга ключа запису й доказ бази»).
   */
  function release(entry: JournalEntry, attempt: Attempt) {
    const queue = queueOf(entry.object, entry.key)
    if (queue === undefined || queue.busy !== attempt) return
    queue.busy = undefined
    advance(entry.object, entry.key)
    // Суд власного запису — після старту наступника: `judgeIfDone` бачить
    // зайнятий ключ і чекає кінця черги.
    judgeIfDone(entry.object, entry.key, queue)
  }

  /**
   * Inside a `commit`: the key queue is empty and holds no unresolved refusal —
   * the confirmed row of the own write is judged by the filter of the views
   * (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»). While a successor waits the row stays in the views and the store
   * (the successor checks its `baseValues` against it and takes its version); while a refusal (`failed`,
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
    current.judgeOwn(object, key, judged.values)
  }

  /**
   * Inside the settle `commit`: the own write of the key confirmed its row
   * (the `run` answer or the confirmation re-read) with `values`. An erased
   * mutation sets no judge.
   */
  function confirmed(entry: JournalEntry, values: Values) {
    // Стерту мутацію (права, `removed`, `purge`) вже знято з ключа: її пізнє
    // осідання не повертає суд, який стирання зняло.
    if (entry.content === undefined) return
    const queue = queueOf(entry.object, entry.key)
    // Судиться саме останній підтверджений рядок власного запису, а не рядок
    // сховища: після відмови перечитування могло принести чужий (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»).
    // Скоуп суду — слота після запису рядка (спека розміщення рядка §5.2): `purge` пари, куди
    // рядок пішов, стирає й суд. Корінь `create` сюди не доходить: `create`
    // осідає без `confirmed`, а ключ його черги лише адреса слота журналу.
    if (queue !== undefined)
      setJudge(entry.object, entry.key, queue, {
        values,
        scope: objectOf(entry.object).rows.get(entry.key)?.scope,
      })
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
   * Whether a field given to `update` equals its base in the wire form of its
   * type (`operationToWire`). A value or a base that has no wire form equals
   * nothing: the field is sent, and its attempt gives the refusal. A day
   * without a time equals only a base that is the same day: over a moment it
   * asks for a new time.
   */
  function equalsBase(
    o: ObjectState,
    field: string,
    value: unknown,
    base: unknown
  ): boolean {
    // База-день — власна правка, що ще летить: дроту такої бази немає, а той
    // самий день удруге переписав би час, який вона дістане.
    if (isDay(o.entry, field, base)) return value === base
    // Поле окремо: одне значення без форми дроту не вирішує за решту. Форму
    // порівнюють закодованою, бо `5n` і `"5"` — те саме `BigInt`, а рівні
    // значення чужого типу — помилка викликача, а не «без змін».
    const mapped = operationToWire(index, {
      action: "update",
      object: o.ref,
      id: "",
      expectedVersion: 1,
      values: { [field]: value },
      expectedValues: { [field]: base },
    })
    return (
      mapped.ok &&
      mapped.value.action === "update" &&
      equalValue(mapped.value.values, mapped.value.expectedValues)
    )
  }

  // Масив чи функція з іменованими полями покрили б `values`, але знімка
  // записувача не мають: у журнал ліг би живий об'єкт викликача.
  const baseCovers = (values: Values, base: unknown): boolean =>
    typeof base === "object" &&
    base !== null &&
    !Array.isArray(base) &&
    Object.keys(values).every((f) => Object.hasOwn(base, f))

  /** The cells of a mutation: the caller's `baseValues` of its fields. */
  const cellsOf = (values: Values, baseValues: Values | undefined) =>
    new Map<string, unknown>(
      baseValues && Object.keys(values).map((f) => [f, baseValues[f]])
    )

  /**
   * Inside a `commit`: erases the fields of every mutation of the queue (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»).
   */
  function eraseQueue(object: ObjectName, key: Key, queue: WriteQueue) {
    for (const entry of [...queue.entries]) {
      if (entry.content === undefined) continue
      entry.content = undefined
      if (entry.error !== undefined) entry.error = bareRefusal(entry.error)
      stripResult(entry.attempt)
      // Стертої бази не дістає ніхто: права на ці значення вже немає.
      entry.cells = new Map()
      if (entry.state === "queued")
        settle(entry, entry.attempt, { kind: "erased" })
      else changed(entry)
    }
    // Після циклу: стерту відмову покриває й сусід іншого поля.
    supersede(object, key)
    // Ключ стерто (права, `removed`): суд відкладеного запису втрачає сенс —
    // і в черзі без записів, що тримає лише суд.
    setJudge(object, key, queue, undefined)
  }

  /**
   * The cells of the entry against one row (`client-write.md` «`update`: база — клітинки й
   * версія»): `diverged` — a cell not equal to the row,
   * or a value of the row the catalog does not know; `checked` — every
   * cell compared (a field the row lacks, or that `fresh` refuses, checks
   * nothing); the version and its epoch are the row's only when every cell is
   * checked, else the mutation's own. A day without a time equals a moment of
   * that day only in the row an own write left (`overOwnDay`): in another one
   * the time may be a foreign change.
   */
  function against(
    entry: JournalEntry,
    row:
      | { values: Values; version: number; versionEpoch?: string | null }
      | undefined,
    fresh: (field: string) => boolean
  ): Base {
    const caller = {
      diverged: false,
      checked: entry.cells.size === 0,
      version: entry.expectedVersion,
      epoch: entry.callEpoch,
      cells: entry.cells,
    }
    if (row === undefined || entry.cells.size === 0) return caller
    const { attributes } = objectOf(entry.object).entry
    const isOwnRow =
      entry.overOwnDay &&
      row.version === entry.expectedVersion &&
      (row.versionEpoch ?? null) === entry.callEpoch
    const cells = new Map(entry.cells)
    let checked = 0
    for (const [field, cell] of entry.cells) {
      if (!Object.hasOwn(row.values, field) || !fresh(field)) continue
      const value = row.values[field]
      // Невідоме каталогу (`undefined`) не дорівнює нічому, навіть такій самій
      // клітинці: за нею може стояти інше чуже значення.
      const attribute = attributes.find((a) => a.name === field)
      if (
        value === undefined ||
        !(
          equalValue(value, cell) ||
          (isOwnRow &&
            attribute !== undefined &&
            isMomentOfSentDay(attribute, cell, value, timezone))
        )
      )
        return { ...caller, diverged: true }
      cells.set(field, value)
      checked++
    }
    if (checked !== entry.cells.size) return caller
    return {
      diverged: false,
      checked: true,
      version: row.version,
      epoch: row.versionEpoch ?? null,
      cells,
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
      {
        values: e.row.values,
        version: e.version,
        versionEpoch: heldEpoch(e.versionEpoch),
      },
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
   * ключа, а не спроба запису, що вже в журналі; `diverged` —
   * передперевірка бази на старті спроби; `holder` — спроба, що сама
   * тримає ключ (повтор версійного шляху, звірка бази з перечитаним
   * рядком), тож ключ для неї не зайнятий.
   */
  function judge(
    object: ObjectName,
    key: Key,
    attempt: {
      fresh?: Covering
      diverged?: boolean
      holder?: Attempt
    }
  ): WriteAnswer {
    const queue = queueOf(object, key)
    const busy = queue?.busy !== undefined && queue.busy !== attempt.holder
    const { fresh } = attempt
    // Новий запис займає місце відмови, яку покриває, і на зайнятому ключі:
    // правило `supersede` зніме її тим самим `commit`.
    const grows =
      fresh !== undefined &&
      !(queue?.entries.some((e) => covers(fresh, e)) ?? false)
    return admitWrite({
      ...NO_WRITE_FACTS,
      closed: !session.token().valid,
      "stale-object": deps.isStale(object),
      "journal-full": grows && count >= deps.journalMax,
      "key-busy": busy,
      "base-diverged": attempt.diverged ?? false,
    })
  }

  function send(entry: JournalEntry, attempt: Attempt, admitted: WriteAnswer) {
    const o = objectOf(entry.object)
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
    // Склад — тут, за рядком старту спроби, тож власні записи, яких вона
    // чекала, вже враховано.
    const command = commandPackage({
      action: entry.action,
      object: o.ref,
      // Локальний ключ слота кореня на дріт не йде: id кореня дає T3.
      id: entry.root ? undefined : entry.key,
      expectedVersion: entry.creates ? undefined : attempt.version,
      values: headerOf(entry),
      // Дріт (ADR-0096): `expectedValues` — клітинки рівно полів `values`
      // (`baseValues` покривають кожне поле, інакше `update` кидає).
      ...(entry.based
        ? { expectedValues: Object.fromEntries(entry.cells) }
        : {}),
      creatorMember: entry.creatorMember,
      tabularSections: entry.content?.tabularSections,
      mark: entry.mark,
    })
    source.run({ package: command, epoch: attempt.epoch }).then(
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

  function onResult(
    entry: JournalEntry,
    attempt: Attempt,
    result: CoreRunResult,
    local = false
  ) {
    // unreachable: `null` дають лише операції без рядка, видимого клієнту
    // (`ROWLESS_OPERATIONS`), а журнал їх не будує.
    const rows = (result.ok ? result.operations : []).map(({ row }) => {
      if (row === null)
        throw new Error("unreachable: the journal runs no rowless operation")
      return row
    })
    // У сховище йде лише рядок останньої операції: проміжного стану пакета
    // вигляд не показує.
    const row = rows.at(-1)
    // Ключ кореня — з відповіді, на кожному шляху осідання `ok` нижче.
    if (entry.root && result.ok) attempt.key = rootKeyOf(entry, result)
    if (result.ok)
      attempt.written = {
        before: result.operations[0]!.previousVersion,
        after: result.operations.map(({ writtenVersion }) => writtenVersion),
        epoch: result.epoch,
      }
    else attempt.refusal = result.error
    // Скасовано чи закрито: відповідь нічого не пише (токен спроби). Ключ
    // спроба тримала до цієї відповіді: дві спроби ключа разом не летять.
    if (!attempt.live && !afterCancel()) {
      withdraw(entry, attempt)
      return
    }
    if (!result.ok) {
      fail(entry, attempt, result.error, local)
      return
    }
    if (entry.creates) {
      const ran = commit((writer) => {
        const shown = settleCreate(writer, entry, attempt, result, row)
        // Запис рядка й зняття мутації — одне сповіщення (`client-write.md` «Спроба й write-back»).
        settle(entry, attempt, {
          kind: "ok",
          rows: shown === undefined ? lastRow(attempt) : rows,
        })
        release(entry, attempt)
      }, tokenOf(attempt))
      if (!ran) withdraw(entry, attempt)
      return
    }
    const o = objectOf(entry.object)
    // Рядок `run` — без лінивих колонок (`data-read.md` «Конверт і обробник»): змінене ліниве поле він не
    // підтверджує, тож власник отримує його з форми картки до осідання.
    const lazy = o.lazyFields.some((f) => Object.hasOwn(headerOf(entry), f))
    const owned = () => (o.rows.get(entry.key)?.owners ?? 0) > 0
    let form: "list" | "card" | undefined
    let separate = false
    // Перечитування ключа без власника нічого не пише (`client-write.md` «Спроба й write-back»), тож
    // без значень з відповіді (немає `row` чи інша епоха) він осідає з
    // `rows` без рядків без читання.
    const withoutRow = () => {
      settle(entry, attempt, {
        kind: "ok",
        rows: lastRow(attempt),
      })
      release(entry, attempt)
    }
    if (row === undefined) {
      if (!owned()) {
        if (!commit(withoutRow, tokenOf(attempt))) withdraw(entry, attempt)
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
          else withoutRow()
          return
        }
        if (defects.has("settle-separate-commit")) {
          confirmed(entry, row.values)
          separate = true
          return
        }
        // Запис рядка й зняття мутації — одне сповіщення (`client-write.md` «Спроба й write-back»); у
        // ньому ж стартує наступна мутація ключа — з уже записаною базою.
        settle(entry, attempt, {
          kind: "ok",
          rows: marked(entry, attempt) ? lastRow(attempt) : rows,
          confirmed: row.values,
        })
        release(entry, attempt)
      }, tokenOf(attempt))
      if (!ran) {
        withdraw(entry, attempt)
        return
      }
      if (separate) {
        commit(() => {
          settle(entry, attempt, {
            kind: "ok",
            rows: marked(entry, attempt) ? lastRow(attempt) : rows,
          })
          release(entry, attempt)
        }, tokenOf(attempt))
        return
      }
      if (form === undefined) return
    }
    // unreachable: сюди доходять лише дії над наявним рядком, а `null`
    // «після» дріт (`wireRunResultFor`) приймає лише для дій
    // `ACTIONS_WITHOUT_WRITTEN_VERSION`.
    const version = row?.version ?? result.operations.at(-1)!.writtenVersion
    if (version === null)
      throw new Error("unreachable: the run left no written version")
    reread(entry, attempt, form, { version, epoch: result.epoch })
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
    unconfirmed: { version: number; epoch: string }
  ) {
    deps.reread(entry.object, entry.key, {
      form,
      unconfirmed,
      onCommit: atScope((outcome) => {
        queueMicrotask(sendQueued)
        if (!attempt.live && !afterCancel()) {
          withdraw(entry, attempt)
          return
        }
        const row =
          outcome.kind === "read" && !marked(entry, attempt)
            ? outcome.row
            : undefined
        settle(entry, attempt, {
          kind: "ok",
          rows: lastRow(attempt, row),
          // Рядок перечитування підтверджує власний запис так само, як рядок
          // `run` (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»): суд — по спорожнінні черги.
          confirmed: row?.values,
        })
        release(entry, attempt)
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
   * У `commit` осідання перечитування ключа, якому відмовлено в записі:
   * ключ не прочитано — виглядам об'єкта лишається вимога, інакше застаріле
   * значення стояло б до інтервалу. Епоха наступна, бо читання, що вже
   * летить, могло стартувати до відмови.
   */
  function requireUnread(entry: JournalEntry, outcome: RereadOutcome) {
    if (outcome.kind === "read") return
    if (current === undefined)
      throw new Error("a re-read settles outside its commit")
    current.markViews(entry.object, {
      unconfirmedSince: session.epochs.next(),
    })
  }

  /**
   * The one retry of the version path (`client-write.md` «Конфлікт»): the key is
   * re-read by key — the card form for a lazy field — and in the `commit`
   * that settles the re-read the cells are checked against the row the
   * re-read answered (not the store, so a key without an owner too). Every
   * cell checked and equal to a row of another pair (version, epoch)
   * — the same attempt goes once more with that pair and the same
   * fields; otherwise it settles `conflict` with the refusal. The
   * mutation stays `pending` meanwhile, the attempt holds the key.
   */
  function rebase(entry: JournalEntry, attempt: Attempt, error: CommandError) {
    const lazy = objectOf(entry.object).lazyFields.some((f) =>
      Object.hasOwn(headerOf(entry), f)
    )
    deps.reread(entry.object, entry.key, {
      form: lazy ? "card" : "list",
      onCommit: atScope((outcome) => {
        queueMicrotask(sendQueued)
        // Вимога — виглядам, а не спробі: як і в `fail`, її ставить і мертва спроба.
        requireUnread(entry, outcome)
        // Осідання першого `run`: повтор бере нову оренду.
        unlease(attempt)
        if (!attempt.live && !afterCancel()) {
          withdraw(entry, attempt)
          return
        }
        // Звірка — з рядком відповіді перечитування; без рядка — нічого не
        // звірено.
        const base =
          entry.content === undefined ? undefined : answered(entry, outcome)
        // Пара, а не номер: після відновлення бази рядок з рівною базою може
        // мати той самий номер в іншій епосі, і чесна правка мусить пройти.
        if (
          base?.checked === true &&
          (base.version !== attempt.version || base.epoch !== attempt.epoch)
        ) {
          if (!defects.has("retry-keeps-pair")) {
            attempt.version = base.version
            attempt.epoch = defects.has("retry-left-epoch")
              ? session.versions.previous()
              : base.epoch
          }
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
    const policy = policyOf(judged(error), objectOf(entry.object).ref)
    if (policy.state === "closed") {
      if (!isClosedError(error))
        throw new Error(`unreachable: the closed policy for ${error.code}`)
      const ran = commit(() => {
        settle(entry, attempt, { kind: "closed", error })
        release(entry, attempt)
      }, tokenOf(attempt))
      if (!ran) withdraw(entry, attempt)
      return
    }
    // Значень з відповіді немає, тож ключ перечитується; ключ без
    // власника перечитувати нема для кого.
    const owned = (objectOf(entry.object).rows.get(entry.key)?.owners ?? 0) > 0
    // `docs/architecture/client-write.md` «Конфлікт»: поля сервер звіряє сам, тож
    // `version` спробі з базою дає лише інша епоха версій — після відновлення бази
    // той самий номер нічого не доводить. Рядок нової епохи клієнт звіряє сам, і
    // чесна правка проходить за один повтор. Стан `conflict` каже, що відмова —
    // про цей рядок: чужої версії перечитування ключа не змінить.
    if (
      !local &&
      policy.state === "conflict" &&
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
    const rereads = policy.reread && !entry.root && (owned || entry.creates)
    // Позначку `stale-client` наступник черги мусить побачити на своєму
    // старті (відмова без транспорту), тож ключ звільняється після неї.
    const marks = policy.stale && !local
    const { state } = policy
    // До осідання: заміна відмови в ньому вже відпускає вміст ({@link forget}).
    const lazy = objectOf(entry.object).lazyFields.some((f) =>
      Object.hasOwn(headerOf(entry), f)
    )
    const ran = commit((writer) => {
      if (entry.creates) settleCreate(writer, entry, attempt)
      settle(entry, attempt, { kind: "refused", state, error })
      // Без перечитування підтвердження наступник стартує в цьому ж `commit`.
      if (!rereads && !marks) release(entry, attempt)
    }, tokenOf(attempt))
    if (!ran) withdraw(entry, attempt)
    if (marks) {
      deps.staleClient(entry.object)
      commit(() => release(entry, attempt), session.token())
    }
    if (rereads) {
      // Наступник черги стартує в `commit` осідання перечитування чи на
      // його строку `REREAD_TIMEOUT_MS` (`client-write.md` «Черга ключа запису й доказ бази»).
      deps.reread(entry.object, entry.key, {
        form: lazy ? "card" : "list",
        onCommit: atScope((outcome) => {
          requireUnread(entry, outcome)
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
   * base (`client-write.md` «`update`: база — клітинки й версія», «Передперевірка на старті»): a diverged base settles `conflict` without a
   * `run`.
   */
  function begin(entry: JournalEntry, attempt: Attempt) {
    const queue = queueFor(entry.object, entry.key)
    attempt.readEpoch = session.epochs.now()
    attempt.scope = startScope(entry)
    entry.attempt = attempt
    entry.statuses.clear()
    entry.error = undefined
    // Стертий запис не стартує (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»): значень для `run` немає.
    if (entry.content === undefined) {
      // Вона вже не почнеться: виходить `dropped` з `data.mutation-erased`.
      settle(entry, attempt, { kind: "erased" })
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
    if (admitted.answer === "start" && !base.checked) {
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
      withdraw(entry, attempt)
      return
    }
    deps.reread(entry.object, entry.key, {
      form: "card",
      onCommit: atScope((outcome) => {
        queueMicrotask(sendQueued)
        // Скасовано чи стерто до відправлення `run`.
        if (!attempt.live && !afterCancel()) {
          withdraw(entry, attempt)
          return
        }
        if (entry.content === undefined) {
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

  /** Inside a `commit`: the attempt after its base check — a conflict or its `run`. */
  function proceed(
    entry: JournalEntry,
    attempt: Attempt,
    base: Base,
    admitted: WriteAnswer
  ) {
    // Закриття осідає спробу саме; `queue` тут неможливий: ключ вільний чи
    // тримає його ця спроба.
    if (admitted.answer === "refuse") return
    if (
      admitted.answer === "refuse-state" &&
      admitted.condition === "base-diverged"
    ) {
      settle(entry, attempt, {
        kind: "refused",
        state: "conflict",
        error: BASE_DIVERGED,
      })
      release(entry, attempt)
      return
    }
    attempt.version = base.version
    attempt.epoch = base.epoch
    entry.cells = base.cells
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
          values: frozenValues({ ...e.row.values, ...headerOf(entry) }),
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
        withdraw(entry, attempt)
        return
      }
      if (entry.content !== undefined) {
        send(entry, attempt, admitted)
        return
      }
      commit(() => {
        settle(entry, attempt, { kind: "erased" })
        release(entry, attempt)
      }, session.token())
    })
  }

  /**
   * An action as a snapshot gives it, the one check of all of them: the user
   * decided over what that snapshot showed, so it acts only while the journal
   * still offers it — the same attempt in the same state, and the action table
   * names it over the row of now. Otherwise it changes neither the journal nor
   * the transport: a refusal the user has not seen stays with its actions.
   */
  const offered = <R>(
    entry: JournalEntry,
    name: "retry" | "cancel" | "dismiss",
    act: (entry: JournalEntry, attempt: Attempt) => R
  ) => {
    const { attempt, state } = entry
    return (): R | undefined => {
      if (!held(entry, attempt) || entry.state !== state) return undefined
      const e = objectOf(entry.object).rows.get(entry.key)
      const now: { readonly [A in typeof name]?: unknown } = actionsOf(
        state,
        entry,
        e?.removed !== undefined,
        e?.stale.hidden !== undefined
      )
      return now[name] === undefined ? undefined : act(entry, attempt)
    }
  }
  // Відповідь дії — чи вона подіяла: чинність виводить лише `offered`.
  const effective =
    (act: () => boolean | undefined): (() => boolean) =>
    () =>
      act() === true
  const cancelOf = (entry: JournalEntry) =>
    effective(offered(entry, "cancel", cancel))

  /**
   * The actions of a journal entry by its state and the row variant: every action of the state is a field, one that
   * depends on facts is `undefined` without them. A row with values —
   * `failed`: `retry` (`undefined` after a purge or `removed` erased the
   * fields, or when the refusal is not {@link isRetryable}), `cancel`;
   * `conflict`: `cancel`, `overwrite` (`undefined` until #813). A `hidden`
   * or `removed` row gives no `retry` or `overwrite`: its values are not the
   * user's to repeat; `removed` cancels `pending` too.
   * `unknown` — `dismiss`. One table for the row view, the field views and
   * the host status; when an action of an older snapshot acts — {@link offered}.
   */
  const actionTable: ActionTable = {
    queued: (_, removed) => (removed ? { cancel: undefined } : {}),
    pending: (entry, removed) => (removed ? { cancel: cancelOf(entry) } : {}),
    failed: (entry, removed, hidden) => {
      const cancel = cancelOf(entry)
      if (removed || hidden) return { cancel }
      return {
        retry:
          entry.content === undefined || !isRetryable(judged(entry.error!))
            ? undefined
            : offered(entry, "retry", retry),
        cancel,
      }
    },
    conflict: (entry, removed, hidden) =>
      removed || hidden
        ? { cancel: cancelOf(entry) }
        : { cancel: cancelOf(entry), overwrite: undefined },
    unknown: (entry) => ({
      dismiss: effective(offered(entry, "dismiss", dismiss)),
    }),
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
    // Рядок без значень не віддає й тексту: доступ до нього ще перевіряється.
    // Повну відмову запис тримає: підтверджений рядок показує її знову.
    const errorOf = () =>
      removed || hidden ? bareRefusal(entry.error!) : entry.error!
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
          error: errorOf(),
          ...(removed || hidden
            ? {}
            : { action: entry.action, carries: entry.carries }),
          ...actionsOf(state, entry, removed, hidden),
        })
        break
      case "conflict":
        view = Object.freeze({
          id,
          state,
          error: errorOf(),
          ...actionsOf(state, entry, removed, hidden),
        })
        break
      case "unknown":
        view = Object.freeze({
          id,
          state,
          error: errorOf(),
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
    const base = { id: attempt.id, value: headerOf(entry)[field] }
    if (state === "queued" || state === "pending")
      view = Object.freeze({ ...base, state })
    else {
      const error = entry.error!
      const field1 =
        entry.action === "update" &&
        entry.based &&
        entry.content !== undefined &&
        Object.keys(entry.content.values).length === 1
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
   * entry. Erased entries carry no field.
   */
  function fieldsOf(
    queue: WriteQueue
  ): Readonly<Record<string, FieldMutation>> {
    const owners = new Map<string, JournalEntry>()
    for (const entry of queue.entries) {
      if (entry.content === undefined) continue
      for (const field of Object.keys(entry.content.values))
        owners.set(field, entry)
    }
    if (owners.size === 0) return NO_FIELD_MUTATIONS
    // Без прототипу (як `NO_FIELD_MUTATIONS`): ім'я реквізиту `constructor`
    // чи `__proto__` — звичайний ключ словника.
    const fields = Object.create(null) as Record<string, FieldMutation>
    for (const [field, entry] of owners) fields[field] = carriedOf(entry, field)
    return Object.freeze(fields)
  }

  /**
   * «Скасувати» (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»): the mutation leaves the journal; the cells and
   * the versions of the other mutations stay as they are.
   */
  function cancel(entry: JournalEntry, attempt: Attempt): boolean {
    return commit(() => {
      const queue = queueOf(entry.object, entry.key)
      attempt.live = false
      leave(entry, "cancelled")
      // Відмову розв'язано: відкладений суд власного запису (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»).
      if (queue !== undefined) judgeIfDone(entry.object, entry.key, queue)
      forget(entry)
    }, session.token())
  }

  /**
   * «Скасувати показ» of `unknown` (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»): the mutation leaves the journal;
   * its `run` may have committed, so its base is handed to nobody.
   */
  function dismiss(entry: JournalEntry, attempt: Attempt): boolean {
    return commit(() => {
      const queue = queueOf(entry.object, entry.key)
      attempt.live = false
      leave(entry, "dismissed")
      if (queue !== undefined) judgeIfDone(entry.object, entry.key, queue)
      forget(entry)
    }, session.token())
  }

  function retry(entry: JournalEntry, attempt: Attempt): Mutation | undefined {
    const admitted = judge(entry.object, entry.key, {})
    if (admitted.answer === "refuse") return undefined
    // Власна відмова осіла, тож сама себе зайнятою не робить. Запис лишається з
    // діями: коли та мутація осяде, «Повторити» подіє.
    const busy = postBusy(entry.action, entry.object, entry.key)
    if (busy !== undefined) return busy
    const next = newAttempt(entry)
    next.entry = entry
    commit(() => {
      // Повтор — нова мутація: стан відмови осідає термінальним.
      recordAction(attempt.outside)
      stripResult(attempt)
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

  /**
   * The caller error of a name outside the catalog in `values`. The unknown
   * name is the caller's and is never repeated: `what` lists the attributes
   * the object declares. A name inside `creatorMember` is judged against the
   * membership object: `membership` names it and lists its attributes instead.
   */
  function unknownAttribute(
    action: "create" | "update",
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

  /**
   * Мутація наявного рядка: `update` або `post`, з полями чи без них. Поля пише
   * `update` пакета, тож помилки викликача в них — помилки `update`.
   */
  function save(
    action: "update" | "post",
    object: ObjectName,
    key: Key,
    values: Values,
    options: UpdateOptions,
    tabularSections: SectionLines | undefined
  ): Mutation {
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
        what`${ident(action)} on ${on} has no valid expectedVersion`
      )
    const callEpoch = callEpochOf(action, o, key, options)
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
    refuseUnwritable("update", what`update on ${on}`, o.entry, values)
    const baseValues = (options as Partial<UpdateOptions>).baseValues
    const based = baseValues !== undefined
    // Поле без клітинки не звірити й не покласти в `expectedValues`: така
    // база — помилка викликача, до журналу й транспорту.
    if (based && !baseCovers(values, baseValues))
      throw new DataError(
        "data.base-values-incomplete",
        what`update on ${on}: baseValues do not cover every field of values; pass a plain object: field → the value the user saw in it`
      )
    // Поле, рівне базі, — не правка: воно не йде за будь-якого стану черги,
    // а попередник чи відмова того самого поля лишається зі своїм
    // значенням (`client-write.md` «`update`: база — клітинки й версія»).
    const sent: Values = Object.freeze(
      based
        ? Object.fromEntries(
            Object.entries(values).filter(
              ([f, value]) => !equalsBase(o, f, value, baseValues[f])
            )
          )
        : { ...values }
    )
    // Слати нічого: до допуску, тож ні закрите ядро, ні повний журнал не
    // відмовляють у тому, чого людина не міняла.
    if (based && Object.keys(sent).length === 0)
      return settledMutation(nextMutationId(), {
        ok: true,
        key,
        rows: [undefined],
        writtenVersions: [undefined],
        versionEpoch: undefined,
      })
    // Стан запису — не помилка викликача: та сама форма відмови, що й від
    // сервера (`settled` з `failed`), без журналу й транспорту.
    return admitNew({
      object,
      key,
      action,
      creates: false,
      root: false,
      content: Object.freeze({ values: sent, tabularSections }),
      based,
      cells: cellsOf(sent, baseValues),
      expectedVersion,
      callEpoch,
    })
  }

  /** Мутація, що створює рядок: `create` або `post` нового рядка. */
  function insert(
    action: "create" | "post",
    object: ObjectName,
    values: Values,
    options: CreateOptions | undefined,
    tabularSections: SectionLines | undefined
  ): Mutation {
    const o = objectOf(object)
    const on = ident(o.name)
    // Ознака кореня з власним ядром створення — з каталогу.
    const root = o.entry.rootCreate === true
    const creatorMember = (options as Partial<CreateOptions> | undefined)
      ?.creatorMember
    // `creatorMember` поза коренем з творцем — помилка викликача (`client-write.md`, «`create`»).
    if (creatorMember !== undefined && o.entry.creatorMembership === undefined)
      throw new DataError(
        "data.creator-member-not-taken",
        what`create on ${on}: the object takes no creatorMember`
      )
    const given = (options as Partial<CreateOptions> | undefined)?.key
    // Інший регістр того самого UUID був би для клієнта іншим рядком, ніж
    // той, що віддасть сервер.
    if (given !== undefined && (root || !isRowKey(given)))
      throw new DataError(
        "data.create-key-invalid",
        root
          ? what`create on ${on} got a key, and the object is a scope kind root`
          : what`create on ${on} got a key that is not a lowercase UUID`
      )
    // Без ключа викликача id генерує writer; у кореня — лише ключ слота
    // журналу, на дріт не йде.
    const key = given ?? crypto.randomUUID()
    // Не черга: друга спроба після успіху першої лише дістала б `exists`, а
    // викликач мав би дві мутації одного рядка.
    if (given !== undefined && unsettledKey(object, key))
      throw new DataError(
        "data.create-key-busy",
        what`create on ${on} got a key whose earlier mutation has not settled`
      )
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
    refuseUnwritable("create", what`create on ${on}`, o.entry, values)
    if (creatorMember !== undefined && membership !== undefined)
      refuseUnwritable(
        "create",
        what`create on ${on}`,
        membership,
        creatorMember,
        "creatorMember"
      )
    const sent = Object.freeze({ ...values })
    // У черзі чекає лише створення ключа, який ще перечитують після
    // `unknown`: відмова осіла, а місце ключа зайняте.
    return admitNew({
      object,
      key,
      action,
      creates: true,
      root,
      content: Object.freeze({ values: sent, tabularSections }),
      creatorMember:
        creatorMember === undefined
          ? undefined
          : Object.freeze({ ...creatorMember }),
      // Версії в рядка ще немає: `create` її не шле.
      expectedVersion: 0,
    })
  }

  /** `expectedVersion` виклику, який судить лише версія. */
  function versionOf(
    action: "markDeletion" | "unpost",
    on: Ident,
    options: MarkDeletionOptions
  ): number {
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
        what`${ident(action)} on ${on} has no valid expectedVersion`
      )
    return expectedVersion
  }

  return {
    update: (object, key, values, options, tabularSections) =>
      save("update", object, key, values, options, tabularSections),

    create: (object, values, options, tabularSections) =>
      insert("create", object, values, options, tabularSections),

    post: (object, key, values, options, tabularSections) =>
      save("post", object, key, values, options, tabularSections),

    postNew: (object, values, options, tabularSections) =>
      insert("post", object, values, options, tabularSections),

    unpost(object, key, options) {
      const o = objectOf(object)
      const expectedVersion = versionOf("unpost", ident(o.name), options)
      return admitNew({
        object,
        key,
        action: "unpost",
        creates: false,
        root: false,
        // Полів дія не несе, як і позначка.
        content: NO_CONTENT,
        expectedVersion,
        callEpoch: callEpochOf("unpost", o, key, options),
      })
    },

    markDeletion(object, key, mark, options) {
      const o = objectOf(object)
      const on = ident(o.name)
      const expectedVersion = versionOf("markDeletion", on, options)
      const callEpoch = callEpochOf("markDeletion", o, key, options)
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
      return admitNew({
        object,
        key,
        action: "markDeletion",
        creates: false,
        root: false,
        // Позначка не несе полів: клітинок і бази немає, лише версія.
        content: NO_CONTENT,
        mark,
        expectedVersion,
        callEpoch,
      })
    },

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

    slotDropped(object, key, hidden) {
      for (const entry of queueOf(object, key)?.entries ?? []) {
        if (hidden) conceal(entry)
        else entry.concealed = false
      }
    },

    absent(object, key) {
      for (const entry of queueOf(object, key)?.entries ?? [])
        if (!entry.creates) conceal(entry)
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
              entry.content !== undefined &&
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
      for (const entry of entriesOf()) {
        recordExit(entry.attempt.outside, {
          state: "dropped",
          error: errorOf(entry.attempt),
        })
        stripResult(entry.attempt)
        entry.content = undefined
      }
      for (const attempt of [...unsettled]) {
        const error = errorOf(attempt)
        recordExit(attempt.outside, { state: "dropped", error })
        attempt.resolve({ ok: false, error })
        // Скасованої в польоті в журналі вже немає, а вміст вона ще тримала.
        if (attempt.entry !== undefined) attempt.entry.content = undefined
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

    contents: () => [...entriesOf()].map((entry) => () => entry.content),

    entries: () =>
      [...entriesOf()].map((entry) => ({
        object: entry.object,
        key: entry.key,
        id: entry.attempt.id,
        policy: entry.policy,
        state: entry.state,
        erased: entry.content === undefined,
      })),
  }
}
