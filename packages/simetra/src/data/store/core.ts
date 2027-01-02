import { DataError, count, ident, namesOf, what } from "../errors"
import { createAttempts, type AttemptEvent } from "./attempts"
import {
  FILTER_IN_MAX,
  READ_LIMIT_MAX,
  type CatalogEntry,
  type CatalogIndex,
  type OrderBy,
  fieldInfoOf,
  filterCollator,
  type SignalTransport,
  type VersionValue,
  attributeDefaults,
  headerWriteFields,
} from "simetra/model"
import type { DefectFlag } from "./defects"
import { keyId, pairId, type Epochs, type PairBarrier } from "./epoch"
import { createObjectStore, rowOutdated } from "./object-store"
import {
  createOverlay,
  type CreateOptions,
  type MarkDeletionOptions,
  type JournalInspection,
  type MutationContent,
  type UpdateOptions,
} from "./overlay"
import { createSectionStore } from "./section-store"
import { createSession, type Scope } from "./session"
import {
  applySnapshot,
  dehydrate,
  parseRightsPart,
  parseSnapshot,
  type SsrContext,
} from "./ssr"
import { createRowViews, purgedSnapshot } from "./snapshot"
import { createBatcher } from "./batcher"
import {
  deniesSomePair,
  judgeCan,
  judgeRows,
  rememberedReads,
  type CanOptions,
  type CoreCanAnswer,
  type PlannedRead,
  reopenedPairs,
  rightsFactsOf,
} from "./rights"
import {
  ReadLimiterClosed,
  isForeignRead,
  partTarget,
  readKeys,
  requestOf,
  tracked,
  type CorePart,
  type CoreReadItem,
  type CoreReadResult,
  type CoreSource,
  type ReadEvent,
  type StoreSource,
} from "./source"
import {
  createGate,
  forgeFlight,
  isPermit,
  issueTestFlight,
  type Flight,
  type Permit,
} from "./sync/flight"
import {
  createKeyQueue,
  flightInvalidated,
  flightSettled,
  isKeyQueued,
  keysQueued,
  keysTaken,
  queuedKeyCount,
} from "./sync/key-queue"
import { settlePass, type SettleEntry } from "./sync/settle-pass"
import {
  addRequirement,
  createTargetState,
  derivedInputChanged,
  inFlight,
  isVisible,
  requirementOf,
  slotChanged,
  startFlight,
  takeRefresh,
} from "./sync/target-state"
import type {
  AdmissionCondition,
  DueCause,
  ReadCause,
  ReadTarget,
  ReadWhy,
  RequirementKind,
  ServicePart,
  SettleOutcome,
  SiteCode,
} from "./sync/vocabulary"
import { listKind, orderPathObjects, type ObjectState } from "./forms"
import type { PreloadedResult, ResultSpec } from "./result-view"
import {
  createRightsLosses,
  type RightsLoss,
  type RightsLosses,
} from "./rights-loss"
import {
  cancelPages,
  requireConfirmation,
  type ServiceTarget,
  type StoreOps,
} from "./readers"
import {
  REJOIN_JITTER_MS,
  RIGHTS_JITTER_MS,
  createReceiver,
  type Receiver,
  type SignalRead,
} from "./receiver"
import { createScheduler } from "./scheduler"
import { createPerform } from "./perform"
import { createRegisterWrites } from "./register-write"
import { HIDDEN_TAB } from "./sync/admission"
import { MIN_VERSION_RETRIES } from "./sync/retry-budget"
import {
  createRegistry,
  required,
  inPause,
  requirementHold,
  requirementPending,
  requireUnreadKeys,
  settleTarget,
  type Subset,
  type SubsetRegistry,
  isResult,
  resultViews,
  resultsOf,
  targetName,
  type HeldTarget,
  type ResultHandle,
  type ResultView,
} from "./subsets"
import {
  activeViews,
  createWriter,
  catchUp,
  cellsDue,
  deniedPairs,
  hasDueViews,
  nextViewDue,
  resultDue,
  revalidate,
  revalidateTargets,
  revalidateHolders,
  revalidateHydrated,
  holdersOf,
  holdsKeys,
  loseCells,
  pathViewsOf,
  tailCause,
  requirementDue,
  viewDue,
  dueFirstLoads,
  invalidateLoads,
  admitViews,
  singleFlight,
  rereadKey,
  setVisible,
  isBusy,
  whenIdle,
  type WriterContext,
} from "./writer"
import {
  DEFAULT_CORE_LIMITS,
  isUnknownValue,
  type ActiveView,
  type CloseReason,
  type CoreLimits,
  type CoreLogEntry,
  type CoreSnapshot,
  type GenerationToken,
  type Key,
  type ServerRow,
  type Mutation,
  type ObjectName,
  type PerformPayload,
  type PerformTarget,
  type RegisterWriteOperation,
  type RightsState,
  type Values,
  type ViewHandle,
  type PreloadedView,
  type ViewSnapshot,
  type ViewSpec,
  type WritableAnswer,
  type Writer,
} from "./types"

/*
 * Ядро даних T4 (`docs/architecture/client-data.md`): сесія, сховища об'єктів, реєстр виглядів,
 * хвостове перечитування й API приймача сигналів (`writer.ts`) над одним
 * `CoreSource`.
 */

/** The data core of one user session (`docs/architecture/client-data.md` «Сесія й рантайм»). */
export interface CoreSession {
  readonly subject: string
  /**
   * The seam of the freshness scheduler for the signal receiver (`docs/architecture/client-data.md` «Кеш прав клієнта», «Службові частини звірки»): reads
   * and early due times in the one scheduler of the core.
   */
  readonly freshness: {
    /**
     * The `now` of the start of the last tick that read something; a tick
     * without targets leaves it. `undefined` before the first one.
     */
    lastTickAt(): number | undefined
  }
  /**
   * Aborted when the session closes; internal, for the liveness of the core
   * the hooks read. A write in flight does not take it: closing never aborts
   * its request.
   */
  readonly signal: AbortSignal
  /** A memoized handle; throws synchronously on a refused form (`DataError`, `command.invalid`). */
  view(spec: ViewSpec): ViewHandle
  /** A result view of a register: `view` for an answer that is replaced whole. */
  result(spec: ResultSpec): ResultHandle
  /** The losses of the right to a register, for a reader of its own. */
  readonly rightsLosses: Pick<RightsLosses, "lost" | "subscribe">
  /**
   * `refresh()` of the views of one card with one outcome: whether, at one
   * moment when none of them reads, each has applied an answer to a read
   * started after this call and needs no confirmation. Never rejects;
   * `false` too when nobody holds one of the views or the core closes. While
   * the server does not answer, it settles only when `readTimeoutMs` is below
   * `revalidateIntervalMs` (#1501).
   */
  reread(specs: readonly ViewSpec[]): Promise<boolean>
  /**
   * Holds the form until the first subscription or `ttlMs` (default
   * `preloadTtlMs`); resolves after its first load. Throws `data.views-limit`
   * synchronously, before the promise.
   */
  preload(spec: ViewSpec, options?: { ttlMs?: number }): Promise<PreloadedView>
  preload(
    spec: ResultSpec,
    options?: { ttlMs?: number }
  ): Promise<PreloadedResult>
  /**
   * The list strategy of an object (`docs/architecture/data-read.md`
   * «Адаптер джерела»): what the runtime settings say, `window` by
   * default. A host picks `full` or `window` forms by it. With `orderBy` — the
   * strategy of a list in that order: `window` when it names a field through
   * references, whatever the settings say.
   */
  residencyOf(object: ObjectName, orderBy?: OrderBy): "full" | "window"
  /**
   * Whether the store learned after `start` that the row of `key` — or, without
   * a key, the scope — may not be shown any more: it was removed, hidden or
   * purged. For an answer the store does not keep (`fill`); a denied right alone
   * is not a change since `start`, see {@link rightsLosses}.
   */
  movedSince(
    object: ObjectName,
    at: { readonly key: Key } | { readonly scope: Key | null },
    start: number
  ): boolean
  /** The session token: invalid after `close`. */
  token(): GenerationToken
  /** The current session epoch: a read started now carries it. */
  readEpoch(): number
  /**
   * Runs `fn` with a {@link Writer} when `token` is valid (one notification
   * batch) and returns `true`; otherwise returns `false` without calling it.
   * A throw of `fn` is passed on; rows it wrote stay only with an owner.
   */
  commit(fn: (writer: Writer) => void, token: GenerationToken): boolean
  /**
   * Starts an `update` with the `await` policy (`docs/architecture/client-write.md`): mutations
   * of one key go one `run` at a time through the key queue. Throws
   * synchronously, before the journal and the transport, only for a caller
   * error, as a `DataError`: `data.unknown-object` for a name outside the
   * catalog, `data.version-required`. `data.journal-full` settles the mutation
   * failed with that `DataError`. After `close` it settles with the close
   * reason.
   */
  update(
    object: ObjectName,
    key: Key,
    values: Values,
    options: UpdateOptions
  ): Mutation
  /**
   * Starts a `create` with the `await` policy (`docs/architecture/client-write.md`): the client
   * id, or none for a scope kind root (T3 generates it). Throws
   * synchronously only for a caller error, as a `DataError`: `data.unknown-object` for a
   * name outside the catalog, `data.creator-member-not-taken` for
   * `creatorMember` on an entry without `creatorMembership`.
   * After `close` it settles with the close reason.
   */
  create(object: ObjectName, values: Values, options?: CreateOptions): Mutation
  /**
   * Starts a `markDeletion` with the `await` policy (`docs/architecture/client-write.md`): by id
   * and version, through the key queue like `update`. Throws synchronously
   * only for a caller error, as a `DataError`: `data.unknown-object` for a
   * name outside the catalog, `data.version-required`. After `close` it settles with the
   * close reason.
   */
  markDeletion(
    object: ObjectName,
    key: Key,
    mark: boolean,
    options: MarkDeletionOptions
  ): Mutation
  /**
   * Performs a standard action by name (`docs/architecture/client-write.md` «Пакет команди»): the
   * contract is the one of `DataWriter.perform` (`data/data-writer.ts`).
   */
  perform(
    object: ObjectName,
    action: string,
    target: Exclude<PerformTarget, readonly unknown[]>,
    payload?: PerformPayload
  ): Mutation
  perform(
    object: ObjectName,
    action: string,
    target: Extract<PerformTarget, readonly unknown[]>,
    payload?: PerformPayload
  ): readonly Mutation[]
  /**
   * Writes records of an independent information register: the contract is the
   * one of `DataWriter.writeRecords` (`data/data-writer.ts`).
   */
  writeRecords(
    register: ObjectName,
    operations: readonly RegisterWriteOperation[]
  ): Mutation
  /**
   * The initial values of a new row (`docs/architecture/client-write.md`, `create`): the
   * literals and `empty` of the attributes' `defaultValue`, and the
   * attributes whose owner carrier is the user, filled with the `userId` of
   * the rights snapshot (not without a snapshot); only the fields a `create`
   * writes. `fill` stays the
   * database's. `DataError` `data.unknown-object` for a name outside the catalog.
   */
  defaults(object: ObjectName): Values
  /** Held views of the object, visible first. */
  activeViews(object: ObjectName): readonly ActiveView[]
  /**
   * Sets the visibility of a held view (unset — visible while subscribed).
   * Call it after `subscribe` / `preload`: a form without a held subset is
   * ignored.
   */
  setVisible(spec: ViewSpec, visible: boolean): void
  /**
   * Re-reads the object's views by the stability rule (`docs/architecture/client-data.md` «Стани рядка й правило стабільності»): all
   * reads first, then one `commit`; `visibleOnly` skips invisible views.
   * Views that never loaded are skipped (their first read is a load); a
   * purge after the start drops the results and re-reads those views again
   * by the same rule (composition kept). `minAgeMs` skips a view whose
   * freshness mark — the start of its last settled read — is younger.
   */
  revalidate(
    object: ObjectName,
    options: { visibleOnly: boolean; minAgeMs?: number }
  ): Promise<void>
  /**
   * Purges every key in one notification batch, after which every handle —
   * new ones included — returns one stable `purged` snapshot with `reason`;
   * no request goes out and no response is written afterwards. Every
   * mutation not yet settled settles with the close.
   */
  close(reason: CloseReason): void
  /**
   * Asks the server for the catalog version (`docs/architecture/client-data.md`
   * «Звірка сумісності й контракт сесії») and re-marks the stale objects by the
   * answer. Single-flight with one tail: calls before the request goes out (one
   * microtask) make one request, calls while it flies make exactly one more
   * after it.
   */
  requestVersion(): void
  /**
   * Asks the server for the rights snapshot (`docs/architecture/client-data.md`
   * «Кеш прав клієнта» «Свіжість») with the `rightsVersion` the core holds.
   * Single-flight with one tail, as {@link CoreSession.requestVersion}. Does
   * nothing when the client catalog has no `rightsSnapshot`.
   */
  requestRights(): void
  /**
   * Waits for the first outcome of a `rights` read — the snapshot, a failure
   * or the close — and never rejects. Joins the read in flight, otherwise
   * starts one synchronously; resolves at once, sending nothing, with a held
   * snapshot, without `rightsSnapshot` in the catalog and once closed.
   */
  preloadRights(): Promise<void>
  /**
   * Internal: the rights snapshot of the session with its epochs, `undefined`
   * until the first one arrives (or without `rightsSnapshot` in the catalog).
   */
  rights(): RightsState | undefined
  /**
   * Internal: the coarse rights answer for `action` on `object`
   * (`docs/architecture/client-data.md` «Кеш прав клієнта» «Обчислювач»)
   * from the held snapshot, with the class of an `unknown`: `snapshot` without one and for a scope whose root create is still
   * waiting for its snapshot — then with the facts the answer layer
   * (`answerOf`) needs: the catalog has `rightsSnapshot`, a `rights` read is
   * in flight or planned (a flight, a snapshot requirement whose retry
   * budget is not spent, the core hydrated and not yet `endHydration`,
   * `planned` `"hydration"` — the server snapshot of `useCan`: the client
   * reads the rights after `endHydration` — or `planned` `"subscription"` —
   * the client snapshot of a mounted `useCan` while no snapshot requirement
   * stands yet: its subscription sets one). A closed core is judged
   * by the runtime. A report answers for any scope: `false` only without a
   * single row of the action. Throws `DataError` `data.unknown-object` on an
   * object outside the catalog.
   */
  can(
    action: string,
    object: ObjectName,
    options?: CanOptions,
    planned?: PlannedRead
  ): CoreCanAnswer
  /**
   * Whether the row `key` of `object` may be edited now (`docs/architecture/client-data.md` «Публічний API читання»):
   * `"ok"` or the first reason in this order — `stale-client`
   * (the object is marked stale-client); `stale-row` (no row in the store);
   * `removed`; `stale-row` (the row is known to be outdated: a version below
   * the known one or a version epoch switch); `hidden`;
   * `stale-field` (`field` given: it is in the row's `staleFields`, or it is a
   * lazy field the row does not hold yet — a read `null` is held; without it:
   * any field is stale, an unread one does not count: a list never reads
   * lazy fields); `stale-client` again (`field` given: the server sent a
   * value of it the client catalog does not know — an own key with
   * `undefined`; this field only, the answer for the row stays). The lines of
   * a section are not a reason: the header stands on its confirmed version, and
   * whether a full array of lines may be built says `complete` of the section.
   * Neither is `needsRefresh` of a view: the answer reads the facts of the row
   * and of the object, never the state of a view, so every view of the key
   * hears it change. An own `pending` mutation does not forbid (the next one
   * queues), and the right of the action is {@link CoreSession.can}.
   */
  writable(object: ObjectName, key: Key, field?: string): WritableAnswer
  /**
   * Calls `listener`, outside any `commit`, whenever an answer of
   * {@link CoreSession.can} may have changed: a snapshot replacement, a root
   * exception set or lifted, a `rights` flight started or its slot freed, a
   * snapshot requirement set, the close.
   * Returns the unsubscribe.
   */
  onRightsChange(listener: () => void): () => void
  /** See `DataRuntime.liveUpdatesLost`; `false` without a receiver. */
  readonly liveUpdatesLost: boolean
  /**
   * Calls `listener`, outside any `commit`, whenever
   * {@link CoreSession.liveUpdatesLost} changes. Returns the unsubscribe.
   */
  onLiveUpdatesChange(listener: () => void): () => void
  /**
   * Internal, for the runtime: the `serverHash` of a response that passed the
   * closed check. A change against the last seen hash asks for the version —
   * unless the response carried the `version` part itself, which only updates
   * the hash (no ping-pong between instances of two catalogs). A response
   * that carried the `rights` part asks only for the version: its snapshot
   * already comes from the server with the new hash.
   */
  serverHash(
    hash: string,
    parts: { readonly version: boolean; readonly rights: boolean }
  ): void
  /**
   * Internal, for the runtime and the write journal: the one entry of the
   * sticky `stale-client` mark (`docs/architecture/client-data.md` «Звірка
   * сумісності й контракт сесії»), whatever the cause of the refusal. On the
   * transition only: hides every row of the object and of its owners' sections
   * (`Writer.hide`), makes its views `isStale`, stops its reads, calls
   * `onStaleClient(object)` once and asks for the version. A register is marked
   * by its name in the same way; the store holds no rows of it to hide. A mark
   * already set, a name outside the catalog or a closed core does nothing.
   */
  staleClient(object: ObjectName): void
  /**
   * The snapshot of the ready held views (`docs/architecture/client-data.md` «SSR-гідратація»): their rows,
   * compositions and tabular section lines, and no value of a row the views
   * do not show (`hidden`, `removed`). Throws `DataError` `data.dehydrate-closed`
   * once the core is closed, and `data.dehydrate-after-write` while the
   * journal of mutations is not empty (an SSR runtime writes nothing).
   */
  dehydrate(): CoreSnapshot
  /**
   * Takes a snapshot into an empty core before its first render (`client-data.md` «SSR-гідратація»): every
   * view of it is held, loaded and ready, and a subscription to one starts no
   * read. Throws a `DataError`, writing nothing: `data.snapshot-invalid` for a
   * snapshot of another `format` or catalog, `data.hydrate-not-fresh` when the
   * core was hydrated or already holds a view. Does nothing after `close`.
   */
  hydrate(snapshot: CoreSnapshot): void
  /**
   * Ends the hydration, once (a repeat does nothing): releases the views no
   * subscription took after `releaseDelayMs`, asks for the catalog version
   * and re-reads the visible views of every object — synchronously, so the
   * requests leave in one microtask.
   */
  endHydration(): void
  /**
   * Internal, for the runtime: stops the signal receiver at once, even
   * inside a `commit` (where `close` is deferred), so it never subscribes
   * on a transport the runtime has closed. Does nothing without a receiver.
   */
  stopSignals(): void
  /** Whether the host shows the application (`resume` sets, `suspend` clears). */
  readonly visible: boolean
  /** Marks the application hidden; idempotent, sends nothing. */
  suspend(): void
  /**
   * Marks the application visible. A call less than `RESUME_COALESCE_MS`
   * after the last accepted one does nothing more. An accepted call asks for
   * the catalog version and re-reads the visible views whose freshness mark is
   * older than `limits.resumeMinIntervalMs` or missing, synchronously.
   */
  resume(): void
}

export type { DefectFlag } from "./defects"

/*
 * Проєкція стану свіжості `main` для діагностики (ядро даних «Діагностика й
 * оракули»). Поле, якого `main` не має,
 * відсутнє в типі, а не вигадане: зокрема причину польоту проєкція показує лише
 * для завантаження вигляду (`SyncFlight.cause`).
 */

/** A target `main` keeps freshness state for. */
export type SyncTarget =
  | {
      readonly kind: "view"
      readonly object: ObjectName
      readonly spec: ViewSpec
      /** Opaque id of the target, the same as in the `watchReads` events of its reads. */
      readonly id: number
    }
  | {
      readonly kind: "result"
      /** The register. */
      readonly object: ObjectName
      readonly spec: ResultSpec
      readonly id: number
    }
  | { readonly kind: "row"; readonly object: ObjectName; readonly key: Key }
  | { readonly kind: "service"; readonly service: ServicePart }

/** A freshness requirement as `main` holds it. */
export interface SyncRequirement {
  readonly kind: RequirementKind
  /** The epoch of the requirement, where `main` holds one. */
  readonly epoch?: number
  /** `min-version`: the expected version `v`. */
  readonly version?: number
  /**
   * `min-version`: the attempt of the re-read waiting for its pause (budget);
   * `rights-unconfirmed` after a root create: the attempt number of its read
   * (0 — the first, then the retries of the budget).
   */
  readonly attempt?: number
}

/**
 * The kind of a read (`docs/architecture/client-data.md` «Осідання»): load,
 * page, system re-read, keys, service. */
export type SyncFlightKind = "load" | "page" | "reread" | "keys" | "service"

/** A read of the target in flight. */
export interface SyncFlight {
  readonly kind: SyncFlightKind
  /** The session epoch of its start, where `main` holds it. */
  readonly epoch?: number
  /**
   * The cause of the call that started the flight (its origin);
   * kept for the load of a view. A system re-read does not keep one on `main`.
   */
  readonly cause?: ReadCause
}

/** A read queued after the one in flight. */
export interface SyncQueued {
  readonly kind: SyncFlightKind
  /** The cause of the call that queued it (the first one of a merged queue). */
  readonly cause?: ReadCause
}

/** A condition that defers the reads of the target's requirements. */
export type SyncDeferral =
  | Extract<
      AdmissionCondition,
      "tab-hidden" | "target-invisible" | "promised" | "paused" | "hydrating"
    >
  /** A page of the view is in flight: it lifts no requirement, so it is not `promised`. */
  | "page-in-flight"
  /** The rejoin wave waits for the `version` or `rights` part in flight. */
  | "service-in-flight"
/** A condition under which `main` reads nothing of the target. */
export type SyncRefusal = Extract<
  AdmissionCondition,
  "closed" | "stale-object" | "discard-bound"
>

/** The freshness state of one target (`CoreInspection.sync`). */
export type SyncState = {
  readonly target: SyncTarget
  readonly requirements: readonly SyncRequirement[]
  readonly flights: readonly SyncFlight[]
  readonly queued: readonly SyncQueued[]
  /**
   * A view: the start epoch of its last applied read that confirms it
   * (`okReadEpoch`, shown as is — `main` may move it back). The rights
   * snapshot: the send epoch of the last accepted replacement.
   */
  readonly proof?: number
  /** The earliest wake-up of a timer of `main` that reads the target. */
  readonly due?: number
  /**
   * Why `due` is not an ordinary deadline: `retry` — `due` IS the end of the
   * pause before the retry of a discarded load (the flight stays set
   * meanwhile), `retryAt` of the view, the one place of `main` that knows it.
   * Timers of the object read a view in flight only as a tail after the
   * flight, so they never stand in this `due`. Absent for an interval or a
   * failure pause.
   */
  readonly dueCause?: DueCause
} & (
  | { readonly deferral?: SyncDeferral; readonly refusal?: never }
  | { readonly refusal: SyncRefusal; readonly deferral?: never }
)

/** An object the narrowing pass hides (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Втрата доступу»): the pair scopes its tombstone takes; `only` — the lifted root scopes alone. */
interface Narrowed {
  readonly o: ObjectState
  readonly only?: ReadonlySet<string>
  readonly scopes: readonly (string | null)[]
}

/** Test-only inspection of a core. */
export interface CoreInspection {
  /** Broken invariants of ownership and service maps; empty when sound. */
  violations(): string[]
  owners(object: ObjectName, key: Key): number
  rowCount(): number
  /** Sizes of the service maps that must not outlive their rows or the session. */
  serviceSizes(): {
    seen: number
    tombstones: number
    hidden: number
    horizon: number
    pairBurials: number
    revisions: number
    rowViews: number
    /** Keys waiting for or in flight in the tail re-reads. */
    tails: number
    purges: number
    /** Release timers and preload timers of the held view forms. */
    releaseTimers: number
    preloadTimers: number
    /** Objects with a due time of their own (R1); the pause of a view is in `sync()`. */
    scheduledObjects: number
    /** 1 while the scheduler holds its single timer, else 0. */
    schedulerTimers: number
    /** Mutations in the journal plus attempts not yet settled. */
    journal: number
    /** Key queues of the journal index, with or without a mutation. */
    journalQueues: number
    /** Section store maps, summed over objects. */
    sectionOwners: number
    sectionOwnerVersions: number
  }
  /** Deliberate defects of the model test's self-check; empty by default. */
  readonly defects: Set<DefectFlag>
  /** The version epoch state of the session (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Епоха версій»). */
  versionEpochs(): {
    current: string | null
    previous: string | null
    discards: number
    unavailable: boolean
  }
  /**
   * Subscribes to the moments a fresh "row absent" answer re-marks a slot that
   * is already `removed`; the model then expects no older read to lift it.
   */
  watchRemarks(listener: (object: ObjectName, key: Key) => void): void
  /**
   * Subscribes to the moment right before the pass of a rights snapshot
   * replacement: the model reads the store the pass is about to judge.
   */
  watchRightsPass(listener: () => void): void
  /**
   * Subscribes to the batches that act on an object and the rejoin waves over
   * it. Both raise the requirement of the views, whose due time reads them; a
   * batch itself reads keys and sections. The model judges each by the signals
   * and joins it sent (no request of a purged pair's signal).
   */
  watchSignalReads(
    listener: (object: ObjectName, read: SignalRead) => void
  ): void
  /**
   * Subscribes to the reads the core sends: one event per live part of each
   * server request, with the origin of the read and the request number
   * (`requestOf` of its answer). Any number of listeners; the result
   * unsubscribes. Keys appear only here, never in `log`.
   */
  watchReads(listener: (event: ReadEvent) => void): () => void
  /**
   * Subscribes to the attempts to read a view: "started" (with the origin) and
   * "settled" with one outcome of the closed list of
   * `docs/architecture/client-data.md` «Осідання», both with the opaque target
   * id of `sync()`. Any number of listeners; the result unsubscribes.
   */
  watchAttempts(listener: (event: AttemptEvent) => void): () => void
  /**
   * The freshness state of every target `main` keeps it for: the held views,
   * the rows with a freshness mark or in a tail re-read, and the service
   * targets (the catalog version; the rights snapshot with `rightsSnapshot`).
   */
  sync(): readonly SyncState[]
  /** The mutations in the journal of own mutations, each key queue in order. */
  mutations(): JournalInspection[]
  /** Readers of the content of each mutation in the journal now (`Overlay.contents`). */
  mutationContents(): (() => MutationContent | undefined)[]
  /** Whether an attempt holds the key: a new mutation of it waits in its queue. */
  keyBusy(object: ObjectName, key: Key): boolean
  /** Whether the key holds an own mutation or an own write awaiting its judge. */
  ownPending(object: ObjectName, key: Key): boolean
  /** The plans the scheduler made (calls of one turn merge into one). */
  schedulerPlans(): number
  /** The earliest due time the scheduler would plan; `undefined` — no target. */
  schedulerDueAt(): number | undefined
  /** The due time of the objects with a deferred re-read (R1); the pause of a view is in `sync()`. */
  scheduledDue(): ReadonlyMap<ObjectName, number>
}

const inspections = new WeakMap<CoreSession, CoreInspection>()
const internals = new WeakMap<CoreSession, CoreInternals>()

/** The inspection of a core created by {@link createCore} (tests only). */
export function inspectCore(session: CoreSession): CoreInspection {
  const found = inspections.get(session)
  if (found === undefined) throw new Error("not a core session")
  return found
}

/** `resume()` closer than this to the last accepted one does nothing. */
const RESUME_COALESCE_MS = 1_000

// Причини службових читань і рядків, які створює саме ядро (Додаток Б).
const RIGHTS_UNCONFIRMED: ReadCause = {
  reason: "requirement",
  requirement: "rights-unconfirmed",
}
const VERSION_UNCONFIRMED: ReadCause = {
  reason: "requirement",
  requirement: "version-unconfirmed",
}
/**
 * Причина читання з даних польоту: політ — це причина плюс запис шлюзу, тож
 * копії причини службова ціль не тримає.
 */
function causeOfFlight(flight: Flight): ReadCause {
  return flight.reason === "requirement"
    ? { reason: "requirement", requirement: flight.requirement }
    : { reason: flight.reason }
}
const HYDRATION_TRUST: ReadWhy = {
  reason: "requirement",
  requirement: "hydration-trust",
  site: "R5",
}

const KEYS_PER_REQUEST_MAX = Math.min(READ_LIMIT_MAX, FILTER_IN_MAX)

// Найбільша затримка `setTimeout` (32 біти зі знаком): більша переповнюється, і
// таймер спрацьовує одразу, тож «вимкнена» великим числом межа діяла б завжди.
const TIMER_MAX_MS = 2_147_483_647

// Нуль чи дріб у межі тихо вимикає її (горизонт без кошиків пропускає все):
// межі перевіряються до створення сесії. Явне `undefined` — типове значення,
// як і відсутнє поле.
/**
 * Merges `overrides` with {@link DEFAULT_CORE_LIMITS} (an `undefined` field
 * takes the default) and checks them; a limit that is not a positive
 * integer, or a `…Ms` limit longer than a timer can wait (2 147 483 647 ms),
 * is `DataError` `data.limit-invalid`.
 */
export function limitsOf(
  overrides: Partial<CoreLimits> | undefined
): CoreLimits {
  const set = Object.entries(overrides ?? {}).filter(
    ([, value]) => value !== undefined
  )
  const explicit = Object.fromEntries(set) as Partial<CoreLimits>
  const limits: CoreLimits = {
    ...DEFAULT_CORE_LIMITS,
    // Типова межа `resume()` не перевищує інтервал звірки: host з коротким
    // `revalidateIntervalMs` не мусить знати про нову межу.
    resumeMinIntervalMs: Math.min(
      DEFAULT_CORE_LIMITS.resumeMinIntervalMs,
      explicit.revalidateIntervalMs ?? DEFAULT_CORE_LIMITS.revalidateIntervalMs
    ),
    ...explicit,
  }
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      // Ім'я межі — ключ викликача: повторюємо лише ім'я з типових меж,
      // невідоме ім'я не йде в `what` (`docs/architecture/client-data.md` «Помилки T4»).
      throw new DataError(
        "data.limit-invalid",
        Object.hasOwn(DEFAULT_CORE_LIMITS, name)
          ? what`limits.${ident(name)} is not a positive integer`
          : what`limits names a limit that does not exist; limits: ${namesOf(Object.keys(DEFAULT_CORE_LIMITS).map((n) => ({ name: n })))}`
      )
    }
    if (name.endsWith("Ms") && value > TIMER_MAX_MS)
      throw new DataError(
        "data.limit-invalid",
        what`limits.${ident(name)} exceeds the maximum ${count(TIMER_MAX_MS)}`
      )
  }
  if (limits.fullPageSize > READ_LIMIT_MAX)
    throw new DataError(
      "data.limit-invalid",
      what`limits.fullPageSize exceeds the maximum ${count(READ_LIMIT_MAX)}`
    )
  if (limits.windowPage > READ_LIMIT_MAX)
    throw new DataError(
      "data.limit-invalid",
      what`limits.windowPage exceeds the maximum ${count(READ_LIMIT_MAX)}`
    )
  if (limits.keysPerRequest > KEYS_PER_REQUEST_MAX)
    throw new DataError(
      "data.limit-invalid",
      what`limits.keysPerRequest exceeds the maximum ${count(KEYS_PER_REQUEST_MAX)}`
    )
  // Лише для явної межі: типова вже не більша за інтервал.
  if (limits.resumeMinIntervalMs > limits.revalidateIntervalMs)
    throw new DataError(
      "data.limit-order",
      what`limits.resumeMinIntervalMs (${count(limits.resumeMinIntervalMs)}) exceeds limits.revalidateIntervalMs (${count(limits.revalidateIntervalMs)})`
    )
  return limits
}

/**
 * Internals of a core for tests: the stores, the store operations that keep
 * views in step and the registry.
 */
export interface CoreInternals {
  readonly objects: ReadonlyMap<ObjectName, ObjectState>
  /** The epochs of the session. */
  readonly epochs: Epochs
  readonly ops: StoreOps
  readonly registry: SubsetRegistry
  /** The source of the core with its gate: tests call `read` with a flight of their own. */
  readonly source: StoreSource
}

export function createCore(options: {
  subject: string
  source: CoreSource
  index: CatalogIndex
  limits?: Partial<CoreLimits>
  strict?: boolean
  /** The list strategy by object id; an object not named is `window`. */
  residency?: ReadonlyMap<string, "full" | "window">
  log?: (e: CoreLogEntry) => void
  /** The `sortLanguage` of the client catalog: the order of the database. */
  sortLanguage: string
  /** The `timezone` of the client catalog: the days of the project. */
  timezone: string
  /** The `snapshotHash` of the client catalog: the first hash to compare with. */
  snapshotHash?: string
  /** Host callback: once per object or register, on its transition to stale-client. */
  onStaleClient?: (object: ObjectName) => void
  /** Initial `visible` (default `true`). */
  visible?: boolean
  /**
   * The client catalog has `rightsSnapshot`: only then the core sends
   * the `rights` part; without it nothing about rights is read or applied.
   */
  rightsSnapshot?: boolean
  /**
   * The kind labels of the reports by their logical names: a report is not an
   * object of the store, and only {@link CoreSession.can} knows it.
   */
  reportLabels?: ReadonlyMap<ObjectName, string>
  /**
   * The signal transport of the runtime's subject
   * (`docs/architecture/realtime.md` «Порт каналу (T0)»); with `rightsSnapshot`
   * the core creates the signal receiver over it. The runtime owns the
   * transport and closes it; the core only unsubscribes.
   */
  signals?: SignalTransport
  /** Called, outside any `commit`, when a snapshot replaces the current one. */
  onRightsReplaced?: (prev: RightsState | undefined, next: RightsState) => void
  /**
   * Called, outside any `commit` and before any part of the answer is
   * written, when a `rights` answer names another user than the snapshot
   * held (both not `null`): the session changed (sync kernel spec §6). The runtime
   * closes itself here; a core left open closes with `session-changed`.
   */
  onSessionChanged?: () => void
  /**
   * Called, outside any `commit`, when the signal transport refused the
   * connection for good (`SignalError.final`). The runtime closes itself
   * here; a core left open closes with `connection-refused`.
   */
  onConnectionRefused?: () => void
  /** The monotonic clock in ms; tests substitute it, hosts never do. */
  now?: () => number
}): CoreSession {
  const limits = limitsOf(options.limits)
  const { index } = options
  const now = options.now ?? (() => performance.now())
  // Збій журналу не змінює результату.
  const log = (entry: CoreLogEntry) => {
    try {
      options.log?.(entry)
    } catch {
      // Журнал недоступний.
    }
  }
  // Прапорці самотесту: модулі тримають той самий набір, тож прапорець,
  // доданий через `inspectCore` після створення, діє одразу.
  const defects = new Set<DefectFlag>()
  let remarkListener: ((object: ObjectName, key: Key) => void) | undefined
  let rightsPassListener: (() => void) | undefined
  const readListeners = new Set<(event: ReadEvent) => void>()
  const attemptLog = createAttempts()
  let signalReadListener:
    ((object: ObjectName, read: SignalRead) => void) | undefined
  // Приймач сигналів: створюється після `writerContext`, а реєстр і потік
  // `commit` кличуть його вже з його допомогою.
  let receiver: Receiver | undefined
  const session = createSession({
    subject: options.subject,
    limits,
    log,
    defects,
  })
  // Журнал створюється після ядра (йому потрібен `commit`); вигляд рядка
  // бере з нього мутацію лише після створення.
  const rowViews = createRowViews((object, key, e) =>
    overlay.mutationOf(object, key, e)
  )
  const dirtySections = new Map<ObjectName, Set<Key>>()
  // Липка позначка «застарілий» об'єкта чи регістра (ядро даних «Звірка сумісності й
  // контракт сесії»): її ставить кожна відмова `stale-client` і відповідь
  // `version`, знімає лише перезавантаження; `dirtyObjects` — об'єкти, чия
  // позначка змінилась у цьому commit.
  const staleObjects = new Set<ObjectName>()
  const dirtyObjects = new Set<ObjectName>()
  // Читання несумісного об'єкта (ядро даних «Звірка сумісності й контракт
  // сесії») ядро не шле й не приймає: клієнт не може перевірити його права, тож
  // і відповідь, що вже летить, нічого не пише. Відмова — той самий
  // `stale-client`, що дав би сервер. Збирач (`client-data.md` «Швидкодія», «Пакет читань») стоїть під цим фільтром:
  // через нього йдуть усі читання, а значення `version` відповіді
  // застосовується до видачі її частин даних. Умову `closed` шлюз судить за
  // токеном сесії: він недійсний уже з `closing`, а `closedSnapshot` — лише
  // публічний знімок. `stale-object` — липка позначка `staleObjects`: той самий
  // предикат судить `admit` і пізню відмову `dispatch`, збирача й джерела.
  // `discard-bound` — межа відкинутих сесії; позначка вигляду
  // `EPOCH_UNAVAILABLE` — стан відмови цілі, не умова.
  const gate = createGate({
    token: () => session.token(),
    staleObject: (object) => staleObjects.has(object),
    discardBound: () => session.versions.unavailable(),
    // `tab-hidden` — стан `visible` ядра (`suspend` / `resume`), один для ядра,
    // приймача й вимоги складу.
    tabHidden: () => !visible,
    epoch: () => session.epochs.now(),
    now,
    defects,
  })
  // Службові цілі частин: той самий запис, що й у вигляду, без
  // видимості. Політ, черга, епоха відправки й строк — у записі; замикань
  // свіжості служб у ядра немає.
  const services: Record<ServicePart, ServiceTarget> = {
    rights: { part: "rights", targetState: createTargetState() },
    version: { part: "version", targetState: createTargetState() },
  }
  const batcher = createBatcher(options.source, {
    ownFlight: gate.issued,
    staleObject: gate.staleObject,
    // Сон сесії йде в кожне читання джерела: власного таймера джерело не має.
    sleep: session.sleep,
    readTimeoutMs: limits.readTimeoutMs,
    runTimeoutMs: limits.runTimeoutMs,
    // Строк знімка (`docs/architecture/client-data.md` «Кеш прав клієнта»,
    // «Службові частини звірки») — від справжньої відправки частини: пакет може
    // чекати вільного слота читань довше за інтервал. Відправка — спроба
    // польоту, що вже стоїть: епоха відправки й причина лишаються.
    onRightsSent: () => {
      const state = services.rights.targetState
      services.rights.targetState = startFlight(state, {
        kind: "service",
        cause: state.flightCause ?? RIGHTS_UNCONFIRMED,
        retry: true,
        epoch: state.flightEpoch,
        sentAt: now(),
      })
    },
    // Слухач — діагностика: його виняток не може зірвати читання (задача
    // обмежувача), тож тут ковтається.
    onRead: (event) => {
      for (const listener of [...readListeners]) {
        try {
          listener(event)
        } catch {
          // Діагностика не змінює поведінки.
        }
      }
    },
    onVersion(version) {
      if (session.token().valid) applyVersion(version)
    },
    onRights: (item) => {
      const outcome = acceptRights(item)
      if (rightsFlight !== undefined)
        settleService("rights", rightsFlight, outcome)
    },
  })
  const source: StoreSource = {
    close: () => batcher.close(),
    run: (part) => batcher.run(part),
    admit: gate.admit,
    settledPastBound: gate.settledPastBound,
    read: (parts, flight) => {
      // Політ, якого не видав шлюз цієї сесії, на дріт не йде;
      // мутація самотесту вимикає перевірку.
      if (
        !gate.issued(flight) &&
        !defects.has("read-bypasses-gate") &&
        !defects.has("read-bypasses-gate-testing")
      )
        return Promise.reject(new Error("a read without a flight of the gate"))
      return dispatch(parts, flight)
    },
  }
  // Об'єкти, значення яких несуть частини читання: об'єкт частини, цілі її
  // `include` і об'єкти на шляхах порядку — їх рядків відповідь не має, але
  // клітинки прочитано за правом на них.
  const writesOf = (parts: readonly CorePart[]): Set<ObjectName> => {
    const objects = new Set<ObjectName>()
    for (const part of parts) {
      if (part.type !== "query") continue
      const { kind, name } = part.query.object
      const object = `${kind}.${name}` as ObjectName
      objects.add(object)
      const entry = index.byRef.get(object)
      const orderBy = "orderBy" in part.query ? part.query.orderBy : undefined
      if (entry !== undefined && orderBy !== undefined)
        for (const name of orderPathObjects(index, entry, orderBy))
          objects.add(name)
      const include = "include" in part.query ? part.query.include : undefined
      for (const attribute of include ?? []) {
        const ref = entry?.attributes.find((a) => a.name === attribute)?.ref
        const target =
          ref === undefined ? undefined : index.byId.get(ref.object)
        if (target !== undefined)
          objects.add(`${target.kind}.${target.name}` as ObjectName)
      }
    }
    return objects
  }
  async function dispatch(
    parts: readonly CorePart[],
    flight: Flight
  ): Promise<CoreReadResult> {
    // Читання через посилання йде окремо від частини прав, а рядки з чужого
    // запиту, старші за перший знімок, той знімок ховає: список прочитали б
    // двічі, повним сортуванням бази щоразу. Тож воно йде слідом за знімком;
    // збій знімка списку не тримає.
    if (services.rights.targetState.failures === 0 && parts.some(isForeignRead))
      await firstSnapshot()
    // Старт читання частин виклику: правило першого знімка («Втрата доступу» в
    // `docs/architecture/client-data.md`) порівнює
    // його з епохою застосування знімка.
    const startEpoch = session.epochs.now()
    // Пізня відмова — запит шлюзу, до збирача: частина без запиту
    // не займає місця в групі. Службова частина несумісності не має.
    const isLive = (part: (typeof parts)[number]) => {
      const target = partTarget(part)
      return (
        target === undefined ||
        !gate.staleObject(`${target.kind}.${target.name}`)
      )
    }
    const refused = (part: (typeof parts)[number]): CoreReadItem => {
      return {
        ok: false,
        error: { code: "command.stale-client", object: partTarget(part)! },
      }
    }
    // Несумісна ціль `include` (ядро даних «Звірка сумісності й контракт
    // сесії») не просить `include`: ціль — не об'єкт частини, її мітку звіряємо
    // окремо; рядки, що вже прийшли, відкидає `applyIncluded` на мить
    // застосування.
    const targetOf = (part: (typeof parts)[number], attribute: string) => {
      if (part.type !== "query") return undefined
      const { kind, name } = part.query.object
      const ref = index.byRef
        .get(`${kind}.${name}`)
        ?.attributes.find((a) => a.name === attribute)?.ref
      const target = ref === undefined ? undefined : index.byId.get(ref.object)
      return target === undefined ? undefined : `${target.kind}.${target.name}`
    }
    const withLiveInclude = (part: (typeof parts)[number]) => {
      if (part.type !== "query" || !("include" in part.query)) return part
      const { include, ...rest } = part.query
      const live = (include ?? []).filter((attribute) => {
        const target = targetOf(part, attribute)
        return target === undefined || !gate.staleObject(target)
      })
      return {
        ...part,
        query: live.length === 0 ? rest : { ...rest, include: live },
      } as typeof part
    }
    const sent = parts.map(isLive)
    const forward = parts.filter((_, slot) => sent[slot]).map(withLiveInclude)
    // Перший пакет рантайму несе `rights` без `known` (спека ядра, Додаток Б S3); частину
    // додає ядро, тож її результат викликач не бачить.
    // Частина ядра — власний рядок інвентаря (S3): її теж допускає шлюз.
    const rightsFirst =
      rightsEnabled &&
      !rightsFirstSent &&
      !forward.some((part) => part.type === "rights")
        ? gate.admit(
            RIGHTS_UNCONFIRMED,
            { kind: "service", service: "rights" },
            "S3"
          )
        : undefined
    const injected = rightsFirst !== undefined && isPermit(rightsFirst)
    // Походження йде за слотом: частина, яку додало ядро, має свій рядок
    // інвентаря (S3), решта — походження виклику.
    const origins: Flight[] = forward.map(() => flight)
    if (injected) {
      forward.unshift({ type: "rights" })
      origins.unshift(rightsFirst.flight({ kind: "service" }))
    }
    const rightsAt = forward.findIndex((part) => part.type === "rights")
    let answered: { items: CoreReadItem[] } = { items: [] }
    if (rightsAt < 0) {
      if (forward.length > 0) answered = await batcher.read(forward, origins)
    } else {
      // Знімок один за раз: відправка бере `rightsEpoch` і `known`.
      // `rightsEpoch` лише впорядковує знімки між собою, а частина `rights`
      // летить одна й черга слотів — FIFO, тож епоха постановки дає той
      // самий порядок, що й епоха відправки. Строк — інша річ: його
      // рахує `onRightsSent` збирача від справжньої відправки.
      const sentEpoch = session.epochs.next()
      const flying = origins[rightsAt]!
      rightsFlight = flying
      rightsKnown = rights?.rightsVersion
      forward[rightsAt] =
        rightsKnown === undefined
          ? { type: "rights" }
          : { type: "rights", known: rightsKnown }
      rightsFirstSent = true
      // Повтор після збою йде без сусідів: читання, що висить щоразу, забирало б
      // знімок щоразу, і відкликане право лишалось би на екрані. Факт збою — у
      // стані цілі, тож шлях повтору (інтервал, вимога, `resume()`) не важить.
      const apart = services.rights.targetState.failures > 0
      services.rights.targetState = startFlight(services.rights.targetState, {
        kind: "service",
        epoch: sentEpoch,
        cause: causeOfFlight(flying),
      })
      // Політ `rights` став — відповідь класу «вирішить знімок» тепер чекає.
      // Область запису транспорту не кличе, тож
      // тут ми поза `commit`.
      notifyRights()
      try {
        answered = await batcher.read(forward, origins, apart)
      } catch (error) {
        if (session.token().valid) log({ kind: "rights-failed" })
        // Запит відмовлено цілком уже після відправки: відповіді частини не
        // буде, політ осідає збоєм.
        if (services.rights.targetState.answerPending)
          settleService("rights", flying, "failed")
        throw error
      } finally {
        rightsFlight = undefined
        // Хвіст читає з причиною першого виклику, що його поставив; кінець
        // ланцюга його забирає, тож його беремо до звільнення місця.
        const tail = services.rights.targetState.trailing
        services.rights.targetState = slotChanged(services.rights.targetState, {
          kind: "freed",
          alive: true,
        })
        // Успіх, збій і закриття сходяться тут; хвоста чи повтору `preloadRights` не чекає.
        for (const settled of rightsWaiters.splice(0)) settled()
        // Відповідь без заміни знімка нічого не комітить: строк, що повернувся
        // після польоту, планувальнику треба показати самому.
        if (!defects.has("scheduler-no-reschedule")) scheduler.request()
        if (tail !== undefined) requestRightsFor(tail)
        // Місце польоту звільнилось: вичерпаний бюджет тепер видно шару
        // відповіді права. Після хвоста — щоб змонтований хук не побачив
        // проміжного `server-decides` між польотом і його хвостом.
        notifyRights()
        // Останнім: повільний слухач з'їв би відлік строку, і хвиля пішла б
        // раніше, ніж осіли вигляди цієї відповіді.
        releaseWave()
      }
      if (injected) answered = { items: answered.items.slice(1) }
    }
    let next = 0
    const items = parts.map((part, slot): CoreReadItem => {
      if (!sent[slot]) return refused(part)
      const item = answered.items[next++]!
      // Об'єкт став несумісним, поки відповідь летіла: вона вже не діє.
      return isLive(part) ? item : refused(part)
    })
    if (rightsEnabled) noteAnswered(parts, items, startEpoch)
    return { items }
  }

  // Знімок прав сесії (`docs/architecture/client-data.md` «Сховища, власність
  // рядка й версія», «Втрата доступу», і «Кеш прав клієнта», «Свіжість»; спека
  // ядра §5.8): правило прав — стан і `known` частини в
  // польоті; її політ, хвіст, епоха й мить відправки — запис службової цілі.
  const rightsEnabled = options.rightsSnapshot === true
  let rights: RightsState | undefined
  let rightsFirstSent = false
  // `known` частини `rights` у польоті: його звіряє лише драбина
  // `acceptRights` (підтвердження без заміни), тож це правило прав, а не
  // свіжість цілі.
  let rightsKnown: string | undefined
  // Політ частини `rights`, що летить: осідання йде проходом над ним. Це
  // тотожність читання, а не стан свіжості (його несе запис).
  let rightsFlight: Flight | undefined
  // Хто чекає кінця цього польоту (`preloadRights`).
  const rightsWaiters: (() => void)[] = []
  // Перший знімок сесії: епоха застосування й запит, яким він прийшов.
  let firstRights:
    { appliedEpoch: number; request: number | undefined } | undefined
  // Об'єкти частин `query`, що осіли до першого знімка: їх уже не порівняти
  // з ним, тож перший знімок їх звужує.
  const beforeFirst = new Set<ObjectName>()

  // Виняток `create` кореня (`client-data.md` «Сховища, власність рядка й версія», «Виняток `create` кореня»): скоуп R → епоха реєстрації.
  // Один реєстр на прохід і бар'єр: `deniedBy` читає його в мить суду, тож
  // бар'єр, поставлений до реєстрації R, теж його бачить. Новий скоуп
  // творця з'являється в `scopeSets` лише зі знімка після осідання, тож до
  // нього пари R не судяться; ключ — лише R, не вид скоупу.
  const rootExceptions = new Map<string, number>()
  // Єдина перевірка винятку: її питають прохід, бар'єр, звуження й `can`.
  const inRootWindow = (scope: string | null) =>
    scope !== null && rootExceptions.has(scope)

  // Слухачі відповіді `can` (ядро даних «Кеш прав клієнта» «Обчислювач»):
  // сповіщення — поза `commit`, бо слухач host-а може читати й писати ядро.
  // Зміна всередині `commit` (виняток R при осіданні кореня) лише позначається
  // й сповіщається на flush.
  const rightsListeners = new Set<() => void>()
  let rightsChanged = false
  const notifyRights = () => {
    rightsChanged = false
    for (const listener of [...rightsListeners]) {
      try {
        listener()
      } catch (error) {
        log({ kind: "listener-failed", error })
      }
    }
  }
  const losses = createRightsLosses((error) =>
    log({ kind: "listener-failed", error })
  )
  // Слухачі `liveUpdatesLost`: приймач кличе поза `commit`, а з `stop()` —
  // лише позначає (`stop()` буває всередині `commit`), як `rightsChanged`.
  const liveListeners = new Set<() => void>()
  let liveChanged = false
  const notifyLiveUpdates = () => {
    liveChanged = false
    for (const listener of [...liveListeners]) {
      try {
        listener()
      } catch (error) {
        log({ kind: "listener-failed", error })
      }
    }
  }

  // Зміна, позначена всередині `commit`, сповіщається тут, уже поза ним.
  session.onFlush(() => {
    if (rightsChanged) notifyRights()
    if (liveChanged) notifyLiveUpdates()
  })

  const sameFacts = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((fact, i) => fact === b[i])

  // Пара (скоуп, об'єкт), якої знімок не дозволяє читати (`client-data.md` «Сховища, власність рядка й версія», «Втрата доступу»).
  // Пам'ять відповідей — одного виклику: у бар'єра вона зникає разом з ним.
  // Вікно винятку кореня поза нею: воно відкривається без нового знімка.
  const deniedBy = (snapshot: RightsState["snapshot"]) => {
    const allowed = rememberedReads(snapshot)
    return (object: ObjectName, scope: string | null): boolean => {
      const entry = objects.get(object)?.entry
      return (
        !inRootWindow(scope) &&
        entry !== undefined &&
        entry.rights !== undefined &&
        !allowed(scope, entry)
      )
    }
  }

  const barrierOf = (state: RightsState): PairBarrier => ({
    appliedEpoch: state.appliedEpoch,
    denies: deniedBy(state.snapshot),
    exempts: inRootWindow,
    guards: (object) => {
      const entry = objects.get(object)?.entry
      return entry?.rights !== undefined && entry.scopeColumn !== undefined
    },
  })

  // Частини `query`, що стартували до першого знімка й пішли іншим запитом,
  // ніж частина `rights`: їхні рядки могли передувати звуженню
  // всередині дозволеної пари, а знімка, з яким їх порівняти, клієнт не має.
  // Їхній об'єкт звужує той самий прохід: до першого знімка — сам
  // перший знімок, після нього — одразу, до `commit` відповіді, тож надгробок
  // пари її відкидає.
  function noteAnswered(
    parts: readonly CorePart[],
    items: readonly CoreReadItem[],
    startEpoch: number
  ) {
    const names = new Set<ObjectName>()
    parts.forEach((part, slot) => {
      const item = items[slot]!
      if (part.type !== "query" || !item.ok) return
      if (
        firstRights !== undefined &&
        (startEpoch >= firstRights.appliedEpoch ||
          requestOf(item) === firstRights.request)
      )
        return
      // Об'єкт частини й цілі її `include`: рядки цілей принесла та сама
      // відповідь.
      for (const name of writesOf([part])) names.add(name)
    })
    if (names.size === 0) return
    if (firstRights === undefined || rights === undefined) {
      for (const name of names) beforeFirst.add(name)
      return
    }
    const at = firstRights.appliedEpoch
    const snapshot = rights.snapshot
    const narrowed = [...names].flatMap((name) => {
      const o = objects.get(name)
      return o === undefined || o.entry.rights === undefined
        ? []
        : [{ o, scopes: kindScopes(o, [snapshot]) }]
    })
    if (narrowed.length === 0) return
    const loads: Subset[] = []
    // Надгробки — у тій самій області запису: закрита сесія нічого не пише й
    // не ховає (надгробки чистить закриття). Рядків прохід не пише, тож
    // `sweep` тут не потрібен.
    const ran = session.commit(
      (scope) => {
        buryNarrowed(narrowed, at)
        loads.push(
          ...losePaths(narrowed.map(({ o }) => o.name)),
          ...hideNarrowed(createWriter(writerContext, scope), narrowed, at)
        )
      },
      session.token(),
      "rights"
    )
    if (ran && loads.length > 0) invalidateLoads(loads, at)
  }

  // Перечитування, яке закриття обірвало, помилкою слухача не є.
  const catchClosed = (error: unknown) => {
    if (!(error instanceof ReadLimiterClosed))
      log({ kind: "listener-failed", error })
  }

  // Інший користувач у відповіді `rights` — не заміна знімка, а зміна сесії
  // (спека ядра §6): поза `commit`, до запису будь-якої частини пакета.
  function rightsSessionChanged() {
    try {
      options.onSessionChanged?.()
    } catch (error) {
      log({ kind: "listener-failed", error })
    }
    if (session.token().valid) core.close("session-changed")
  }

  // Відповідь частини `rights`; її кличе збирач синхронно, до того як хоч
  // один виклик пакета отримав відповідь, тож перевірка користувача
  // бачить знімок до будь-якого `commit` з частин того ж пакета.
  //
  // Наслідок кожного щабля — наслідок осідання службового польоту; сама
  // драбина не змінюється (спека ядра §5.8). Токен частини — токен сесії: він один на
  // сесію, а епоха відправки — запису цілі.
  function acceptRights(item: CoreReadItem): SettleOutcome {
    const sentEpoch = services.rights.targetState.flightEpoch
    if (sentEpoch === undefined || !session.token().valid) return "closed"
    if (!item.ok || !("type" in item) || item.type !== "rights") {
      log({ kind: "rights-failed" })
      return "failed"
    }
    const { rightsVersion, snapshot } = item.value
    const current = rights
    if (snapshot === undefined) {
      // Без `snapshot` сервер підтвердив `known`: лишається лише зафіксувати
      // `rightsVersion`. Підтвердження без поточного знімка чи з іншою
      // версією — дефект сервера.
      if (
        current === undefined ||
        rightsKnown !== current.rightsVersion ||
        rightsVersion !== current.rightsVersion
      ) {
        log({ kind: "rights-failed" })
        return "failed"
      }
      rights = { ...current, rightsVersion }
      // Підтвердження без заміни теж знімає виняток R, а це зміна множини
      // заборонених пар: її судить той самий прохід, що й заміну. Епоха стану
      // рухається разом з бар'єром: за нею ТЧ без відомого скоупу, яку бар'єр
      // відкинув, перечитується (`putSection`). Бар'єр, а не надгробки пар:
      // їх витісняє LRU, а гарантія прав на витіснюваному не тримається. Без
      // зняття бар'єр стоїть, де стояв, інакше кожне підтвердження відкидало б
      // читання в польоті.
      const lifted = liftRoots()
      if (lifted.size > 0) {
        const confirmed: RightsState = {
          ...current,
          appliedEpoch: session.epochs.next(),
        }
        rights = confirmed
        if (!defects.has("rights-no-barrier"))
          session.epochs.setBarrier(barrierOf(confirmed))
        replaceRights(current, confirmed, item, lifted)
        notifyRights()
      }
      return "applied"
    }
    // Інший не-`null` користувач — зміна сесії, а не заміна: що б не
    // несла відповідь, з неї нічого не пишеться.
    if (
      current !== undefined &&
      current.snapshot.userId !== null &&
      snapshot.userId !== null &&
      current.snapshot.userId !== snapshot.userId
    ) {
      rightsSessionChanged()
      return "closed"
    }
    // Знімок замінює поточний лише з більшою `rightsEpoch`. `requestRights`
    // — один запит у польоті з хвостом, тож старша відповідь не приходить після
    // новішої; досяжна перевірка лише після гідратації прав (`hydrateRights`
    // бере нову епоху), коли читання `rights` летіло до `hydrate`: його
    // відповідь відкидається, а свіжий знімок приносить звірка (`client-data.md` «SSR-гідратація»).
    if (current !== undefined && sentEpoch <= current.rightsEpoch)
      return "discarded-by-epoch"
    const next: RightsState = {
      snapshot,
      rightsVersion,
      rightsEpoch: sentEpoch,
      appliedEpoch: session.epochs.next(),
    }
    rights = next
    // Знятий виняток R судить повний прохід заміни нижче.
    const lifted = liftRoots()
    if (!defects.has("rights-no-barrier"))
      session.epochs.setBarrier(barrierOf(next))
    replaceRights(current, next, item, lifted)
    try {
      options.onRightsReplaced?.(current, next)
    } catch (error) {
      log({ kind: "listener-failed", error })
    }
    notifyRights()
    receiver?.snapshotReplaced()
    return "applied"
  }

  // Знімок прав із SSR-знімка (`client-data.md` «SSR-гідратація»): той, з яким сервер прочитав рядки
  // знімка, тож порівнювати їх нема з чим — як перший знімок без звуження.
  // Звірка після гідратації шле частину `rights` з його `known`.
  function hydrateRights(sent: {
    rightsVersion: string
    snapshot: RightsState["snapshot"]
  }) {
    const rightsEpoch = session.epochs.next()
    const since = session.epochs.next()
    const next: RightsState = {
      ...sent,
      rightsEpoch,
      appliedEpoch: since,
    }
    rights = next
    firstRights = { appliedEpoch: since, request: undefined }
    beforeFirst.clear()
    const loss = { registers: "all", since } as const
    losses.record(loss)
    losses.notify(loss)
    if (!defects.has("rights-no-barrier"))
      session.epochs.setBarrier(barrierOf(next))
    // Сповіщення — на flush `commit` гідратації, поза ним; той самий flush
    // будує план каналів приймача з цього знімка (`touch`).
    rightsChanged = true
  }

  // Зняття винятку R (`client-data.md` «Сховища, власність рядка й версія», «Виняток `create` кореня»): застосована відповідь частини
  // `rights`, допущеної не раніше реєстрації R, — те саме порівняння, що
  // знімає вимогу знімка (`start >= since`, спека ядра §5.2). Повертає зняті скоупи.
  function liftRoots(): ReadonlySet<string> {
    const lifted = new Set<string>()
    const start = rightsFlight?.epoch
    if (start === undefined) return lifted
    for (const [scope, since] of rootExceptions) {
      if (start < since) continue
      rootExceptions.delete(scope)
      lifted.add(scope)
    }
    return lifted
  }

  // Правило втрати доступу й звуження на кожній зміні прав (`client-data.md` «Сховища, власність рядка й версія», «Втрата доступу»):
  // прохід пар сховища одним `commit`, потім перечитування звужених об'єктів.
  // Перший знімок порівняти нема з чим: звужені — об'єкти частин інших
  // запитів, що стартували до нього. Зняття винятку R на підтвердженні
  // `known` — той самий прохід з тим самим знімком: зріз фактів не змінився й
  // пар не відкрито, тож звуження дістають лише пари R з `lifted`, а
  // заборонені пари й ТЧ без відомого скоупу судяться всі — читання з репліки,
  // що відстає в правах, могло занести їх і поза R.
  function replaceRights(
    prev: RightsState | undefined,
    next: RightsState,
    item: CoreReadItem,
    lifted: ReadonlySet<string>
  ) {
    rightsPassListener?.()
    const denied = deniedBy(next.snapshot)
    const deniedBefore =
      prev === undefined || !defects.has("rights-pass-by-diff")
        ? undefined
        : deniedBy(prev.snapshot)
    const pairs =
      prev === undefined && defects.has("rights-first-no-pass")
        ? []
        : deniedPairs(
            writerContext,
            deniedBefore === undefined
              ? denied
              : (object, scope) =>
                  denied(object, scope) && !deniedBefore(object, scope)
          )
    // Дефект самотесту: прохід прибирає кожну пару об'єкта, що втратив хоч одну.
    const judged = defects.has("rights-pass-purges-allowed")
      ? deniedPairs(writerContext, (object) =>
          pairs.some((p) => p.object === object)
        )
      : pairs
    const denying = [...objects.values()].filter((o) =>
      deniesSomePair(next.snapshot, o.entry)
    )
    // Рядки ТЧ власників з невідомим скоупом (без шапки в сховищі чи з
    // шапкою іншої версії чи епохи версій, ніж ТЧ) не судяться за парою: їх
    // прибирає кожен прохід, чий знімок забороняє хоч одну пару об'єкта, — як
    // прохід прибирає рядки шапки кожної забороненої пари, а не лише щойно
    // втраченої; повертає наступне читання. На причинність сервера (читання
    // після знімка судила RLS) правило не покладається: репліка могла
    // відставати в правах.
    const headerless = denying.flatMap((o) =>
      o.sections
        .owners()
        .filter((owner) =>
          o.entry.tabularSections.some(
            (t) => o.sections.get(owner, t.name)?.scope === "unknown"
          )
        )
        .map((owner) => ({ o, owner }))
    )
    // Один прохід звуження для трьох входів (`docs/architecture/client-data.md`
    // «Сховища, власність рядка й версія», «Втрата доступу»): заміна — об'єкти, чий
    // зріз фактів прав змінився (зник, з'явився чи змінився будь-який
    // елемент; клієнт не судить, які рядки лишились видимими, — це вирішує
    // перечитування під RLS); перший знімок — об'єкти читань, що пройшли до
    // нього іншим запитом; зняття винятку R (заміною чи `known`) — пари R
    // інших об'єктів, бо звуження у вікні їх минало.
    const at = next.appliedEpoch
    const whole =
      prev === undefined
        ? [...beforeFirst].flatMap((name) => {
            const o = objects.get(name)
            return o === undefined || o.entry.rights === undefined ? [] : [o]
          })
        : [...objects.values()].filter(
            (o) =>
              o.entry.rights !== undefined &&
              !sameFacts(
                rightsFactsOf(prev.snapshot, o.entry),
                rightsFactsOf(next.snapshot, o.entry)
              )
          )
    const snapshots =
      prev === undefined ? [next.snapshot] : [prev.snapshot, next.snapshot]
    // Скоупи R, які зняв цей прохід і знімок дозволяє: їхні читання
    // у вікні теж у польоті.
    const allowedR = (o: ObjectState) =>
      [...lifted].filter((r) => !denied(o.name, r))
    const narrowed: Narrowed[] = whole.map((o) => ({
      o,
      scopes:
        o.entry.scopeKindId === undefined
          ? [null]
          : [...new Set([...kindScopes(o, snapshots), ...allowedR(o)])],
    }))
    if (lifted.size > 0)
      for (const o of objects.values()) {
        if (o.entry.rights === undefined || o.entry.scopeColumn === undefined)
          continue
        if (whole.includes(o)) continue
        // Без дозволеної пари R звужувати нічого: заборонені пари R прибирає
        // прохід пар (`judged`), старше читання не пише бар'єр знімка чи
        // `buryPair`, а прохід звуження лише будив би тримачів зайвим запитом.
        const scopes = allowedR(o)
        if (scopes.length > 0) narrowed.push({ o, only: lifted, scopes })
      }
    // Рядок знову відкритої пари міг бути відкинутий без сліду: ні запису, ні
    // хвоста, тож повернути його може лише читання самого вигляду. Така пара
    // змінює факти прав об'єкта, тож об'єкт уже серед звужених.
    const reopened = new Set(
      prev === undefined
        ? []
        : [...objects.values()].filter(({ entry }) => {
            const pairs = reopenedPairs(prev.snapshot, next.snapshot, entry)
            return pairs === "all" || pairs.length > 0
          })
    )
    buryNarrowed(narrowed, at)
    const loads: Subset[] = []
    // Втрата права на регістри: кожна зміна знімка, хоч би жоден об'єкт не
    // звузився, — регістр зрізу фактів прав у каталозі не має.
    const loss: RightsLoss | undefined =
      prev === undefined ||
      prev.rightsVersion !== next.rightsVersion ||
      lifted.size > 0
        ? { registers: "all", since: at }
        : undefined
    if (loss !== undefined)
      losses.record(loss, prev === undefined ? requestOf(item) : undefined)
    const results = loss !== undefined && resultViews(registry).length > 0
    // Право на об'єкт шляху порядку: рядків його сховище може не мати, тож пар
    // тут не судять. Ті самі входи, що й у звуження, а зняття винятку R — для
    // кожного скоупленого об'єкта: пару R, яку знімок заборонив, зі сховища не
    // видно. Перший знімок, крім об'єктів раніших читань, забирає значення, яких
    // не читав жоден запит (SSR без знімка прав), — за правилом ТЧ з невідомим
    // скоупом: знімок забороняє хоч одну пару об'єкта.
    const lostPaths = new Set<ObjectName>(whole.map((o) => o.name))
    if (lifted.size > 0)
      for (const o of objects.values())
        if (o.entry.rights !== undefined && o.entry.scopeColumn !== undefined)
          lostPaths.add(o.name)
    const unproved = prev === undefined ? denying.map((o) => o.name) : []
    const paths = [...lostPaths, ...unproved].some(
      (name) => pathViewsOf(registry, name).length > 0
    )
    if (
      paths ||
      judged.length > 0 ||
      headerless.length > 0 ||
      narrowed.length > 0 ||
      results
    ) {
      session.commit(
        (scope) => {
          try {
            if (results) registry.loseResults(scope, loss, prev === undefined)
            const writer = createWriter(writerContext, scope)
            // Першими: `purge` і звуження скасовують сторінки, а просити їх
            // знову пам'ятає лише втрата права на шлях.
            loads.push(...losePaths(lostPaths))
            // Завантажень тут не чіпаємо: що стартувало до знімка іншим
            // запитом, звузить `noteAnswered`, а відповідь його ж запиту чинна.
            losePaths(unproved)
            for (const { object, scope: pair } of judged)
              writer.purge(object, { scope: pair }, { rights: true })
            // Прохід звуження — після purge: рядки заборонених пар
            // уже прибрано, решту підтверджених рядків об'єкта ховає `hide`.
            loads.push(...hideNarrowed(writer, narrowed, at, reopened))
            for (const { o, owner } of headerless) {
              ops.clearOwner(scope, o, owner)
              // Позначка `hide` власника — той самий шлях, що й `hide` прав:
              // вигляд ТЧ без слухача (preload, gcTime) перечитує рядки при
              // монтуванні (`hiddenSinceRead`), а старше за позначку читання
              // ТЧ їх не запише. Ревізія шапки тут не годиться: вона будила б
              // вигляди шапки й не зупиняла б старших відповідей.
              session.epochs.hide(keyId(o.name, owner))
            }
          } finally {
            ops.sweep(scope)
          }
        },
        session.token(),
        "rights"
      )
    }
    // Завантаження тримачів у польоті перезапускаються (П12): їхня відповідь
    // рахує рядки старих прав.
    if (loads.length > 0) invalidateLoads(loads, at)
    if (loss !== undefined) tellLoss(loss)
    if (prev === undefined) {
      firstRights = {
        appliedEpoch: next.appliedEpoch,
        request: requestOf(item),
      }
      beforeFirst.clear()
      return
    }
    // Пари, які попередній знімок забороняв, а новий дозволяє: читання,
    // старше за попередній знімок, і далі їх не пише (бар'єр замінено).
    // Поховання об'єкта, а не надгробок пари: надгробок витісняє LRU
    // (`tombstonesMax`), і горизонт лише сховав би рядок забороненої тоді пари,
    // а гарантія прав не тримається на витіснюваному. Ширше не стає: знову
    // відкрита пара змінює факти прав об'єкта, тож прохід звуження вище вже
    // поховав усі його пари новішою епохою; пар R підлога не судить, як і
    // `buryNarrowed` (`PairBarrier.exempts`).
    for (const o of reopened)
      session.epochs.buryObject(o.name, prev.appliedEpoch)
  }

  // Після `commit`, що прибрав рядки: споживачі чують втрату, видимі результати
  // читають зараз, решта — коли їх відкриють чи покажуть вкладку.
  function tellLoss(loss: RightsLoss) {
    losses.notify(loss)
    for (const s of resultViews(registry)) readRequirement(s)
  }

  // Відмова каналу, який клієнт тримав: право на ці регістри зникло ще до
  // нового знімка. `fn` — решта відмови, тим самим `commit`.
  function refuse(
    registers: ReadonlySet<ObjectName>,
    fn: (writer: Writer) => void
  ) {
    const loss: RightsLoss | undefined =
      registers.size === 0
        ? undefined
        : { registers, since: session.epochs.next() }
    if (loss !== undefined) losses.record(loss)
    const written = session.commit(
      (scope) => {
        try {
          if (loss !== undefined) registry.loseResults(scope, loss, false)
          fn(createWriter(writerContext, scope))
        } finally {
          ops.sweep(scope)
        }
      },
      session.token(),
      "rights"
    )
    if (written && loss !== undefined) tellLoss(loss)
  }

  // Скоупи виду об'єкта з цих знімків.
  const kindScopes = (
    o: ObjectState,
    snapshots: readonly RightsState["snapshot"][]
  ): (string | null)[] =>
    o.entry.scopeKindId === undefined
      ? [null]
      : [
          ...new Set(
            snapshots.flatMap((snapshot) =>
              snapshot.scopeSets
                .filter((x) => x.scopeKind === o.entry.scopeKindId)
                .map((x) => x.scope)
            )
          ),
        ]

  // Надгробок пари звуженого об'єкта (`docs/architecture/client-data.md`
  // «Сховища, власність рядка й версія», «Втрата доступу»): читання, що стартувало до `at`, рядків пари не пише. Пари R у
  // вікні винятку не ховаються — той самий реєстр, що й `deniedBy`. Це
  // надгробок пари, а не поховання об'єкта: звужено лише пари скоупів
  // `prev ∪ next`, поховання відкинуло б і читання незвужених пар; читання,
  // старше за знімок, судить ще й бар'єр знімка (`denies`), який не
  // витісняється.
  function buryNarrowed(narrowed: readonly Narrowed[], at: number) {
    for (const { o, scopes } of narrowed)
      for (const scope of scopes) {
        if (inRootWindow(scope)) continue
        session.epochs.bury(pairId(o.name, scope), at)
      }
  }

  // `hide` ключів звужених об'єктів і вимога складу тримачам з польотом,
  // старшим за `at`: надгробок пари вимоги вигляду не ставить
  // (`PutResult.since`). Старшу сторінку вікна скасовує, а тримачів із завантаженням
  // повертає — їх перезапускає `invalidateLoads` по виході з `commit`. Об'єкту,
  // чию пару знімок знову відкрив (`reopened`), вимогу дістає кожен завантажений
  // тримач; читання, яке йому вже дало сховання, її й знімає.
  function hideNarrowed(
    writer: Writer,
    narrowed: readonly Narrowed[],
    at: number,
    reopened: ReadonlySet<ObjectState> = new Set()
  ): Subset[] {
    const loads = new Set<Subset>()
    for (const { o, only } of narrowed) {
      const keys = narrowedKeys(o, only)
      if (keys.length > 0) writer.hide(o.name, keys)
      for (const s of holdersOf(writerContext, o.name)) {
        if (!s.loaded) {
          loads.add(s)
          continue
        }
        const state = s.targetState
        // Як `purge`: завантаження, що летить, іде ще раз, а сторінка нічого не
        // пише — рядок, який тримає інший вигляд, `put` від старої відповіді
        // не відрізнив би. Лише старша за звуження: прохід іде й на запізнілу
        // відповідь (`noteAnswered`), коли сторінка вже могла стартувати за
        // новими правами. Рівна епоха — старт після знімка.
        if (state.flight !== undefined) loads.add(s)
        const pages = [...s.paging].filter(
          ([, page]) => page.epoch !== undefined && page.epoch < at
        )
        cancelPages(
          s,
          pages.map(([direction]) => direction)
        )
        const older =
          (state.flight !== undefined && (state.flightEpoch ?? 0) < at) ||
          state.rereadEpochs.some((e) => e < at) ||
          pages.length > 0
        if (older || reopened.has(o)) requireConfirmation(s, at)
      }
    }
    return [...loads]
  }

  // Вигляди, чий порядок іде через ці об'єкти, втрачають усе, що тримали за
  // правом на них, у цій самій області запису. Судити, що саме лишилось видимим, клієнт не може:
  // це каже наступне читання клітинок. Повертає вигляди, чиї завантаження
  // треба перезапустити (`invalidateLoads`).
  function losePaths(names: Iterable<ObjectName>): Subset[] {
    const views = new Set(
      [...names].flatMap((name) => pathViewsOf(registry, name))
    )
    // До першої відповіді втрачати нічого.
    for (const s of views) if (s.loaded) loseCells(writerContext, s)
    return [...views]
  }

  // Ключі звуженого об'єкта, які ховає прохід: рядки сховища й
  // власники рядків ТЧ без шапки в сховищі — `hide` прибирає їхні рядки ТЧ;
  // `only` — лише пари знятих скоупів R. Пари скоупу R у вікні винятку не
  // чіпаються: той самий реєстр, що й `deniedBy`.
  function narrowedKeys(o: ObjectState, only?: ReadonlySet<string>): Key[] {
    const taken = (scope: string | null | "unknown" | undefined) =>
      scope === undefined
        ? true
        : scope !== "unknown" && inRootWindow(scope)
          ? false
          : only === undefined ||
            (scope !== null && scope !== "unknown" && only.has(scope))
    // Слот `removed` значення не має: ховати нічого.
    const keys = [...o.rows.keys()].filter((key) => {
      const e = o.rows.get(key)!
      return e.removed === undefined && taken(e.scope)
    })
    const stored = new Set(keys)
    for (const owner of o.sections.owners()) {
      if (stored.has(owner) || o.rows.get(owner) !== undefined) continue
      const scopes = o.entry.tabularSections.flatMap((t) => {
        const scope = o.sections.get(owner, t.name)?.scope
        return scope === undefined ? [] : [scope]
      })
      if (scopes.length > 0 && scopes.every(taken)) keys.push(owner)
    }
    return keys
  }

  let lastHash = options.snapshotHash
  let closed: ViewSnapshot | undefined

  const objects = new Map<ObjectName, ObjectState>()
  for (const entry of index.byRef.values()) {
    const name = `${entry.kind}.${entry.name}`
    const rows = createObjectStore({
      object: name,
      entry,
      session,
      log,
      defects,
      onRemark: (key) => remarkListener?.(name, key),
      onPairChange: (key) => registry.pairChanged(name, key),
    })
    objects.set(name, {
      name,
      ref: { kind: entry.kind, name: entry.name },
      entry,
      info: fieldInfoOf(entry),
      lazyFields: entry.attributes
        .filter((a) => a.load === "lazy")
        .map((a) => a.name),
      rows,
      sections: createSectionStore({ object: name, session, rows }),
      keyQueue: undefined,
    })
  }
  const objectOf = (name: ObjectName): ObjectState => {
    const o = objects.get(name)
    if (o === undefined)
      throw new DataError(
        "data.unknown-object",
        what`The object name of the call is not in the client catalog`
      )
    return o
  }

  const touchSection = (o: ObjectState, owner: Key) => {
    const owners = dirtySections.get(o.name) ?? new Set<Key>()
    owners.add(owner)
    dirtySections.set(o.name, owners)
  }

  // Ключі, записані поточним `commit`: `sweep` прибирає ті, що лишились
  // без власника; очищується на кожному сповіщенні.
  const written: Array<readonly [ObjectState, Key]> = []
  const ops: StoreOps = {
    put(scope, o, row, readEpoch, lazyRead) {
      // Читання, що вже закінчилось і чекає свого `commit` (вікно після
      // `include`), не вносить значень несумісного об'єкта (ядро даних «Звірка
      // сумісності й контракт сесії»).
      if (staleObjects.has(o.name))
        return { result: "rejected", reason: "stale-object" }
      const put = o.rows.put(scope, row, readEpoch, lazyRead)
      if (put.result !== "rejected") {
        rowViews.touch(o.name, row.key)
        written.push([o, row.key])
      }
      return put
    },
    sweep(scope) {
      for (const [o, key] of written.splice(0)) {
        if (o.rows.get(key)?.owners !== 0) continue
        o.rows.disown(scope, key)
        rowViews.touch(o.name, key)
      }
    },
    remove(scope, o, key, readEpoch) {
      if (defects.has("absent-row-ignored")) return
      const held = o.rows.get(key) !== undefined
      o.rows.remove(scope, key, readEpoch)
      // Ключ без запису лишає лише надгробок: показаного рядка вигляди не
      // мають, а рух ревізії без зміни перечитував би їх без кінця.
      if (held) rowViews.touch(o.name, key)
      // Перехід у `removed` стирає поля мутації ключа тим самим `commit`.
      if (o.rows.get(key)?.removed !== undefined) overlay.erase(o.name, key)
      // `removed` стирає й рядки ТЧ власника (`client-data.md` «Сховища, власність рядка й версія», «Відсутній рядок»); власник без
      // шапки в сховищі — теж: його рядкам ТЧ нема чим лишатись видимими.
      // Епоху читання рядків ТЧ не порівнюємо навмисно: епоха старту на
      // клієнті не впорядковує серверних знімків (П15), тож відсутній рядок
      // ховає завжди; рядки повертає наступне читання ТЧ.
      const e = o.rows.get(key)
      // Слот міг піти ще видимим: тоді відсутність знає лише це читання
      if (e === undefined) overlay.absent(o.name, key)
      if (defects.has("removed-keeps-sections")) return
      if (e === undefined || e.removed !== undefined) {
        o.sections.clearOwner(scope, key)
        touchSection(o, key)
      }
    },
    own: (scope, o, key) => o.rows.own(scope, key),
    disown(scope, o, key) {
      const before = o.rows.get(key)
      o.rows.disown(scope, key)
      // Ревізія ключа — «шапка змінилась» для вигляду, що її тримає: вона
      // рухається, лише коли запис справді зник чи змінився. Звільнення одного
      // з кількох власників значень не міняє, і без цієї умови друге
      // утримання бачило б хибну зміну шапки (рядок 20).
      if (before !== undefined && o.rows.get(key) !== before) {
        // Слот пішов разом з ознакою, що доступ ще перевіряється: далі її
        // тримає журнал.
        overlay.slotDropped(o.name, key, before.stale.hidden !== undefined)
        rowViews.touch(o.name, key)
      }
    },
    putSection(
      scope,
      o,
      owner,
      section,
      lines,
      ownerVersion,
      versionEpoch,
      readEpoch,
      ownerScope,
      headerScope
    ) {
      if (staleObjects.has(o.name)) return undefined
      const result = o.sections.put(
        scope,
        owner,
        section,
        lines,
        ownerVersion,
        versionEpoch,
        readEpoch,
        ownerScope,
        "owner-section",
        headerScope
      )
      if (result === "written") {
        touchSection(o, owner)
        return "written"
      }
      // ТЧ власника без шапки, відкинута бар'єром знімка: читання могло йти
      // тим самим запитом, що й `rights`, тож вигляд читає її ще раз — уже
      // після знімка, тож бар'єр її не судить.
      if (
        result === "rejected" &&
        ownerScope === "unknown" &&
        rights !== undefined &&
        readEpoch < rights.appliedEpoch
      ) {
        barredSections.add(`${o.name}\u0000${owner}`)
        return "barred"
      }
      // Позначені рядки ТЧ перечитує змонтований вигляд: перевірка вигляду
      // читає наново, коли ревізія шапки змінилась.
      if (result === "stale") {
        touchSection(o, owner)
        if (o.rows.get(owner) !== undefined) rowViews.touch(o.name, owner)
      }
      return undefined
    },
    clearOwner(scope, o, owner) {
      o.sections.clearOwner(scope, owner)
      touchSection(o, owner)
    },
    restore(scope, o, row, at) {
      o.rows.restore(scope, row, at)
      rowViews.touch(o.name, row.key)
      // Слот без вигляду-власника (знімок, чий вигляд не прийнято) знімає `sweep`.
      written.push([o, row.key])
    },
    restoreSection(scope, o, owner, section, entry) {
      o.sections.restore(scope, owner, section, entry)
      touchSection(o, owner)
    },
  }

  // Один колатор на рантайм: його побудова дорога, а мова в усіх фільтрів одна.
  const collator = filterCollator(options.sortLanguage)
  const registry = createRegistry({
    ownPending: (object, key) => overlay.ownPending(object, key),
    keyBusy: (object, key) => overlay.keyBusy(object, key),
    session,
    tabHidden: () => gate.tabHidden(),
    closed: () => gate.closed(),
    source,
    index,
    limits,
    strict: options.strict ?? false,
    filterCollator: collator,
    log,
    ops,
    rowViews,
    objectOf,
    dirtySections: () => dirtySections,
    dirtyObjects: () => dirtyObjects,
    isStale: (object) => staleObjects.has(object),
    losses,
    closedSnapshot: () => closed,
    defects,
    now,
    attempts: attemptLog.attempts,
    becameVisible: (s) => becameVisible(s),
    touchSchedule: () => scheduler.request(),
    touchSubscriptions: () => receiver?.touch(),
  })

  // ------------------------------------------------------------ знімок SSR

  const ssr: SsrContext = {
    session,
    objects,
    registry,
    ops,
    limits,
    defects,
  }
  // Гідратація одноразова: `endHydration` повторюється під StrictMode, а
  // другий знімок змішався б із першим.
  let hydration: "none" | "hydrated" | "ended" = "none"
  let visible = options.visible ?? true
  let lastResumeAt: number | undefined

  // ------------------------------------------------------------ хвіст

  /*
   * Хвостове перечитування ключів, які `put` записав як `stale` чи `hidden` або
   * відкинув над записом (крім `denied`, `older-version`, `null-epoch-repeat`),
   * чи розбіжний `remove`: single-flight на об'єкт через
   * `readKeys`. Результат пишеться лише для ключів, що на мить `commit` мають
   * власника (`client-data.md` «Сховища, власність рядка й версія», «Власник рядка»): звільнений вигляд рядка не повертає.
   */
  function runTail(o: ObjectState) {
    const queue = o.keyQueue
    if (queue === undefined || queue.flying !== undefined) return
    const tailCause = {
      reason: "requirement",
      requirement: "row-unfinished",
    } as const
    const tailTarget = { kind: "keys", object: o.name } as const
    // Закриття судить шлюз (спека ядра §5.3): ключі лишаються в черзі хвоста.
    const admitted = source.admit(tailCause, tailTarget, "K3")
    if (!isPermit(admitted)) return
    o.keyQueue = keysTaken(queue)
    const keys = o.keyQueue.flying
    if (keys === undefined) return
    const gen = o.keyQueue.gen
    const token = session.childToken(() => o.keyQueue?.gen === gen)
    // Мутації самотесту: політ підроблено чи взято з тестового входу, шлюз
    // його не видавав, тож епоху старту йому дає шлях.
    const extras = { kind: "keys", token } as const
    const flight = defects.has("read-bypasses-gate")
      ? forgeFlight(tailCause, tailTarget, "K3", {
          ...extras,
          epoch: session.epochs.now(),
        })
      : defects.has("read-bypasses-gate-testing")
        ? issueTestFlight(tailCause, tailTarget, "K3", {
            ...extras,
            epoch: session.epochs.now(),
          })
        : admitted.flight(extras)
    const read = tracked(source, flight)
    // Осідання хвоста: без повтору (`client-data.md` «Життєвий цикл») ключі перечитує вигляд. Відповідь
    // пишеться лише для ключів, що на мить `commit` мають власника (`client-data.md` «Сховища, власність рядка й версія», «Власник рядка»);
    // відповідь, що не застосувалась, лишає вимогу тримачам ключів.
    const settleTail = (
      answer: { rows: readonly ServerRow[] } | { error: unknown }
    ) =>
      settlePass<SettleEntry>(
        session,
        [
          {
            flight,
            ...("rows" in answer ? {} : { failure: answer }),
          },
        ],
        {
          token: required(flight.token, "its token"),
          what: `tail ${o.name}`,
          // Закритий обмежувач — сесію закрито: писати нікуди.
          refused: (error) => error instanceof ReadLimiterClosed,
          // Відкинута відповідь не пише нічого; без автоповтору (`client-data.md` «Життєвий цикл») ключі
          // перечитує вигляд.
          gate: () =>
            session.acceptEpochs(
              read.epochs,
              required(flight.epoch, "its start epoch")
            ),
          apply: (_entry, scope) => {
            const readEpoch = required(flight.epoch, "its start epoch")
            const got = new Set<Key>()
            const { rows } = answer as { rows?: readonly ServerRow[] }
            for (const row of required(rows, "its answer")) {
              got.add(row.key)
              // Ключ без запису — і перший запис без колонки скоупу (П11),
              // недосяжний: проєкція завжди несе scopeColumn (ядро даних
              // «Звірка сумісності й контракт сесії»).
              if ((o.rows.get(row.key)?.owners ?? 0) > 0)
                ops.put(scope, o, row, readEpoch, false)
            }
            for (const key of keys) {
              if (!got.has(key) && (o.rows.get(key)?.owners ?? 0) > 0)
                ops.remove(scope, o, key, readEpoch)
            }
          },
          applyFailed: (_entry, error) =>
            log({ kind: "listener-failed", error }),
          // Черга ключа збою не пам'ятає: борг переходить тримачам ключів.
          // Доводить його й інше читання, не старше за хвіст.
          settleTarget: (settled, outcome, _evidence, failure) =>
            requireUnreadKeys(
              holdersOf(writerContext, o.name).filter((s) =>
                holdsKeys(s, o.name, keys)
              ),
              settled,
              outcome,
              failure,
              required(settled.epoch, "its start epoch")
            ),
        }
      )
    // Мутація «осідання повз прохід» (самотест): хвіст пише відповідь
    // власним `commit` без брами епох проходу. Окрема функція, щоб виняток
    // стража (`settle-guard.test.ts`) стосувався лише цієї гілки.
    function settleBypassingPass(rows: readonly ServerRow[]) {
      const readEpoch = required(flight.epoch, "its start epoch")
      session.commit(
        (scope) => {
          for (const row of rows) {
            if ((o.rows.get(row.key)?.owners ?? 0) > 0)
              ops.put(scope, o, row, readEpoch, false)
          }
        },
        token,
        `tail ${o.name}`
      )
    }
    readKeys(read.source, o.entry, keys, {
      keysPerRequest: limits.keysPerRequest,
    })
      .then(
        (rows) =>
          defects.has("settle-bypasses-pass")
            ? settleBypassingPass(rows)
            : settleTail({ rows }),
        (error: unknown) => settleTail({ error })
      )
      .finally(() => {
        if (o.keyQueue !== undefined) o.keyQueue = flightSettled(o.keyQueue)
        runTail(o)
      })
  }

  function headerReadBySections(o: ObjectState, key: Key): boolean {
    const holders = [...registry.subsets()].filter(
      (s) => s.form.object === o && s.owned.has(key)
    )
    return (
      holders.length > 0 &&
      holders.every(
        (s) => s.form.spec.kind === "section" && registry.readsByCheck(s)
      )
    )
  }

  function scheduleTail(o: ObjectState, keys: readonly Key[]) {
    o.keyQueue = keysQueued(o.keyQueue ?? createKeyQueue(), keys)
    runTail(o)
  }

  // ------------------------------------------------------------ сповіщення

  session.onFlush(() => {
    written.length = 0
    const closing = closed !== undefined
    // Пачка закриття теж доходить сюди: хвіст, тримачі схованих значень і ТЧ
    // за бар'єром питають шлюз, і `closed` (токен недійсний із `closing`)
    // відмовляє їм без запиту; черги, які це лишає, чистить `onClose`.
    for (const o of objects.values()) {
      // Ключ, який тримають лише ТЧ, що самі прочитають шапку (завантаження
      // несе її в пачці, рядок 22), хвостом не читаємо: обмінів стільки ж, як
      // на `main`.
      const keys = o.rows
        .drainTail()
        .filter((key) => !headerReadBySections(o, key))
      if (keys.length > 0) scheduleTail(o, keys)
    }
    // `hide` (права): види, що тримають сховані ключі, перечитуються після
    // `commit`, з епохою старту не меншою за позначку.
    const barredNow = [...barredSections]
    barredSections.clear()
    rereadBarred(barredNow)
    // Іменована перевірка «об'єкт не-цілі» (рішення архітекторки 25.11):
    // несумісний тут — схований об'єкт, а не ціль; тримачі інших об'єктів
    // шлюз допустив би, а значення несумісного об'єкта не повертаються.
    // Несумісного тримача відмовляє пізня відмова (R10 × `stale-object`).
    const hiddenNow = new Map(
      [...hiddenKeys].filter(([name]) => !staleObjects.has(name))
    )
    hiddenKeys.clear()
    // Один прохід на всі сховані об'єкти: вигляд, що тримає два з них (свій
    // об'єкт і ціль `include`), читається раз.
    if (hiddenNow.size > 0)
      revalidateHolders(writerContext, hiddenNow, {
        reason: "requirement",
        requirement: "value-hidden",
        site: "R10",
      }).catch((error: unknown) => log({ kind: "listener-failed", error }))
    // Результат, що тримає сховану ціль, системного перечитування не має: йому
    // — та сама вимога, а невидимий прочитає, коли його відкриють.
    for (const s of resultViews(registry)) {
      const held = [...hiddenNow].some(([name, keys]) =>
        [...keys].some((key) => s.included.get(name)?.has(key) === true)
      )
      // Читає такт, замовлений цим `commit`.
      if (held) requireConfirmation(s, session.epochs.now())
    }
    const notify = registry.afterCommit(closing)
    // Ревізії й кеш `RowView` — лише для рядків, що є в сховищі.
    rowViews.settle(
      (object, key) =>
        defects.has("revision-survives-row") ||
        objectOf(object).rows.get(key) !== undefined
    )
    dirtySections.clear()
    dirtyObjects.clear()
    for (const s of notify) {
      for (const listener of [...s.listeners]) {
        // Слухач міг закрити ядро: далі нікого не сповіщаємо.
        if (session.closed !== undefined) return
        try {
          listener.fn()
        } catch (error) {
          log({ kind: "listener-failed", error })
        }
      }
    }
  })

  session.onClose(() => {
    written.length = 0
    registry.close()
    hiddenKeys.clear()
    barredSections.clear()
    rowViews.clear()
    dirtySections.clear()
    dirtyObjects.clear()
    for (const o of objects.values()) o.keyQueue = undefined
    purges.clear()
    scheduled.clear()
    wave = undefined
    scheduler.stop()
    staleObjects.clear()
    receiver?.stop()
  })

  // Хвіст у польоті під час purge: його відповідь могла нести рядок, якого на
  // мить purge у сховищі не було (П12); ключі перечитуються наново.
  function invalidateTail(o: ObjectState) {
    if (o.keyQueue !== undefined) o.keyQueue = flightInvalidated(o.keyQueue)
  }

  const purges = new Map<ObjectName, number>()
  const hiddenKeys = new Map<ObjectName, Set<Key>>()
  // ТЧ (`"<object>\u0000<owner>"`), відкинуті бар'єром знімка в цьому `commit`.
  const barredSections = new Set<string>()
  function rereadBarred(barred: readonly string[]) {
    if (barred.length === 0) return
    const wanted = new Set(barred)
    const groups = new Map<ObjectState, Subset[]>()
    for (const s of registry.subsets()) {
      const spec = s.form.spec
      if (spec.kind !== "section" || !s.alive || s.purged) continue
      if (s.listeners.size === 0) continue
      if (!wanted.has(`${s.form.object.name}\u0000${spec.owner}`)) continue
      groups.set(s.form.object, [...(groups.get(s.form.object) ?? []), s])
    }
    const why = {
      reason: "requirement",
      requirement: "target-behind-header",
      site: "R12",
    } as const
    for (const [o, views] of groups)
      singleFlight(writerContext, o, admitViews(writerContext, views, why), {
        visibleOnly: false,
        why,
      }).done.catch(catchClosed)
  }

  // Строки об'єктів у планувальнику (`client-data.md` «Стан цілі»): перемикання
  // епохи (`client-data.md` «Сховища, власність рядка й версія», «Епоха версій»)
  // перечитує всі видимі вигляди об'єкта. Таймера на об'єкт немає: строк
  // виконує такт, а на прихованій вкладці — `resume()`. Пауза відкинутих — не
  // тут, а у стані вигляду (`retryAt`).
  const scheduled = new Map<ObjectName, number>()
  const EPOCH_SWITCHED: ReadCause = {
    reason: "requirement",
    requirement: "version-epoch-switched",
  }

  // Хвиля приєднання (`docs/architecture/realtime.md` «Свіжість після розриву»): об'єкти каналів, що (пере)підписались,
  // перечитуються разом, з одним строком на хвилю — рестарт Centrifugo не дає
  // шквалу. Вона ставить виглядам вимогу, а знімає її застосована відповідь.
  // Строк хвилі — доданок `schedulerDue`, тож власного таймера немає: на
  // прихованій вкладці хвилю бере `resume()`.
  let wave: { at: number; readonly objects: Set<ObjectName> } | undefined
  let lastWaveAt: number | undefined
  // Без об'єкта — приєднання каналу прав: хвиля читає лише службові частини.
  function joinWave(object?: ObjectName) {
    // Хвиля — строк планувальника: закрита сесія й несумісний об'єкт у неї не
    // йдуть (запити умов шлюзу для таймера).
    if (gate.closed() || (object !== undefined && gate.staleObject(object)))
      return
    // Мутація самотесту: хвилі немає — ні читання, ні вимоги, ні строку.
    if (defects.has("rejoin-wave-no-read")) return
    if (wave === undefined) {
      const at = Math.floor(Math.random() * REJOIN_JITTER_MS) + now()
      wave = {
        // Нова хвиля не раніше ніж через вікно після попередньої: флапання
        // не дає запитів частіше.
        at:
          lastWaveAt === undefined
            ? at
            : Math.max(at, lastWaveAt + REJOIN_JITTER_MS),
        objects: new Set(),
      }
    }
    if (object !== undefined) wave.objects.add(object)
    scheduler.request()
  }

  // Поки летить службова частина, хвиля стала б її хвостом, а хвости однієї
  // відповіді звільняються в різних мікрозадачах — кожен пішов би власним
  // запитом. Тож хвиля чекає осідання, як вимога знімка (`rightsRequirementDue`).
  const waveHeld = () =>
    inFlight(services.version.targetState) ||
    inFlight(services.rights.targetState)

  // Службовий політ осів. Вигляди тієї самої відповіді осідають пізнішими
  // мікрозадачами, тож хвилю бере таймер, а не негайне перепланування.
  function releaseWave() {
    if (wave === undefined) return
    wave.at = Math.max(wave.at, now() + 1)
    scheduler.request()
  }

  // Спрацювання хвилі виглядів не читає: кожному вигляду об'єкта — видимому й
  // невидимому — вимога «склад не підтверджено з миті спрацювання»
  // (`realtime.md` «Обробка пачки об'єкта», п. 7), а коли читати, вирішує її
  // строк. Викликач (такт, `resume()`) читає вимоги тим самим синхронним
  // ходом, тож `version`, `rights` і вигляди збирач зливає в один пакет.
  function fireWave() {
    const fired = wave
    wave = undefined
    // Токен тут стереже не читання (їх судить шлюз), а ефекти хвилі поза ним:
    // `lastWaveAt`, епоху, журнал сплеску, слухача діагностики й `commit`
    // позначок — у вікні закриття вони не діють.
    if (fired === undefined || !session.token().valid) return
    const token = session.token()
    lastWaveAt = now()
    // Наступна епоха: читання хвилі стартують з неї, а ті, що вже в польоті, —
    // раніше, тож вимоги не знімуть.
    const since = session.epochs.next()
    core.requestVersion()
    core.requestRights()
    const marked: ObjectName[] = []
    const results = new Set<ObjectName>()
    let reads = 0
    let readViews = 0
    for (const object of fired.objects) {
      // Іменована перевірка (рішення архітекторки 25.11, варіант (в)): вона
      // береже не читання (його судить шлюз, R4), а ефекти хвилі —
      // `commit` позначок, слухача діагностики й сплеск. Виймати об'єкт із
      // хвилі в `markStale` не можна: `sync()` до спрацювання показує вимогу
      // приєднання, як на `main`.
      if (staleObjects.has(object)) continue
      if (index.registerByRef.has(object)) {
        results.add(object)
        const shown = resultsOf(registry, object).filter((s) =>
          isVisible(s.targetState)
        )
        if (shown.length > 0) reads++
        readViews += shown.length
        continue
      }
      const views = activeViews(writerContext, object)
      marked.push(object)
      if (views.some((v) => v.visible)) {
        readViews += views.filter((v) => v.visible).length
        reads++
        signalReadListener?.(object, {
          by: "wave",
          views: revalidateTargets(writerContext, object, {
            visibleOnly: true,
          }),
        })
      }
    }
    // Сплеск (`docs/architecture/realtime.md` «Метрики»): видимі вигляди, яким хвиля поставила вимогу; без них запису немає.
    if (reads > 0)
      log({
        kind: "revalidate-burst",
        objects: reads,
        views: readViews,
      })
    if (marked.length > 0)
      core.commit((w) => {
        for (const object of marked)
          w.markViews(object, { unconfirmedSince: since })
      }, token)
    if (results.size > 0) requireResults(results, since)
  }

  // Подія стосується всього регістра: кожному його вигляду — вимога, а коли
  // читати, вирішує її строк (`docs/architecture/realtime.md` «Обробка пачки об'єкта»).
  function requireResults(registers: ReadonlySet<ObjectName>, since: number) {
    session.commit(
      () => {
        for (const s of resultViews(registry))
          if (registers.has(s.result.register)) requireConfirmation(s, since)
      },
      session.token(),
      "results"
    )
  }

  // Рантайм чи ядро закривається, коли транспорт відмовив назавжди (`final`).
  function connectionRefused() {
    try {
      options.onConnectionRefused?.()
    } catch (error) {
      log({ kind: "listener-failed", error })
    }
    if (session.token().valid) core.close("connection-refused")
  }

  // Бере строки, що настали й що шлюз допускає зараз, і перечитує їх (кличуть
  // такт і `resume()`). Істина — чи було читання.
  function runDue(): boolean {
    let ran = false
    dropDeferredWhenUnavailable()
    for (const [name, at] of [...scheduled]) {
      // Строк, якого шлюз зараз не допускає (прихована вкладка), лишається
      // до `resume()`: такт його не споживає.
      if (at > now() || !timerReads(EPOCH_SWITCHED, keysOf(name), "R1"))
        continue
      scheduled.delete(name)
      // Строк об'єкта без видимих виглядів нічого не читає: такту з читанням
      // він не робить.
      // `lastTickAt` — лише коли такт справді послав читання (`client-data.md` «Стан цілі», «Такт»).
      if (hasDueViews(writerContext, name)) ran = true
      revalidate(writerContext, name, {
        visibleOnly: true,
        why: { ...EPOCH_SWITCHED, site: "R1" },
      }).catch((error: unknown) => log({ kind: "listener-failed", error }))
    }
    return ran
  }

  // Перемикання епохи: кожен рядок уже `stale` (сховища позначили), а
  // видимі вигляди перечитуються з розкидом — рестарт primary перемикає
  // всіх клієнтів одночасно, і миттєве перечитування було б шквалом.
  session.onSwitch(() => {
    for (const o of objects.values()) {
      for (const key of o.rows.keys()) rowViews.touch(o.name, key)
      // Несумісний об'єкт не перечитується (ядро даних «Звірка сумісності й
      // контракт сесії»): його вигляди лишаються в стані `isStale`, а не
      // переходять в `error`. Строк R1 — запит умови шлюзу для таймера.
      if (gate.staleObject(o.name)) continue
      if (scheduled.has(o.name)) continue
      if (!activeViews(writerContext, o.name).some((v) => v.visible)) continue
      scheduled.set(
        o.name,
        now() + Math.floor(Math.random() * limits.revalidateIntervalMs)
      )
      scheduler.request()
    }
  })

  /**
   * Довіра до значень — факт РЯДКА: рядок, який записала лише гідратація
   * (`writtenEpoch` < епохи гідратації), не читався після неї (`client-data.md` «SSR-гідратація», «Довіра — факт рядка»). Вигляд
   * над таким рядком — власним чи `include` — стає видимим після `endHydration`
   * (пізня підписка чи `setVisible(true)`) і читається зараз, поодинці, доки
   * читання, що стартувало після гідратації, не перезапише рядок. ТЧ міряється
   * епохою свого читання (`sectionRead`). До кінця гідратації читання робить
   * `endHydration` разом з усіма.
   */
  let hydrationEpoch = 0
  // Лише для самотесту: вигляди, які знімок тримав сам (дефект
  // `hydrated-row-not-reread` читає тільки їх, як колишній прапор вигляду).
  const heldBySnapshot = new Set<Subset>()

  function overHydratedRows(s: Subset): boolean {
    if (s.form.spec.kind === "section")
      return (
        s.targetState.sectionRead !== undefined &&
        s.targetState.sectionRead < hydrationEpoch
      )
    const stale = (o: ObjectState, keys: Iterable<Key>) => {
      for (const key of keys) {
        const e = o.rows.get(key)
        // `removed` не лишає недовірених значень; слот `hidden` самої гідратації
        // (без значень) лишається: лише читання після неї знімає позначку.
        // Рядок, схований уже після гідратації, недовіреного не покаже: зняти
        // сховання може лише читання, новіше за нього, а воно пише значення.
        // Відповідь забороненої пари значень не пише, тож без цієї умови
        // вимога стояла б без кінця.
        const { hidden } = e?.stale ?? {}
        if (
          e !== undefined &&
          e.removed === undefined &&
          e.writtenEpoch < hydrationEpoch &&
          (hidden === undefined || hidden.epoch < hydrationEpoch)
        )
          return true
      }
      return false
    }
    if (stale(s.form.object, s.owned)) return true
    for (const [name, keys] of s.included)
      if (stale(objectOf(name), keys)) return true
    return false
  }

  // Вигляд став видимим: читається, якщо тримає рядки лише з гідратації чи
  // його склад не підтверджено (`unconfirmedSince`, `client-data.md` «Ціль і вимога») — читання, як
  // на монтуванні; вимогу знімає лише його успіх. `needsRefresh` банера нових
  // рядків лишається за `refresh()`.
  function becameVisible(s: HeldTarget) {
    if (!isResult(s)) readHydrated(s)
    readRequirement(s)
  }

  // Єдине читання результату — його завантаження: системного перечитування за
  // ключами в регістра немає.
  function loadResult(s: ResultView): boolean {
    const before = s.targetState.gen
    registry.load(s, {
      reason: "requirement",
      requirement: "composition-unconfirmed",
      site: "R13",
    })
    return s.targetState.gen !== before
  }

  // Строк результату (інтервал, кінець паузи) ставить ту саму вимогу, що й
  // решта причин, тож читання й далі одне.
  function readDueResults(minAgeMs: number): boolean {
    let read = false
    for (const s of resultViews(registry)) {
      if ((resultTimer(s, minAgeMs) ?? Infinity) > now()) continue
      if (requirementOf(s.targetState, "composition-unconfirmed") === undefined)
        requireConfirmation(s, session.epochs.next())
      if (loadResult(s)) read = true
    }
    return read
  }

  // Строк, якого шлюз зараз не допускає, таймера не ставить, як і в об'єктів.
  const resultTimer = (s: ResultView, minAgeMs?: number) =>
    !timerReads(INTERVAL, keysOf(s.result.register), "R2")
      ? undefined
      : resultDue(writerContext, s, minAgeMs)

  // Знімок виводить `needsRefresh` з вимоги й видимості вкладки (`client-data.md`
  // «Ціль і вимога»): перехід вкладки його змінює й без запису. Ціль без вимоги складу
  // перехід «вхід похідних змінився» пропускає: її похідні від вкладки не
  // залежать.
  function touchRequirements() {
    for (const s of registry.held())
      s.targetState = derivedInputChanged(s.targetState, "tab-hidden")
  }

  // Одна умова з точками осідання (`client-data.md` «Ціль і вимога»): вимога стоїть, вигляд видимий,
  // і її ніхто інший не прочитає — ні читання з епохи вимоги в польоті чи в
  // черзі, ні пауза. Істина — чи послано читання (`lastTickAt`).
  function readRequirement(s: HeldTarget): boolean {
    if (isResult(s))
      return s.alive && requirementPending(s) ? loadResult(s) : false
    if (!s.alive || s.purged || !s.loaded) return false
    // `stale-object`, межу відкинутих і вкладку судить шлюз (R13) в
    // `admitViews` нижче.
    if (!requirementPending(s)) return false
    const why = {
      reason: "requirement",
      requirement: "composition-unconfirmed",
      site: "R13",
    } as const
    const flight = singleFlight(
      writerContext,
      s.form.object,
      admitViews(writerContext, [s], why),
      // Вигляд, який сховали до старту хвоста, вимогу лише тримає: її читає
      // перехід у видимість.
      { visibleOnly: true, why }
    )
    flight.done.catch((error: unknown) =>
      log({ kind: "listener-failed", error })
    )
    return flight.started > 0
  }

  function readHydrated(s: Subset) {
    if (hydration !== "ended") return
    if (defects.has("late-hydrated-not-reread")) return
    // `stale-object` судить шлюз (R14) у `revalidateHydrated`.
    if (!isVisible(s.targetState)) return
    if (defects.has("hydrated-row-not-reread") && !heldBySnapshot.has(s)) return
    if (!overHydratedRows(s)) return
    // Читання, що стартувало після гідратації, уже в польоті (звірка чи `revalidate`):
    // його відповідь зробить рядки довіреними; власне завантаження ловить
    // `revalidateHydrated` (`flight`).
    if (s.targetState.rereadEpochs.some((at) => at >= hydrationEpoch)) return
    revalidateHydrated(writerContext, s, {
      reason: "requirement",
      requirement: "hydration-trust",
      site: "R14",
    }).catch((error: unknown) => log({ kind: "listener-failed", error }))
  }

  // Сесія вичерпала межу відкинутих: кожна відповідь до нової сесії
  // відкидається, тож відкладений строк перемикання епохи був би читанням без
  // шансу й без паузи.
  // Запит скидає `scheduled`: після межі відкинутих жодне відкладене читання
  // не має виконатися (`client-data.md` «Сховища, власність рядка й версія», «Епоха версій»). Наслідок осідання за межею, не
  // допуск: гасить строк R1 і хвилю R4 разом.
  function dropDeferredWhenUnavailable() {
    if (!gate.settledPastBound()) return
    scheduled.clear()
    wave = undefined
  }

  // Чи читає шлюз строк такту зараз (спека ядра §5.3): та сама таблиця допуску, що судить
  // політ, і на прихованій вкладці (колонка «Прихована й невидима» §5.2).
  // Строк, якого шлюз зараз не допускає, таймера не ставить, а такт його не
  // бере; гілки за видом вимоги немає. Ціль строку об'єкта — його ключі:
  // умови шлюзу відповідають для вигляду й ключів однаково, інакше — лише для
  // служби.
  const timerReads = (cause: ReadCause, target: ReadTarget, site: SiteCode) =>
    isPermit(gate.admit(cause, target, site))
  const keysOf = (object: ObjectName): ReadTarget => ({ kind: "keys", object })
  const INTERVAL: ReadCause = { reason: "interval" }
  const RIGHTS_TARGET: ReadTarget = { kind: "service", service: "rights" }
  // Хвиля читає службові частини завжди, а об'єкти — лише сумісні (`joinWave`):
  // її допуск судиться за службовою ціллю.
  const waveReads = () =>
    timerReads(
      { reason: "requirement", requirement: "channel-rejoin" },
      RIGHTS_TARGET,
      "R4"
    )

  // За межею відкинутих такт живе далі: відповіді рядків до нової сесії
  // відкидаються, і їхні строки відмовляє таблиця допуску, а знімок прав
  // читається, бо звуження мусить сховати вже показане.
  function schedulerDue(): number | undefined {
    let due: number | undefined
    const take = (at: number | undefined) => {
      if (at !== undefined && (due === undefined || at < due)) due = at
    }
    dropDeferredWhenUnavailable()
    for (const [name, at] of scheduled)
      if (timerReads(EPOCH_SWITCHED, keysOf(name), "R1")) take(at)
    for (const o of objects.values()) {
      // Строк виглядів несумісного об'єкта — запит шлюзу для таймера.
      if (gate.staleObject(o.name)) continue
      if (!timerReads(INTERVAL, keysOf(o.name), "R2")) continue
      take(nextViewDue(writerContext, o.name))
    }
    for (const s of resultViews(registry)) take(resultTimer(s))
    if (timerReads(RIGHTS_UNCONFIRMED, RIGHTS_TARGET, "S2"))
      take(rightsRequirementDue())
    if (timerReads(INTERVAL, RIGHTS_TARGET, "S2")) take(rightsDueAt(true))
    if (wave !== undefined && !waveHeld() && waveReads()) take(wave.at)
    return due
  }

  // Строк знімка прав (спека ядра §5.7): найраніший зі строку вимоги після `create`
  // кореня й інтервалу знімка; `interval` — лише інтервал (такт судить строк
  // вимоги окремо, з її причиною).
  function rightsDueAt(interval = false): number | undefined {
    const required = interval ? undefined : rightsRequirementDue()
    const state = services.rights.targetState
    // Інтервал (`docs/architecture/client-data.md` «Кеш прав клієнта», «Службові
    // частини звірки»): `rightsAt + I` лише на видимій вкладці, коли частина не
    // летить (інакше прострочений строк давав би такти з таймером 0 мс) і є
    // інтерес (спека ядра §5.8): рядки в сховищі або утримувач `can`.
    // Вкладка — запит шлюзу для таймера.
    const periodic =
      !rightsEnabled ||
      gate.tabHidden() ||
      inFlight(state) ||
      // Строк запису службової цілі — мить останньої відправки частини.
      state.refreshedAt === undefined ||
      (rightsListeners.size === 0 &&
        !losses.watched() &&
        resultViews(registry).length === 0 &&
        ![...objects.values()].some((o) => o.rows.size > 0))
        ? undefined
        : state.refreshedAt + limits.revalidateIntervalMs
    if (required === undefined) return periodic
    return periodic === undefined ? required : Math.min(required, periodic)
  }

  // Читання `rights` у польоті чи заплановане (`docs/architecture/client-data.md` «Кеш прав клієнта», «Факт
  // бюджету»): політ частини стоїть, або стоїть вимога знімка, бюджет повтору
  // якої не вичерпано (`withRetry`: `attempt ≥ MIN_VERSION_RETRIES` без
  // строку). Без підписника й без польоту вимоги немає — читання теж.
  function rightsReading(): boolean {
    const state = services.rights.targetState
    if (inFlight(state)) return true
    const required = requirementOf(state, "rights-unconfirmed")
    return (
      required !== undefined &&
      !(required.attempt >= MIN_VERSION_RETRIES && required.due === undefined)
    )
  }

  // Власний строк вимоги знімка (спека ядра §5.2) не залежить від вкладки, строку
  // відправки й сховища. Політ, що стоїть, дає свій наслідок осіданням
  // (зняття чи повтор), тож строк у польоті лише крутив би таймер 0 мс.
  function rightsRequirementDue(): number | undefined {
    const state = services.rights.targetState
    if (!rightsEnabled || inFlight(state)) return undefined
    return requirementOf(state, "rights-unconfirmed")?.due
  }

  /**
   * Дія користувача «перечитати» з наслідком, одним для всіх виглядів. Читає той
   * самий шлях, що й `refresh()`: вигляд у польоті отримує наступника, `purged`
   * відкривається знову. Наслідок судить запис цілі, а не політ: доказ складу
   * пише лише застосована відповідь, а читання, в якому відмовив шлюз, його не
   * рухає.
   */
  async function reread(specs: readonly ViewSpec[]): Promise<boolean> {
    const views = specs.flatMap((spec) => registry.find(spec) ?? [])
    if (views.length < specs.length) return false
    // Епоха постановки — нова: читання, що вже летить, має теперішню.
    const since = session.epochs.next()
    for (const spec of specs) registry.view(spec).refresh()
    // Спокійні мусять бути всі одночасно: поки один дочитується, його відповідь
    // може забрати доказ іншого (нова версія шапки — нове читання ТЧ, `purge`).
    for (let s = views.find(isBusy); s !== undefined; s = views.find(isBusy))
      await whenIdle(s)
    // `ready` — теперішній стан: `purge` міг забрати вже прочитане, а нове
    // відкриття — збійнути.
    return views.every(
      (s) =>
        s.alive &&
        !s.purged &&
        s.status === "ready" &&
        (s.targetState.okReadEpoch ?? -1) >= since &&
        // Будь-яка вимога, а не лише та, яку читають зараз
        // (`requirementPending`): відкладена паузою чи схованою вкладкою теж не
        // підтверджена.
        s.targetState.requirements.length === 0
    )
  }

  let lastTickAt: number | undefined
  // Один таймер на ядро (`client-data.md` «Стан цілі», «Такт»). Такт — звірка з вікном `0,1 × I`, але без
  // частини `version`: версію каталогу звіряють гідратація, `resume()` і
  // `serverHash` (`client-data.md` «Кеш прав клієнта», «Службові частини звірки»).
  const scheduler = createScheduler({
    now,
    // Запит умови шлюзу для таймера: `core.close` ставить знімок
    // закриття й робить токен недійсним без коду між ними, тож окремої
    // перевірки знімка не треба.
    closed: () => gate.closed(),
    dueAt: schedulerDue,
    tick() {
      const aheadMs = 0.1 * limits.revalidateIntervalMs
      // Такт без цілей `lastTickAt` не рухає (шов приймача).
      let read = false
      for (const o of objects.values()) {
        if (gate.staleObject(o.name)) continue
        // Такт на прихованій вкладці (строк, допущений там) виглядів не бере:
        // їхній інтервал шлюз відкладає.
        if (!timerReads(INTERVAL, keysOf(o.name), "R2")) continue
        if (hasDueViews(writerContext, o.name, aheadMs)) read = true
        // Рядок 18: збійне перше завантаження після паузи — те саме
        // завантаження (M7), без дії користувача.
        for (const s of dueFirstLoads(writerContext, o.name))
          registry.load(s, { reason: "retry", site: "M7" })
      }
      if (runDue()) read = true
      if (wave !== undefined && wave.at <= now() && !waveHeld() && waveReads())
        fireWave()
      // Вимоги — після хвилі, яка їх ставить: той самий хід, той самий пакет.
      for (const s of registry.subsets())
        if (requirementDue(writerContext, s) && readRequirement(s)) read = true
      if (readDueResults(limits.revalidateIntervalMs - aheadMs)) read = true
      if (read) lastTickAt = now()
      // Знімок має власний строк; без видимих виглядів пакет несе лише його.
      // Строк вимоги читає знімок з причиною вимоги, а не інтервалу.
      const requiredAt = rightsRequirementDue()
      const required = requiredAt !== undefined && requiredAt <= now()
      const rightsAt = rightsDueAt(true)
      reconcile(
        { reason: "interval", site: "R2" },
        { aheadMs },
        undefined,
        // Строк знімка бере те саме вікно `0,1 × I`, що й вигляди: інакше
        // `refreshedAt` виду трохи раніший за мить відправки знімка розколов би
        // такт.
        required || (rightsAt !== undefined && rightsAt <= now() + aheadMs)
          ? ["rights"]
          : [],
        required ? RIGHTS_UNCONFIRMED : { reason: "interval" }
      )
      // Останніми: читання всього вигляду, яке щойно пішло, принесе й клітинки.
      for (const s of registry.subsets())
        if (cellsDue(writerContext, s)) catchUp(writerContext, s)
    },
    defects,
  })
  // Кожен `commit` (осідання читання, запис, звільнення, purge) міг змінити
  // набір цілей чи строк: перепланування зливається в одне на мікрозадачу.
  session.onFlush(() => {
    if (!defects.has("scheduler-no-reschedule")) scheduler.request()
  })

  const writerContext: WriterContext = {
    session,
    readRequirement: (s) => readRequirement(s),
    source,
    limits,
    strict: options.strict ?? false,
    log,
    ops,
    objectOf,
    registry,
    rowViews,
    isStale: (object) => staleObjects.has(object),
    objects,
    purges,
    invalidateTail,
    onPurge: (object, target) => receiver?.purged(object, target),
    defects,
    now,
    attempts: attemptLog.attempts,
    hiddenKeys,
    journal: {
      erase: (object, key) => overlay.erase(object, key),
      eraseScope: (object, scope) => overlay.eraseScope(object, scope),
    },
  }

  if (options.signals !== undefined && rightsEnabled) {
    receiver = createReceiver({
      transport: options.signals,
      index,
      writer: writerContext,
      rights: () => rights,
      tabHidden: () => gate.tabHidden(),
      commit: (fn, token) => core.commit(fn, token),
      joinWave,
      // Приймач кличе поза `commit` (колбеки транспорту), тож сповіщення —
      // одразу: вимога поновила бюджет читання прав.
      requireRights: ({ jitter, refreshTokens }) => {
        requireRights(
          jitter ? now() + Math.floor(Math.random() * RIGHTS_JITTER_MS) : now(),
          refreshTokens
        )
        notifyRights()
      },
      requireResults,
      refuse,
      requestVersion: () => core.requestVersion(),
      connectionRefused,
      liveUpdatesChanged: notifyLiveUpdates,
      liveUpdatesStopped: () => {
        liveChanged = true
      },
      signalReads: () => signalReadListener,
    })
    // Кожен `commit` міг змінити активні вигляди чи скоупи їхніх рядків.
    session.onFlush(() => receiver?.touch())
  }

  // ------------------------------------------------------------ версія

  const notifyStaleClient = (object: ObjectName) => {
    try {
      options.onStaleClient?.(object)
    } catch (error) {
      // Збій колбека host-а не ламає ядро й не підміняє результат запису.
      log({ kind: "listener-failed", error })
    }
  }

  // Липка позначка «застарілий» (ядро даних «Звірка сумісності й контракт
  // сесії»): єдиний вхід — і `version`, і відмова `stale-client` частини
  // читання чи запису. Позначка не знімається до перезавантаження: клієнт не
  // може перевірити права несумісного об'єкта, тож закриває його, а не показує.
  // Значення рядків і ТЧ їхніх власників ховає наявний `Writer.hide`; повернути
  // їх може лише читання, а читань об'єкта більше немає (`source` вище). Рядків
  // регістра сховище не тримає, тож ховати за його позначкою нічого.
  const markStale = (scope: Scope, name: ObjectName): boolean => {
    if (staleObjects.has(name)) return false
    staleObjects.add(name)
    dirtyObjects.add(name)
    // Строк перемикання епохи не перечитає несумісний об'єкт: `revalidate` у
    // ньому перевів би вигляди в `error` замість `isStale`.
    scheduled.delete(name)
    // Частини, що вже стоять у черзі збирача й обмежувача, не підуть: їх
    // відмовляє той самий предикат шлюзу на скиданні й на старті задачі.
    // Власник із рядками ТЧ може не мати шапки в сховищі (`disown`).
    if (index.registerByRef.has(name)) registry.clearResults(scope, name)
    const o = objects.get(name)
    if (o !== undefined)
      createWriter(writerContext, scope).hide(name, [
        ...new Set([...o.rows.keys(), ...o.sections.owners()]),
      ])
    return true
  }

  // Позначки за відповіддю `version`: ціль каталогу (об'єкт чи регістр), якої
  // сервер не знає, чи з іншим хешем, — застаріла; збіг хеша позначку НЕ знімає.
  function applyVersion(version: VersionValue) {
    const token = session.token()
    const turned: ObjectName[] = []
    session.commit(
      (scope) => {
        try {
          for (const target of index.targetById.values()) {
            const hashes = version[target.section]
            // Значення без розділу про його цілі нічого не каже.
            if (hashes === undefined) continue
            const stale = hashes[target.id] !== target.versionHash
            if (stale && markStale(scope, target.name)) turned.push(target.name)
            else if (
              !stale &&
              defects.has("stale-mark-lifts") &&
              staleObjects.delete(target.name)
            )
              dirtyObjects.add(target.name)
          }
        } finally {
          ops.sweep(scope)
        }
      },
      token,
      "version"
    )
    // Колбек — після commit: host не бачить напівзастосованого стану.
    for (const object of turned) notifyStaleClient(object)
  }

  // Осідання службового польоту: той самий прохід осідання, що й у
  // видів, і той самий шов кроку 7 (`settleTarget` за видом цілі) — запис
  // служби змінює лише перехід «політ осів». Відповідь частин уже застосована
  // збирачем синхронно (бар'єр відповіді `createBatcher`, драбина `acceptRights`), тож кроки 4–5
  // лише несуть наслідок, який вона дала.
  interface ServiceEntry extends SettleEntry {
    readonly outcome: SettleOutcome
  }
  function settleService(
    part: ServicePart,
    flight: Flight,
    outcome: SettleOutcome
  ) {
    const target = services[part]
    settlePass<ServiceEntry>(
      session,
      [
        {
          flight,
          outcome,
          ...(outcome === "failed" ? { failure: { error: undefined } } : {}),
        },
      ],
      {
        token: session.token(),
        what: `service ${part}`,
        // Відповідь уже застосована збирачем і драбиною прав: прохід лише
        // осаджує запис і порожнього `commit` (зайвого flush) не відкриває.
        writeless: true,
        // Закрита сесія нічого не осаджує й пізньої відповіді не журналить.
        quiet: (entry) => entry.outcome === "closed",
        gate: (entry) =>
          entry.outcome === "discarded-by-epoch" ? "discard" : "apply",
        settleTarget: (settled, result, _evidence, failure) => {
          settleTarget(target, settled, result, failure, {
            settledAt: now(),
          })
        },
      }
    )
    // Остання спроба осіла: місце польоту стоїть до кінця ланцюга, але
    // відповіді вже не несе.
    target.targetState = slotChanged(target.targetState, { kind: "answered" })
  }

  // Один запит `version` за раз і не більше одного хвоста: частина, що ще
  // стоїть у черзі збирача, зливає виклики (вона вийде з наступним пакетом),
  // під час польоту — один хвіст (черга запису службової цілі).
  function startVersion(permit: Permit) {
    services.version.targetState = startFlight(services.version.targetState, {
      kind: "service",
      cause: VERSION_UNCONFIRMED,
    })
    const token = session.token()
    const flight = permit.flight({ kind: "service" })
    source
      .read([{ type: "version" }], flight)
      .then(
        ({ items }) => {
          // Значення застосував збирач синхронно з відповіддю (бар'єр відповіді `createBatcher`).
          settleService(
            "version",
            flight,
            items[0]?.ok === true ? "applied" : "failed"
          )
        },
        (error: unknown) => {
          if (token.valid) log({ kind: "listener-failed", error })
          settleService("version", flight, "failed")
        }
      )
      .finally(() => {
        const tail = services.version.targetState.trailing
        services.version.targetState = slotChanged(
          services.version.targetState,
          { kind: "freed", alive: true }
        )
        releaseWave()
        if (tail === undefined) return
        core.requestVersion()
      })
  }

  // Вимога «знімок не підтверджено» службовій цілі (спека ядра §5.2): одне місце
  // постановки для осідання кореня, сигналу прав і відмови каналу прав.
  // Епоха постановки — нова: частина `rights`, відправлена до неї, вимоги не
  // знімає (§5.2 «допущеної не раніше `e`»). Таймера вимога не має: її строк
  // читає планувальник. Вимога закритої сесії (утримувач `can`
  // після закриття) нічого не читає: її читання й таймер відмовляє шлюз.
  // `since` — епоха допуску польоту, що вже летить, коли його успіх має
  // зняти вимогу, а збій — лишити її з паузою повтору.
  function requireRights(
    due: number,
    refreshTokens = false,
    since = session.epochs.next()
  ) {
    if (!rightsEnabled) return
    services.rights.targetState = addRequirement(services.rights.targetState, {
      kind: "rights-unconfirmed",
      since,
      due,
      attempt: 0,
      ...(refreshTokens ? { refreshTokens: true as const } : {}),
    })
    scheduler.request()
  }

  // Перший інтерес без знімка — вимога «знімка немає» (спека ядра §5.8).
  // Вимога, що стоїть, його вже дасть. Читання в польоті — теж, якщо
  // осяде успіхом: вимога бере епоху його допуску, тож успіх її знімає
  // без другого читання, а збій лишає з паузою повтору.
  function askFirstSnapshot(): boolean {
    const state = services.rights.targetState
    if (
      rights !== undefined ||
      requirementOf(state, "rights-unconfirmed") !== undefined
    )
      return false
    requireRights(
      now(),
      false,
      (inFlight(state) ? rightsFlight?.epoch : undefined) ??
        session.epochs.next()
    )
    return true
  }

  /** Кінець читання першого знімка; знімок є чи читати нікому — одразу. */
  function firstSnapshot(): Promise<void> {
    if (!rightsEnabled || rights !== undefined) return Promise.resolve()
    // Політ, що стоїть, уже дасть знімок (його міг додати й перший пакет
    // сторінки, S3): другий виклик поставив би за ним зайвий хвіст.
    if (!inFlight(services.rights.targetState))
      requestRightsFor(RIGHTS_UNCONFIRMED)
    // Шлюз відмовив (закрита сесія): читання немає, чекати нічого.
    if (!inFlight(services.rights.targetState)) return Promise.resolve()
    return new Promise((resolve) => rightsWaiters.push(resolve))
  }

  // `cause` — чому знімок потрібен: вимога чи строк такту (рядок S2).
  function requestRightsFor(cause: ReadCause) {
    if (!rightsEnabled) return
    // `closed` судить шлюз до `promised` (польоту й хвоста), як на `main`.
    const admitted = source.admit(
      cause,
      { kind: "service", service: "rights" },
      "S2"
    )
    if (!isPermit(admitted)) return
    if (!inFlight(services.rights.targetState)) {
      // Старт польоту, що виконує вимогу з позначкою сигналу користувача,
      // поновлює токени каналів раз (ядро даних «Кеш прав клієнта» «Свіжість»):
      // межа частоти — single-flight і джитер вимоги; політ, що вже летів,
      // позначки не бере.
      const marked =
        requirementOf(services.rights.targetState, "rights-unconfirmed")
          ?.refreshTokens === true
      services.rights.targetState = takeRefresh(services.rights.targetState)
      if (marked) receiver?.refreshTokens()
      // Збій частини вже в журналі (`rights-failed`) — повтору немає (спека
      // ядра §5.14, рядок 6), крім вимоги після `create` кореня: її повтор —
      // строк вимоги (§5.2).
      source
        .read([{ type: "rights" }], admitted.flight({ kind: "service" }))
        .catch(() => {})
    } else if (!batcher.hasQueuedRights())
      // Зайняте місце польоту зливає запит у чергу з причиною першого.
      services.rights.targetState = startFlight(services.rights.targetState, {
        kind: "service",
        cause,
      })
  }

  // Звірка (`client-data.md` «Швидкодія», «Частота»): версія каталогу й перечитування видимих виглядів живих
  // об'єктів. Усе синхронно, без `await` між об'єктами, тож збирач пакета
  // читань зливає їх в один запит. Її кличуть `endHydration` і `resume`.
  function reconcile(
    why: ReadWhy,
    reconcileOptions: { minAgeMs?: number; aheadMs?: number } = {},
    snapshotViews?: ReadonlySet<Subset>,
    // Склад службових частин (`docs/architecture/client-data.md` «Кеш прав
    // клієнта», «Службові частини звірки»): `endHydration` і `resume()` шлють
    // `version` і `rights`, такт — `rights`, коли настав строк знімка.
    services: readonly ServicePart[] = ["version", "rights"],
    rightsCause: ReadCause = RIGHTS_UNCONFIRMED
  ) {
    if (services.includes("version")) core.requestVersion()
    if (services.includes("rights")) requestRightsFor(rightsCause)
    for (const o of objects.values()) {
      // Несумісний об'єкт не читається (ядро даних «Звірка сумісності й
      // контракт сесії»): шлюз відмовляє кожному його вигляду в `revalidate`
      // (R2, R5, R6), тож вигляди лишаються `isStale`, а не переходять в
      // `error`.
      if (
        !activeViews(writerContext, o.name).some((v) => v.visible) &&
        !(snapshotViews !== undefined && holdsAny(o, snapshotViews))
      )
        continue
      revalidate(writerContext, o.name, {
        visibleOnly: true,
        why,
        ...(snapshotViews === undefined ? {} : { alsoViews: snapshotViews }),
        ...reconcileOptions,
      }).catch((error: unknown) => log({ kind: "listener-failed", error }))
    }
  }

  const holdsAny = (o: ObjectState, views: ReadonlySet<Subset>) =>
    [...views].some((s) => s.form.object === o)

  const perform = createPerform({
    // `overlay` оголошено нижче: до першого виклику `perform` воно вже є.
    get overlay() {
      return overlay
    },
    object: (name) => objects.get(name),
    epoch: () => session.versions.current(),
  })

  const core: CoreSession = {
    subject: options.subject,
    freshness: {
      lastTickAt: () => lastTickAt,
    },
    signal: session.signal,
    view: (spec) => registry.view(spec),
    result: (spec) => registry.result(spec),
    rightsLosses: {
      lost: losses.lost,
      subscribe(listener) {
        const unsubscribe = losses.subscribe(listener)
        // Слухач — новий інтерес до знімка прав: без знімка він його просить, а
        // далі дістає строк інтервалу.
        askFirstSnapshot()
        scheduler.request()
        return unsubscribe
      },
    },
    reread,
    preload: registry.preload,
    residencyOf(object, orderBy) {
      const { entry } = objectOf(object)
      const residency = options.residency?.get(entry.id) ?? "window"
      return listKind(index, entry, residency, orderBy)
    },
    token: () => session.token(),
    movedSince(object, at, start) {
      const { verdict } = session
      const isRow = "key" in at
      const entry = isRow ? objects.get(object)?.rows.get(at.key) : undefined
      // Вилучений рядок і рядок, що переїхав у заборонену чи поховану пару,
      // сховище позначає лише в самому записі: в епохах ключа їх не видно. Чи
      // новіша позначка за запит, каже вердикт.
      if (entry !== undefined) {
        const lifted = verdict.lifts(entry, start)
        if (entry.removed !== undefined && !lifted.removed) return true
        if (entry.stale.hidden !== undefined && !lifted.hidden) return true
      }
      return verdict
        .marks(
          object,
          // Ключа нового запису ще ніхто не знає: судить лише його пара.
          isRow ? at.key : "",
          entry,
          // Пари рядка, якого сховище не тримає, не знає ніхто: краще спитати
          // зайвий раз, ніж показати вміст похованого скоупу.
          isRow ? (entry === undefined ? "unknown" : undefined) : at.scope,
          start
        )
        .some(({ kind }) => kind !== "denied")
    },
    readEpoch: () => session.epochs.now(),
    commit(fn, token) {
      return session.commit(
        (scope) => {
          try {
            fn(createWriter(writerContext, scope))
          } finally {
            // Збій fn посеред запису не лишає рядка без власника.
            ops.sweep(scope)
          }
        },
        token,
        "writer"
      )
    },
    requestVersion() {
      // `closed` судить шлюз до `promised` (польоту й хвоста), як на `main`.
      const admitted = source.admit(
        VERSION_UNCONFIRMED,
        { kind: "service", service: "version" },
        "S1"
      )
      if (!isPermit(admitted)) return
      if (!inFlight(services.version.targetState)) startVersion(admitted)
      else if (!batcher.hasQueuedVersion())
        services.version.targetState = startFlight(
          services.version.targetState,
          { kind: "service", cause: VERSION_UNCONFIRMED }
        )
    },
    requestRights: () => requestRightsFor(RIGHTS_UNCONFIRMED),
    preloadRights: firstSnapshot,
    rights: () => rights,
    serverHash(hash, parts) {
      const changed = lastHash !== undefined && hash !== lastHash
      lastHash = hash
      // Знімок прав слідує за `version` (ядро даних «Кеш прав клієнта»
      // «Свіжість»): одна мікрозадача — один запит, а відповідь з частиною
      // `version` нового запиту не запускає нічого (ядро даних «Звірка
      // сумісності й контракт сесії»), тож два хеші, що чергуються, не дають
      // пінг-понгу. Знімок відповіді з частиною `rights` уже від нового
      // сервера: другий запит `rights` за ним (хвіст частини в польоті) був би
      // зайвим.
      if (changed && !parts.version) {
        core.requestVersion()
        if (!parts.rights) core.requestRights()
      }
    },
    staleClient(object) {
      if (!index.targetByName.has(object) || gate.closed()) return
      const token = session.token()
      let turned = false
      session.commit(
        (scope) => {
          try {
            turned = markStale(scope, object)
          } finally {
            ops.sweep(scope)
          }
        },
        token,
        "stale-client"
      )
      if (!turned) return
      notifyStaleClient(object)
      core.requestVersion()
    },
    dehydrate() {
      // Запит умови шлюзу: знімок закриття ставить `core.close`
      // разом із недійсним токеном.
      if (gate.closed())
        throw new DataError(
          "data.dehydrate-closed",
          what`dehydrate: the core is closed`
        )
      // SSR-рантайм нічого не пише: знімок після запису — помилка host-а, а
      // журнал мутацій у знімок не переходить.
      if (overlay.size() > 0)
        throw new DataError(
          "data.dehydrate-after-write",
          what`dehydrate: the journal of mutations is not empty`
        )
      // Знімок прав, з яким сервер рендерив (`client-data.md` «SSR-гідратація»): `useCan` у HTML і в
      // першому кадрі клієнта судить той самий.
      const snapshot = dehydrate(ssr)
      return rights === undefined
        ? snapshot
        : {
            ...snapshot,
            rights: {
              rightsVersion: rights.rightsVersion,
              snapshot: rights.snapshot,
            },
          }
    },
    hydrate(snapshot) {
      if (gate.closed()) return
      if (hydration !== "none" || [...registry.held()].length > 0)
        throw new DataError(
          "data.hydrate-not-fresh",
          what`hydrate: the core is hydrated or already holds views`
        )
      const parsed = parseSnapshot(ssr, snapshot)
      // Без `rightsSnapshot` у каталозі ядро прав не читає й не застосовує:
      // частину прав знімка воно лише перевіряє на форму.
      const parsedRights = parseRightsPart(snapshot.rights)
      const sent = rightsEnabled ? parsedRights : undefined
      // Знімок прав іншого користувача, ніж той, що ядро вже тримає
      // (`docs/architecture/client-data.md` «SSR-гідратація»), —
      // відмова всього знімка: ні даних, ні прав.
      if (
        sent !== undefined &&
        rights !== undefined &&
        rights.snapshot.userId !== null &&
        sent.snapshot.userId !== null &&
        rights.snapshot.userId !== sent.snapshot.userId
      )
        throw new DataError(
          "data.snapshot-subject-mismatch",
          what`hydrate: the rights snapshot names another user than the core holds`
        )
      hydration = "hydrated"
      // Гідратоване ядро вважає читання прав запланованим (`docs/architecture/client-data.md` «Кеш прав клієнта»):
      // сповіщення — на flush `commit` гідратації.
      rightsChanged = true
      // Знімок рендера — перший знімок сесії клієнта, якщо свого ще
      // немає: свій того самого користувача новіший і лишається.
      if (sent !== undefined && rights === undefined) hydrateRights(sent)
      session.commit(
        (scope) => {
          try {
            // Свій знімок прав іншої версії: залишок, порахований за правами
            // рендера, показувати не можна, а втрати, що його прибрала б, уже
            // не буде.
            applySnapshot(
              ssr,
              scope,
              rights === undefined ||
                rights.rightsVersion === sent?.rightsVersion
                ? parsed
                : { ...parsed, results: [] }
            )
          } finally {
            // Слот, якого не взяв жоден вигляд, не лишається без власника.
            ops.sweep(scope)
          }
        },
        session.token(),
        "hydrate"
      )
      // Свіжіша за епоху записаних рядків: читання, що стартувало після
      // гідратації, має епоху не нижчу й пише рядки вже «довіреними».
      hydrationEpoch = session.epochs.next()
      if (defects.has("hydrated-row-not-reread"))
        for (const s of registry.subsets()) heldBySnapshot.add(s)
    },
    endHydration() {
      if (hydration !== "hydrated") return
      hydration = "ended"
      // `closed` звірки й службових частин судить шлюз; таймери звільнення,
      // які поставив би реєстр у вікні закриття, знімає його `close()`.
      // Вигляди знімка — те, що показав SSR: звірка читає їх усі, зокрема ті,
      // на які ще ніхто не підписався, одним пакетом з `version`. Вигляд, на
      // який ніхто не підпишеться, звільняється як і раніше: читання
      // утримання не продовжує.
      const fromSnapshot = new Set(
        [...registry.subsets()].filter((s) => s.hydrated)
      )
      // Результат зі знімка не читало ще жодне завантаження: рядка в сховищі
      // він не має, тож довіру міряє його вимога. Читає її звірка, як і решту
      // виглядів знімка: екран на межі Suspense підписується вже після неї.
      const results = resultViews(registry).filter(
        ({ settled, targetState }) => settled && targetState.gen === 0
      )
      session.commit(
        () => {
          for (const s of results) requireConfirmation(s, session.epochs.next())
        },
        session.token(),
        "hydration"
      )
      registry.endHydration()
      // Читання прав, заплановане гідратацією, — з новим бюджетом (`docs/architecture/client-data.md` «Кеш прав клієнта»):
      // вимога, що стоїть, поновлюється до звірки,
      // тож збій її частини `rights` лишає вимогу з паузою повтору, а не
      // вичерпаний бюджет і суд бази.
      if (
        requirementOf(services.rights.targetState, "rights-unconfirmed") !==
        undefined
      )
        requireRights(now())
      if (defects.has("hydrate-without-revalidate")) core.requestVersion()
      // Дефекти самотесту дають колишню звірку лише видимих: без них довіра до
      // рядків знімка тримається на пізньому читанні, яке вони вимикають.
      else if (
        defects.has("late-hydrated-not-reread") ||
        defects.has("hydrated-row-not-reread")
      )
        reconcile(HYDRATION_TRUST)
      else reconcile(HYDRATION_TRUST, {}, fromSnapshot)
      for (const s of results) registry.load(s, HYDRATION_TRUST)
      // Кінець гідратації знімає «читання заплановане гідратацією»: далі
      // відповідь судить власний політ звірки (його старт уже сповістив) чи
      // вимога знімка; без них — суд бази.
      notifyRights()
    },
    // Публічна ознака — запит шлюзу.
    get visible() {
      return !gate.tabHidden()
    },
    stopSignals: () => receiver?.stop(),
    suspend() {
      visible = false
      touchRequirements()
      scheduler.suspend()
    },
    resume() {
      visible = true
      touchRequirements()
      scheduler.request()
      // `closed` строків, хвилі, вимог і звірки судить шлюз (спека ядра §5.3).
      // Строк перемикання епохи, що настав на прихованій вкладці, береться
      // незалежно від `minAgeMs`: рядки вже `stale`, а свіжість тут не міра.
      runDue()
      // Хвиля, що чекала на прихованій вкладці, іде перед вимогами: вона їх
      // ставить, а читає такт замовленого вище перепланування. Вікно `REJOIN_JITTER_MS` після попередньої хвилі тут не
      // діє: воно береже від шквалу подій, а `resume()` — одна подія вкладки.
      fireWave()
      // Вимога прибраного на прихованій вкладці результату: за межею відкинутих
      // такт її не бере, і вигляд лишився б у `loading`.
      for (const s of resultViews(registry)) readRequirement(s)
      // Злиття: подвійний сигнал повернення (focus + visibilitychange) — одна
      // звірка; відлік іде від останнього прийнятого, а не від кожного виклику.
      const at = now()
      if (lastResumeAt !== undefined && at - lastResumeAt < RESUME_COALESCE_MS)
        return
      lastResumeAt = at
      reconcile(
        { reason: "interval", site: "R6" },
        { minAgeMs: limits.resumeMinIntervalMs }
      )
      readDueResults(limits.resumeMinIntervalMs)
    },
    update: (object, key, values, updateOptions) =>
      overlay.update(object, key, values, updateOptions),
    create: (object, values, createOptions) =>
      overlay.create(object, values, createOptions),
    markDeletion: (object, key, mark, markOptions) =>
      overlay.markDeletion(object, key, mark, markOptions),
    perform: perform as CoreSession["perform"],
    writeRecords: (register, operations) =>
      registerWrites.write(register, operations),
    defaults: (object) =>
      defaultsOf(objectOf(object).entry, rights?.snapshot.userId ?? null),
    activeViews: (object) => activeViews(writerContext, object),
    setVisible(spec, visible) {
      setVisible(writerContext, spec, visible)
      scheduler.request()
      if (!visible) return
      const s = registry.find(spec)
      if (s !== undefined) becameVisible(s)
    },
    revalidate: (object, revalidateOptions) =>
      revalidate(writerContext, object, {
        ...revalidateOptions,
        why: { reason: "user", site: "R7" },
      }),
    close(reason) {
      if (closed !== undefined) return
      closed = purgedSnapshot(reason)
      try {
        // Одна пачка: кожен підписаний вигляд отримує знімок `purged`.
        session.close(reason, (scope: Scope) => scope.assert())
      } catch (error) {
        closed = undefined
        throw error
      }
      // Черга обмежувача: жодного запиту після закриття.
      source.close()
      overlay.close(reason)
      registerWrites.close(reason)
      // Закрите ядро відповідає `unknown`: знімок цього користувача вже не
      // діє, і прочитане за ним теж: сесія могла змінити користувача.
      const loss = { registers: "all", since: Infinity } as const
      losses.record(loss)
      losses.notify(loss)
      notifyRights()
      // Приймач, спинений хуком закриття, стоїть уже після останнього flush.
      if (liveChanged) notifyLiveUpdates()
    },
    writable(object, key, field) {
      // Лише факти рядка й об'єкта: їхня зміна будить кожен вигляд ключа.
      // Відповідь за станом чужого вигляду картка не почула б (#1609).
      if (staleObjects.has(object)) return "stale-client"
      const o = objectOf(object)
      const e = o.rows.get(key)
      const row = rowViews.get(object, key, e, o.lazyFields)
      if (e === undefined || row === undefined) return "stale-row"
      // Причини — з фактів запису сховища, а не з варіанта показу: рядок
      // `hidden` не несе `stale`, а застарілий схований рядок — `stale-row`.
      if (e.removed !== undefined) return "removed"
      if (rowOutdated(e)) return "stale-row"
      if (e.stale.hidden !== undefined || row.state === "hidden")
        return "hidden"
      if (row.state === "removed") return "removed"
      if (
        field === undefined
          ? row.staleFields.length > 0
          : row.staleFields.includes(field) ||
            // Ще не прочитане: людина бачить порожнє місце, а не значення.
            (o.lazyFields.includes(field) && !Object.hasOwn(row.values, field))
      )
        return "stale-field"
      // Прислане, але невідоме каталогу значення показати нема як: правка
      // затерла б те, чого людина не бачила. Лише це поле, не рядок.
      if (field !== undefined && isUnknownValue(row.values, field))
        return "stale-client"
      return "ok"
    },
    can(action, object, canOptions = {}, planned) {
      const report = options.reportLabels?.get(object)
      const target = index.targetByName.get(object)
      const judge = () => {
        if (report !== undefined)
          return judgeRows(rights?.snapshot, action, { kindLabel: report })
        if (target?.section === "registers") {
          // Без ядра запису дії немає ні в кого, хоч би що казали рядки.
          if (
            action === "write" &&
            index.registerByRef.get(object)?.kernelHash === undefined
          )
            return false
          // Решту дій, `append` теж, клієнт за рядками не судить.
          return action === "read" || action === "write"
            ? judgeRows(
                rights?.snapshot,
                action,
                target,
                canOptions.scope,
                inRootWindow
              )
            : "server"
        }
        // Виняток R (`client-data.md` «Сховища, власність рядка й версія», «Виняток `create` кореня») — той самий реєстр, що й бар'єр; лише
        // для скоупленого: нескоуплений скоуп не читає (`CanOptions.scope`).
        return judgeCan(
          rights?.snapshot,
          action,
          objectOf(object).entry,
          canOptions,
          inRootWindow
        )
      }
      const judged = judge()
      if (judged !== "snapshot")
        return judged === "server"
          ? { answer: "unknown", cause: "server" }
          : { answer: judged }
      return {
        answer: "unknown",
        cause: "snapshot",
        catalogRights: rightsEnabled,
        // Читання заплановане гідратацією (`docs/architecture/client-data.md` «Кеш прав клієнта»):
        // клієнт після `endHydration` гарантовано просить `rights` (`reconcile`).
        // Підписка хука ставить вимогу лише коли її ще немає: вимога з
        // вичерпаним бюджетом лишається й дає суд бази вже в першому кадрі.
        reading:
          planned === "hydration" ||
          hydration === "hydrated" ||
          rightsReading() ||
          (planned === "subscription" &&
            requirementOf(services.rights.targetState, "rights-unconfirmed") ===
              undefined),
      }
    },
    onRightsChange(listener) {
      // Кожна підписка — окремий утримувач, навіть з тим самим слухачем.
      const held = () => listener()
      rightsListeners.add(held)
      if (rightsListeners.size === 1 && askFirstSnapshot()) {
        // Підписка — поза `commit`: читання заплановане, відповідь класу
        // «вирішить знімок» тепер чекає й для самого нового слухача.
        notifyRights()
      }
      scheduler.request()
      return () => {
        if (rightsListeners.delete(held)) scheduler.request()
      }
    },
    get liveUpdatesLost() {
      return receiver?.liveUpdatesLost ?? false
    },
    onLiveUpdatesChange(listener) {
      // Як у `onRightsChange`: кожна підписка — окремий утримувач.
      const held = () => listener()
      liveListeners.add(held)
      return () => {
        liveListeners.delete(held)
      }
    },
  }

  const overlay = createOverlay({
    timezone: options.timezone,
    session,
    source,
    index,
    objectOf,
    rowViews,
    commit: core.commit,
    isStale: (object) => staleObjects.has(object),
    staleClient: (object) => core.staleClient(object),
    // Строк — зараз: осідання кореня читає знімок одразу (`readRights`).
    // Осідання кореня йде всередині `commit`: сповіщення — на його flush.
    requireRights: () => {
      requireRights(now())
      rightsChanged = true
    },
    readRights: () => requestRightsFor(RIGHTS_UNCONFIRMED),
    exceptRoot(scope) {
      if (!rightsEnabled) return
      rootExceptions.set(scope, session.epochs.next())
      rightsChanged = true
    },
    writerOf: (scope) => createWriter(writerContext, scope),
    reread(object, key, rereadOptions) {
      rereadKey(writerContext, object, key, rereadOptions).catch(
        (error: unknown) => log({ kind: "listener-failed", error })
      )
    },
    log,
    journalMax: limits.journalMax,
    defects,
  })

  const registerWrites = createRegisterWrites({
    source,
    entryOf: (register) => index.registerByRef.get(register),
    closed: () =>
      session.token().valid ? undefined : (session.closed ?? "disposed"),
    isStale: (register) => staleObjects.has(register),
    staleClient: (register) => core.staleClient(register),
    // Епоха постановки — нова: читання, що вже летить, могло стартувати до
    // запису, тож вимоги не зніме. Читає одразу, а не такт: до `settled` кожен
    // видимий вигляд мусить уже чекати нової відповіді.
    reread(register) {
      requireResults(new Set([register]), session.epochs.next())
      for (const s of resultsOf(registry, register)) readRequirement(s)
    },
    log,
  })

  // ------------------------------------------------------------ діагностика sync()

  // Рішення беруться з того місця, де їх приймає `main`: вимогу складу судить
  // `requirementHold` (`requirementPending`), строки — вибір цілей таймерів
  // (`viewDue`, `revalidateTargets` з `visibleOnly`, `rightsDueAt`). Власні
  // таблиці — лише там, де одного місця в `main` немає: хвиля приєднання
  // (`fireWave`: такт на прихованій вкладці не йде, читає лише видимі
  // вигляди) і довіра після гідратації (`readHydrated` читає лише видимий).
  const VISIBILITY_GATED: ReadonlySet<RequirementKind> = new Set([
    "channel-rejoin",
    "hydration-trust",
  ])

  const causeOf = (why: ReadWhy): ReadCause => {
    const { site, ...cause } = why
    void site
    return cause
  }
  const earliest = (...ats: (number | undefined)[]): number | undefined => {
    let due: number | undefined
    for (const at of ats)
      if (at !== undefined && !(due !== undefined && due <= at)) due = at
    return due
  }
  // Обіцяно: кожну вимогу виконає політ, що летить (не сторінка: вона
  // підтверджує лише себе) зі стартом не раніше її епохи, чи черга — вона
  // стартує після осідання поточного. Вимогу без епохи обіцяє лише черга:
  // про політ у польоті не відомо, чи стартував він не раніше за неї (спека ядра §5.3).
  const promised = (
    requirements: readonly SyncRequirement[],
    flights: readonly SyncFlight[],
    queued: readonly SyncQueued[]
  ) =>
    requirements.every(({ epoch }) => {
      if (queued.length > 0) return true
      if (epoch === undefined) return false
      return flights.some(
        (f) => f.kind !== "page" && f.epoch !== undefined && f.epoch >= epoch
      )
    })
  const withOptional = <T extends object>(
    base: T,
    fields: {
      proof?: number | undefined
      due?: number | undefined
      dueCause?: DueCause | undefined
    }
  ) => ({
    ...base,
    ...(fields.proof === undefined ? {} : { proof: fields.proof }),
    ...(fields.due === undefined ? {} : { due: fields.due }),
    ...(fields.dueCause === undefined ? {} : { dueCause: fields.dueCause }),
  })

  // Обіцянку чи умову судить кожна вимога окремо (спека ядра §5.3, ядро даних «Діагностика
  // й оракули»): політ, що обіцяє одну, нічого не каже про пізнішу. Ціль має
  // умову, лише коли її має кожна вимога; `promised` — лише коли всі обіцяні.
  const deferralOf = (
    conditions: readonly (SyncDeferral | undefined)[]
  ): SyncDeferral | undefined =>
    conditions.some((c) => c === undefined)
      ? undefined
      : (conditions.find((c) => c !== "promised") ?? "promised")

  // Найраніший таймер `main`, що читає вигляд: такт (`viewDue`, з паузою
  // відкинутих), строк об'єкта (`revalidate` з `visibleOnly`)
  // й хвиля (вимога, строк якої — «зараз»). На прихованій вкладці планувальник не спрацьовує.
  function timerDue(s: HeldTarget): number | undefined {
    if (isResult(s)) return resultTimer(s)
    const object = s.form.object.name
    if (!gate.timersRead(object)) return undefined
    const byTick = revalidateTargets(writerContext, object, {
      visibleOnly: true,
    }).includes(s)
    return earliest(
      viewDue(writerContext, s),
      byTick ? scheduled.get(object) : undefined,
      // Вимога, яку поставить хвиля, чекає кінця паузи: його вже дає `viewDue`.
      byTick &&
        wave?.objects.has(object) === true &&
        !waveHeld() &&
        !inPause(s.targetState)
        ? wave.at
        : undefined
    )
  }

  // Кінець паузи завантаження, чий політ ще стоїть: таймери такий вигляд не
  // беруть. Пауза перечитування — звичайний строк (`viewDue`).
  const loadRetryAt = ({ targetState }: HeldTarget) =>
    targetState.flight === undefined ? undefined : targetState.retryAt

  function syncState(): SyncState[] {
    const out: SyncState[] = []
    const record = (
      base: Omit<SyncState, "deferral" | "refusal">,
      refusal: SyncRefusal | undefined,
      deferral: () => SyncDeferral | undefined
    ) => {
      if (refusal !== undefined) return out.push({ ...base, refusal })
      const deferred = base.requirements.length > 0 ? deferral() : undefined
      out.push(deferred === undefined ? base : { ...base, deferral: deferred })
    }

    for (const s of registry.held()) {
      if (!s.alive) continue
      const object = targetName(s)
      const state = s.targetState
      const requirements: SyncRequirement[] = []
      const composition = requirementOf(state, "composition-unconfirmed")
      if (composition !== undefined)
        requirements.push({
          kind: "composition-unconfirmed",
          epoch: composition.since,
        })
      if (wave?.objects.has(object) === true)
        requirements.push({ kind: "channel-rejoin" })
      if (hydration !== "none" && !isResult(s) && overHydratedRows(s))
        requirements.push({ kind: "hydration-trust", epoch: hydrationEpoch })
      // Вимога лишається з ціллю, що її тримає `purge` (рядок 20): читати
      // `purged` ціль не можна, але вимога йде з нею, коли її відпущено.
      if (requirementOf(state, "target-behind-header") !== undefined)
        requirements.push({ kind: "target-behind-header" })
      if (requirementOf(state, "owner-header") !== undefined)
        requirements.push({ kind: "owner-header" })
      const flights: SyncFlight[] = []
      // У паузі повтору відкинутого завантаження читання немає: це строк, а не
      // політ.
      if (state.flight !== undefined && state.retryAt === undefined)
        flights.push({
          kind: "load",
          ...(state.flightEpoch === undefined
            ? {}
            : { epoch: state.flightEpoch }),
          ...(state.flightCause === undefined
            ? {}
            : { cause: state.flightCause }),
        })
      for (const epoch of state.rereadEpochs)
        flights.push({ kind: "reread", epoch })
      if (!isResult(s))
        for (let n = 0; n < s.paging.size; n++) flights.push({ kind: "page" })
      const queued: SyncQueued[] = []
      if (state.trailing !== undefined)
        queued.push({ kind: "load", cause: state.trailing })
      const tail = isResult(s) ? undefined : tailCause(s)
      if (state.rereadTail !== undefined)
        queued.push(
          tail === undefined
            ? { kind: "reread" }
            : { kind: "reread", cause: causeOf(tail) }
        )
      // Вигляд ТЧ без підписника не читається за будь-якого `setVisible` (спека ядра §5.3).
      const readable =
        isVisible(state) &&
        (isResult(s) || s.form.spec.kind !== "section" || state.subscribers > 0)
      const inRetry = state.flight === undefined && state.retryAt !== undefined
      // Вимогу складу судить те саме місце, що й `main` (`requirementPending`),
      // а вкладку — шлюз, у тому самому порядку: спершу «вимоги
      // немає», тоді вкладка, тоді решта.
      const hold = requirementHold(s)
      const conditionOf = (r: SyncRequirement): SyncDeferral | undefined => {
        if (r.kind === "composition-unconfirmed")
          return hold === "absent"
            ? undefined
            : gate.tabHidden()
              ? "tab-hidden"
              : hold
        // До `endHydration` довіру після гідратації не читає ніхто: її
        // читання — сам виклик (умова `hydrating`, рішення архітекторки).
        if (r.kind === "hydration-trust" && hydration === "hydrated")
          return "hydrating"
        // Умову вкладки дає колонка «Прихована й невидима» шлюзу, а не окремий
        // перелік: що шлюз відкладає, те `sync()` і показує.
        if (gate.tabHidden() && (HIDDEN_TAB[r.kind] === "defer" || inRetry))
          return "tab-hidden"
        if (!readable && VISIBILITY_GATED.has(r.kind)) return "target-invisible"
        if (promised([r], flights, queued)) return "promised"
        if (r.kind === "channel-rejoin" && waveHeld())
          return "service-in-flight"
        return inRetry ? "paused" : undefined
      }
      record(
        withOptional(
          {
            target: isResult(s)
              ? {
                  kind: "result",
                  object,
                  spec: s.result.spec,
                  id: s.targetId,
                }
              : { kind: "view", object, spec: s.form.spec, id: s.targetId },
            requirements,
            flights,
            queued,
          },
          {
            proof: state.okReadEpoch,
            // У паузі повтору вигляд у польоті: таймери об'єкта читають його лише
            // хвостом після польоту, тож його строк — кінець паузи.
            due: loadRetryAt(s) ?? timerDue(s),
            dueCause:
              loadRetryAt(s) !== undefined &&
              !defects.has("sync-pause-no-cause")
                ? "retry"
                : undefined,
          }
        ),
        gate.refusal(object),
        () => deferralOf(requirements.map(conditionOf))
      )
    }

    const waitingKeys = new Set(
      (receiver?.waitingKeys() ?? []).map(
        (w) => `${w.object}\u0000${w.key.toLowerCase()}`
      )
    )
    const retries = new Map(
      (receiver?.minVersionRetries() ?? []).map((r) => [
        `${r.object}\u0000${r.key.toLowerCase()}`,
        r,
      ])
    )
    for (const o of objects.values()) {
      const queue = o.keyQueue
      const flying = new Set(queue?.flying ?? [])
      // Рядок читає таймер вигляду-тримача, свого чи з ціллю `include`: строк
      // рядка — найраніший строк такого вигляду, а не причина черги.
      const holders = holdersOf(writerContext, o.name)
      for (const key of o.rows.keys()) {
        const e = o.rows.get(key)!
        const retry = retries.get(`${o.name}\u0000${key.toLowerCase()}`)
        const inTail = isKeyQueued(queue, key)
        const requirements: SyncRequirement[] = []
        const { minVersion, hidden, epoch } = e.stale
        if (minVersion !== undefined)
          requirements.push({
            kind: "min-version",
            epoch: minVersion.epoch,
            version: minVersion.v,
            ...(retry === undefined ? {} : { attempt: retry.attempt }),
          })
        if (hidden !== undefined)
          requirements.push({ kind: "value-hidden", epoch: hidden.epoch })
        if (inTail) requirements.push({ kind: "row-unfinished" })
        if (epoch === true)
          requirements.push({ kind: "version-epoch-switched" })
        if (requirements.length === 0) continue
        // Повтор мінімальної версії й строк перемикання — шляхи, які прихована
        // вкладка відкладає: пачка приймача й такт планувальника не читають.
        const tabGated = (r: SyncRequirement) =>
          r.kind === "version-epoch-switched" ||
          (r.kind === "min-version" && retry !== undefined)
        const flights: SyncFlight[] = flying.has(key) ? [{ kind: "keys" }] : []
        // Одне джерело черги ключа: хвіст writer і партії приймача, що чекають
        // польоту (single-flight), — разом, одним записом.
        const queued: SyncQueued[] =
          queue?.pending.includes(key) === true
            ? [
                {
                  kind: "keys",
                  cause: {
                    reason: "requirement",
                    requirement: "row-unfinished",
                  },
                },
              ]
            : waitingKeys.has(`${o.name}\u0000${key.toLowerCase()}`)
              ? [{ kind: "keys", cause: { reason: "signal" } }]
              : []
        record(
          withOptional(
            {
              target: { kind: "row", object: o.name, key },
              requirements,
              flights,
              queued,
            },
            {
              due: earliest(
                gate.timersRead(o.name) ? retry?.at : undefined,
                // Вигляд-тримач у паузі повтору читає кінець паузи, а не таймери
                // об'єкта (вони читають вигляд у польоті лише хвостом).
                ...holders
                  .filter((s) => holdsKeys(s, o.name, [key]))
                  .map((s) => loadRetryAt(s) ?? timerDue(s))
              ),
            }
          ),
          gate.refusal(o.name),
          () =>
            deferralOf(
              requirements.map((r) =>
                gate.tabHidden() && tabGated(r)
                  ? "tab-hidden"
                  : promised([r], flights, queued)
                    ? "promised"
                    : undefined
              )
            )
        )
      }
    }

    {
      const state = services.version.targetState
      const requirements: SyncRequirement[] =
        state.trailing === undefined ? [] : [{ kind: "version-unconfirmed" }]
      const flights: SyncFlight[] = inFlight(state) ? [{ kind: "service" }] : []
      const queued: SyncQueued[] =
        state.trailing === undefined ? [] : [{ kind: "service" }]
      record(
        {
          target: { kind: "service", service: "version" },
          requirements,
          flights,
          queued,
        },
        gate.refusal(),
        () => (promised(requirements, flights, queued) ? "promised" : undefined)
      )
    }
    if (rightsEnabled) {
      const requirements: SyncRequirement[] = []
      const state = services.rights.targetState
      // Вимога після `create` кореня стоїть у записі цілі; «знімка ще немає»
      // — похідна від стану прав. Вид один, тож і рядок один.
      const stored = requirementOf(state, "rights-unconfirmed")
      if (stored !== undefined)
        requirements.push({
          kind: "rights-unconfirmed",
          epoch: stored.since,
          attempt: stored.attempt,
        })
      else if (rights === undefined)
        requirements.push({ kind: "rights-unconfirmed" })
      const flights: SyncFlight[] = inFlight(state)
        ? [
            state.flightEpoch === undefined
              ? { kind: "service" }
              : { kind: "service", epoch: state.flightEpoch },
          ]
        : []
      const queued: SyncQueued[] =
        state.trailing === undefined
          ? []
          : [{ kind: "service", cause: state.trailing }]
      record(
        withOptional(
          {
            target: { kind: "service", service: "rights" },
            requirements,
            flights,
            queued,
          },
          { proof: rights?.rightsEpoch, due: rightsDueAt() }
        ),
        gate.refusal(),
        () => (promised(requirements, flights, queued) ? "promised" : undefined)
      )
    }
    return out
  }

  internals.set(core, {
    objects,
    ops,
    registry,
    epochs: session.epochs,
    source,
  })

  inspections.set(core, {
    defects,
    watchRemarks(listener) {
      remarkListener = listener
    },
    watchRightsPass(listener) {
      rightsPassListener = listener
    },
    watchSignalReads(listener) {
      signalReadListener = listener
    },
    watchReads(listener) {
      readListeners.add(listener)
      return () => {
        readListeners.delete(listener)
      }
    },
    watchAttempts(listener) {
      return attemptLog.watch(listener)
    },
    sync: syncState,
    mutations: () => overlay.entries(),
    mutationContents: () => overlay.contents(),
    keyBusy: (object, key) => overlay.keyBusy(object, key),
    ownPending: (object, key) => overlay.ownPending(object, key),
    schedulerPlans: () => scheduler.plans(),
    schedulerDueAt: schedulerDue,
    scheduledDue: () => new Map(scheduled),
    versionEpochs: () => ({
      current: session.versions.current(),
      previous: session.versions.previous(),
      discards: session.versions.discards(),
      unavailable: session.versions.unavailable(),
    }),
    serviceSizes() {
      const views = rowViews.sizes()
      const subs = [...registry.held()]
      const sections = [...objects.values()].map((o) => o.sections.sizes())
      return {
        ...session.epochs.sizes(),
        revisions: views.revisions,
        rowViews: views.views,
        tails: [...objects.values()].reduce(
          (n, o) => n + queuedKeyCount(o.keyQueue),
          0
        ),
        purges: purges.size,
        releaseTimers: subs.filter((s) => s.releaseTimer !== undefined).length,
        preloadTimers: subs.reduce((n, s) => n + s.preloadTimers.size, 0),
        scheduledObjects: scheduled.size,
        schedulerTimers: scheduler.timers(),
        journal: overlay.size(),
        journalQueues: overlay.queues(),
        sectionOwners: sections.reduce((n, x) => n + x.owners, 0),
        sectionOwnerVersions: sections.reduce((n, x) => n + x.ownerVersions, 0),
      }
    },
    owners: (object, key) => objectOf(object).rows.get(key)?.owners ?? 0,
    rowCount: () => [...objects.values()].reduce((n, o) => n + o.rows.size, 0),
    violations() {
      const out: string[] = []
      const holders = new Map<string, number>()
      const hold = (o: ObjectState, key: Key, by: string) => {
        if (o.rows.get(key) === undefined)
          out.push(`${by}: owns ${o.name}/${key} without an entry`)
        const id = keyId(o.name, key)
        holders.set(id, (holders.get(id) ?? 0) + 1)
      }
      const held = [...registry.held()].length
      for (const s of registry.subsets()) {
        const by = `view ${s.form.specKey}`
        if (!s.alive) out.push(`${by}: released but registered`)
        for (const key of s.owned) hold(s.form.object, key, by)
        // Вікно тримає лише склад: його сторінки — ключі в тому порядку, у
        // якому показано список, без повторів і порожніх сторінок
        // (`docs/architecture/client-data.md` «Публічний API читання»).
        if (s.window !== undefined) {
          const keys = s.window.pages.flatMap((page) => [...page.keys])
          if (keys.join() !== s.layout.join())
            out.push(`${by}: layout differs from the keys of its pages`)
          if (new Set(keys).size !== keys.length)
            out.push(`${by}: a key in two pages`)
          if (s.window.pages.some((page) => page.keys.length === 0))
            out.push(`${by}: an empty page`)
          for (const key of keys) {
            if (!s.owned.has(key)) out.push(`${by}: page key ${key} not owned`)
          }
          for (const key of s.cells.keys()) {
            if (!s.layoutSet.has(key))
              out.push(`${by}: cells of ${key}, which the view does not show`)
          }
        }
        for (const [name, keys] of s.included) {
          for (const key of keys) hold(objectOf(name), key, by)
        }
      }
      for (const s of resultViews(registry))
        for (const [name, keys] of s.included)
          for (const key of keys)
            hold(objectOf(name), key, `view ${s.result.specKey}`)
      if (held > limits.viewsMax)
        out.push(`views: ${held} > ${limits.viewsMax}`)
      for (const o of objects.values()) {
        for (const key of o.rows.keys()) {
          const e = o.rows.get(key)!
          const n = holders.get(keyId(o.name, key)) ?? 0
          if (e.owners !== n)
            out.push(`${o.name}/${key}: owners ${e.owners} != holders ${n}`)
          if (n === 0) out.push(`${o.name}/${key}: held by nobody`)
          if (
            e.removed !== undefined &&
            (e.row !== undefined || e.lazyVersions.size > 0)
          )
            out.push(`${o.name}/${key}: values on a removed slot`)
        }
      }
      for (const { object, key } of rowViews.ids()) {
        if (objectOf(object).rows.get(key) === undefined)
          out.push(`${object}/${key}: revision or row view without a row`)
      }
      return out
    },
  })
  return core
}

/** The internals of a core (tests only; not exported from `simetra/data`). */
export function coreInternals(session: CoreSession): CoreInternals {
  const found = internals.get(session)
  if (found === undefined) throw new Error("not a core session")
  return found
}

/**
 * Початкові значення нового рядка (`docs/architecture/client-write.md`,
 * абзац «`create`»): типові значення реквізитів (`attributeDefaults`, одне
 * правило з рядком ТЧ) і носій власника «користувач» — `userId` знімка прав.
 * Лише поля, які `create` бере: автора (`createdBy`) ставить сервер, і запис
 * із ним відмовив би.
 */
function defaultsOf(entry: CatalogEntry, userId: string | null): Values {
  const written = new Set(
    headerWriteFields(entry, "create").map(({ name }) => name)
  )
  const values = attributeDefaults(
    entry.attributes.filter(({ name }) => written.has(name))
  )
  for (const { owner, carrier } of entry.rights?.ownership ?? []) {
    if (userId === null || !("users" in owner) || !("attribute" in carrier))
      continue
    if (written.has(carrier.attribute)) values[carrier.attribute] = userId
  }
  return values
}
