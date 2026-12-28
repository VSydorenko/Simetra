import type {
  CommandError,
  Filter,
  KnownVersions,
  OrderBy,
  RightsSnapshot,
  FrozenValues,
} from "simetra/model"
import type { DataError, DataStateCode } from "../errors"
import type { PerformableAction } from "./command-package"
import type { PutResult } from "./object-store"
import type { HeldResultSnapshot } from "./result-view"

/** Logical object name: `"<kind>.<name>"`. */
export type ObjectName = string

/** Row key: a UUID string. */
export type Key = string

/** Column values of a row, by logical field name. */
export type Values = Readonly<Record<string, unknown>>

/**
 * Whether the server sent a value of `field` the loaded client catalog does not
 * know: a new enumeration label or a new target type of a reference. A field of
 * a row has three states: no key — not read (`false`); an own key with
 * `undefined` — unknown (`true`); `null` — empty (`false`). Do not write such a
 * field and show it as unknown: only a reload of the page brings the catalog
 * that knows the value.
 */
export const isUnknownValue = (values: Values, field: string): boolean =>
  Object.hasOwn(values, field) && values[field] === undefined

/** A confirmed server row: key and version are taken from its values. */
export interface ServerRow {
  readonly key: Key
  readonly version: number
  /**
   * The row version epoch of the database that answered
   * (`docs/architecture/client-data.md` «Сховища, власність рядка й версія»);
   * absent or `null` — the database has none, so versions compare as usual.
   */
  readonly versionEpoch?: string | null
  /**
   * Read only: frozen at every level (`frozenValues`). A field has three
   * states: no key — not sent (a lazy field, or one outside the read), so the
   * store keeps what it has; an own key with `undefined` — sent, but the
   * client catalog does not know the value, so it replaces the old one;
   * `null` — empty.
   */
  readonly values: FrozenValues
  /**
   * Set on a row a `known` marker stands for (`docs/architecture/client-data.md`
   * «Швидкодія»): the held row
   * the request was built from. Such a row confirms the held one — the
   * store applies it as a marker, never as new values.
   */
  readonly marker?: ServerRow
}

/**
 * The `known` of one read part and the rows it was built from, position by
 * position: a marker answers with its position in `known.keys`.
 */
export interface KnownSnapshot {
  readonly known: KnownVersions
  readonly held: readonly ServerRow[]
}

/** A row of a tabular section of an owner. */
export interface SectionLine {
  readonly key: Key
  /**
   * Read only: frozen at every level, as {@link RowView.values}, with the same
   * three states of a field. Change a copy (`structuredClone(value)`).
   */
  readonly values: FrozenValues
}

/** What a view reads (`docs/architecture/client-data.md` «Сховища, власність рядка й версія»). */
export type ViewSpec =
  | { kind: "keys"; object: ObjectName; keys: readonly Key[] }
  | {
      kind: "card"
      object: ObjectName
      key: Key
      /** Single-target `Ref` attributes whose target rows are read with the card. */
      include?: readonly string[]
    }
  | { kind: "section"; object: ObjectName; owner: Key; section: string }
  | {
      kind: "full"
      object: ObjectName
      where?: Filter
      orderBy?: OrderBy
      include?: readonly string[]
    }
  | {
      kind: "window"
      object: ObjectName
      where?: Filter
      orderBy?: OrderBy
      include?: readonly string[]
      /**
       * The rows of one page: of the first read, of `loadAfter` and
       * `loadBefore` and of every re-read. An integer from 1 to
       * `READ_LIMIT_MAX`; default `limits.windowPage`.
       */
      pageSize?: number
    }

/** Row state vocabulary (`docs/architecture/client-data.md` «Стани рядка й правило стабільності»). */
export type RowState =
  "synced" | "pending" | "failed" | "conflict" | "unknown" | "stale" | "removed"

/** The state of an own mutation in the journal (`docs/architecture/client-data.md` «Стани рядка й правило стабільності»). */
export type MutationState = "pending" | "failed" | "conflict" | "unknown"

/**
 * The versions an own write left on its row, one per operation next to `rows`,
 * with the row version epoch they belong to: with the last version it is the
 * pair the next save passes as `expectedVersion` and `versionEpoch`. `rows` may
 * carry a newer row, with a foreign change the user has not seen, and is not a
 * base. A number is comparable only within its epoch, so the two are known or
 * unknown together. Unknown — nothing was sent (a local `noop`), the action
 * leaves no row with a version, or the server answered in another epoch than the
 * session's. A session that has read nothing
 * yet has no epoch of its own: the pair is that of the answer.
 */
export type WrittenVersions =
  | {
      readonly writtenVersions: readonly number[]
      readonly versionEpoch: string
    }
  | {
      readonly writtenVersions: readonly undefined[]
      readonly versionEpoch: undefined
    }

/** What a mutation settled with (`docs/architecture/client-write.md`); `settled` never rejects. */
export type MutationResult =
  | ({
      readonly ok: true
      /**
       * The key of the mutation's row: the target of
       * `update`, `markDeletion` and `perform` over a row (a local `noop`
       * too); the id the writer generated for `create`, even when the row is
       * rejected or absent; for a `create` of a scope kind root, the id of
       * the one `create` change of the root object in the answer —
       * `undefined` when there is not exactly one, and for `writeRecords`: a
       * record of a register has no id.
       */
      readonly key: Key | undefined
      /**
       * One row per operation of the command (`perform` may send two in one
       * package): the confirmed row, or `undefined` when the
       * answer carried none that could be shown — over the budget, a key with a
       * tombstone or a mark newer than the attempt, a re-read that failed,
       * or a store slot of the row that is `hidden` or `removed` at the
       * moment of the settle (the same rule as `RowView`). After a re-read only
       * the last element may carry a row. `writeRecords` carries none.
       */
      readonly rows: readonly (ServerRow | undefined)[]
    } & WrittenVersions)
  /**
   * A refusal: of the server or the transport (`CommandError`), or of the
   * write state before the transport — `DataError` `data.journal-full` or
   * `data.key-busy` (`docs/architecture/client-write.md`).
   */
  | {
      readonly ok: false
      readonly error: CommandError | DataError<DataStateCode>
    }

/** One logical mutation of the data writer (`docs/architecture/client-write.md`). */
export interface Mutation {
  /** A local id of this attempt, not the `mutationId` of the envelope. */
  readonly id: string
  readonly settled: Promise<MutationResult>
}

/**
 * The write mode of an own mutation (`docs/architecture/client-write.md`). The thin M3 slice has
 * `await` only: the row shows its confirmed values until the answer.
 */
export type WritePolicy = "await"

/**
 * The row variant a {@link RowMutation} stands in:
 * `live` — a row with values; `hidden`, `removed` — the variants without them.
 */
export type RowMutationIn = "live" | "hidden" | "removed"

/**
 * Actions of a refusal state per row variant. An action belongs to the
 * snapshot that gave it: once the mutation is no longer in that state, the
 * call changes nothing. `cancel` and `dismiss` answer whether they took
 * effect; `retry` answers with the new mutation or `undefined`.
 */
interface RowMutationActions {
  readonly live: {
    readonly pending: object
    readonly failed: {
      /** What the refused attempt asked for. */
      readonly action: PerformableAction
      /**
       * The attempt also sent header fields or lines (a new row always does): a
       * refused `post` then left them unsaved too.
       */
      readonly carries: boolean
      /**
       * A new attempt with the same fields and base; `undefined` — the fields
       * were erased by a purge or `removed`. Calling it returns `undefined`
       * when the mutation is no longer the one this view showed.
       */
      readonly retry: (() => Mutation | undefined) | undefined
      /** Drops the mutation: the row shows the confirmed values again. */
      readonly cancel: () => boolean
    }
    readonly conflict: {
      readonly cancel: () => boolean
      /** «Перезаписати» of a field mutation; `undefined` until #813. */
      readonly overwrite: (() => Mutation | undefined) | undefined
    }
    /** Drops an `unknown` mutation from the row. */
    readonly unknown: { readonly dismiss: () => boolean }
  }
  readonly hidden: {
    readonly pending: object
    readonly failed: { readonly cancel: () => boolean }
    readonly conflict: { readonly cancel: () => boolean }
    readonly unknown: { readonly dismiss: () => boolean }
  }
  readonly removed: {
    readonly pending: {
      /** `undefined` while the mutation waits for the key queue. */
      readonly cancel: (() => boolean) | undefined
    }
    readonly failed: { readonly cancel: () => boolean }
    readonly conflict: { readonly cancel: () => boolean }
    readonly unknown: { readonly dismiss: () => boolean }
  }
}

/**
 * The own mutation a row shows, with exactly the actions of its state in its
 * row variant `S`: every action is a required field,
 * an action that depends on facts is `Action | undefined`. A mutation waiting
 * for the key queue shows as `pending`.
 */
export type RowMutation<S extends RowMutationIn = RowMutationIn> = {
  [I in S]:
    | ({
        readonly id: string
        readonly state: "pending"
      } & RowMutationActions[I]["pending"])
    | ({
        readonly id: string
        readonly state: "failed"
        readonly error: CommandError
      } & RowMutationActions[I]["failed"])
    | ({
        readonly id: string
        readonly state: "conflict"
        readonly error: CommandError
      } & RowMutationActions[I]["conflict"])
    | ({
        readonly id: string
        readonly state: "unknown"
        readonly error: CommandError
      } & RowMutationActions[I]["unknown"])
}[S]

/** The fields every {@link FieldMutation} carries. */
interface FieldMutationBase {
  /** The {@link Mutation.id} of the mutation that carries the field. */
  readonly id: string
  /** The value the user gave, from the journal. */
  readonly value: unknown
}

/**
 * The mutation that carries a header field of a row (`RowView.fields`): the newest live mutation of the key queue whose values
 * hold the field. In a refusal state `resolve` says who acts: `"field"` — an
 * autosave mutation (`update` with `baseValues` of this one field) with the
 * actions of the field; `"row"` — a mutation of several fields, resolved by
 * the actions of `RowView.mutation`. `server` (`conflict` only) and
 * `overwrite` are `undefined` until #813.
 */
export type FieldMutation =
  | (FieldMutationBase & { readonly state: "queued" | "pending" })
  | (FieldMutationBase & {
      readonly state: "failed"
      readonly error: CommandError
      readonly resolve: "field"
      readonly retry: (() => Mutation | undefined) | undefined
      readonly cancel: () => boolean
    })
  | (FieldMutationBase & {
      readonly state: "failed"
      readonly error: CommandError
      readonly resolve: "row"
    })
  | (FieldMutationBase & {
      readonly state: "conflict"
      readonly error: CommandError
      readonly resolve: "field"
      readonly server: { readonly value: unknown } | undefined
      readonly cancel: () => boolean
      readonly overwrite: (() => Mutation | undefined) | undefined
    })
  | (FieldMutationBase & {
      readonly state: "conflict"
      readonly error: CommandError
      readonly resolve: "row"
      readonly server: { readonly value: unknown } | undefined
    })
  | (FieldMutationBase & {
      readonly state: "unknown"
      readonly error: CommandError
      readonly resolve: "field"
      readonly dismiss: () => boolean
    })
  | (FieldMutationBase & {
      readonly state: "unknown"
      readonly error: CommandError
      readonly resolve: "row"
    })

/**
 * The state of one mutation for a host, read only
 * from the journal of its core; every member carries `id`, every action of
 * its state is a required field:
 *
 * - `queued` — waits for the key queue; `pending` — its attempt is under
 *   way, or it waits for the results of the queued mutations it repeats;
 * - `failed`, `conflict`, `unknown` — a refusal held in the journal, with the
 *   actions of its state (as {@link RowMutation}), whether or not the row
 *   shows it;
 * - `refused` — refused before the journal: `DataError`
 *   `data.journal-full` or `data.key-busy`, or the close error of a closed runtime;
 * - `dropped` — left the journal without a user action: `DataError`
 *   `data.mutation-erased`, or the close error of the runtime (after
 *   `close()` the close error, even over an older refusal of the server);
 * - `settled` with `result` — terminal: a success, a local `noop`, or a
 *   refusal the user acted on (`cancel`, `dismiss`, `retry`, «Перезаписати»).
 */
/**
 * The close error of a runtime (`closedError`): `command.unavailable`
 * (`disposed` and the rest) or `command.unauthenticated` (`session-changed`).
 */
export type ClosedError = CommandError & {
  readonly code: "command.unavailable" | "command.unauthenticated"
}

/** The error of a `refused` mutation: a closed set. */
export type RefusedError =
  DataError<"data.journal-full" | "data.key-busy"> | ClosedError

/** The error of a `dropped` mutation: a closed set. */
export type DroppedError = DataError<"data.mutation-erased"> | ClosedError

export type MutationStatus =
  | { readonly id: string; readonly state: "queued" }
  | {
      readonly id: string
      readonly state: "pending"
      /** Drops the mutation; only over a `removed` row, else `undefined`. */
      readonly cancel: (() => boolean) | undefined
    }
  | {
      readonly id: string
      readonly state: "failed"
      readonly error: CommandError
      /**
       * A new attempt with the same fields and base (a new mutation);
       * `undefined` — the fields were erased, or the row is `hidden` or
       * `removed`.
       */
      readonly retry: (() => Mutation | undefined) | undefined
      /** Drops the mutation from the journal: the row shows the confirmed values. */
      readonly cancel: () => boolean
    }
  | {
      readonly id: string
      readonly state: "conflict"
      readonly error: CommandError
      readonly cancel: () => boolean
      /** «Перезаписати» of a field mutation; `undefined` until #813. */
      readonly overwrite: (() => Mutation | undefined) | undefined
    }
  | {
      readonly id: string
      readonly state: "unknown"
      readonly error: CommandError
      /** Drops the shown refusal; its cells stay with its successors. */
      readonly dismiss: () => boolean
    }
  | {
      readonly id: string
      readonly state: "refused"
      readonly error: RefusedError
      /** Drops the shown refusal: the status becomes `settled` with the same result. */
      readonly dismiss: () => boolean
    }
  | {
      readonly id: string
      readonly state: "dropped"
      readonly error: DroppedError
      /** Drops the shown refusal: the status becomes `settled` with the same result. */
      readonly dismiss: () => boolean
    }
  | {
      readonly id: string
      readonly state: "settled"
      readonly result: MutationResult
    }

/**
 * The state a row shows: the row state vocabulary of
 * the store plus `hidden`. Priority: `removed` > `hidden` > `conflict` >
 * `failed` > `unknown` > `pending` > `stale` > `synced`.
 */
export type RowDisplayState = RowState | "hidden"

/** The fields of a {@link RowView} variant with values. */
interface RowWithValues {
  readonly key: Key
  readonly version: number
  /**
   * The row version epoch `version` belongs to
   * (`docs/architecture/client-data.md` «Сховища, власність рядка й версія»);
   * absent — the row has none. The base of a write is the pair: numbers of
   * different epochs do not compare. A draft that outlives the shown row must
   * keep both and pass them as `expectedVersion` and `versionEpoch`; a command
   * over the row shown now may omit the epoch — then a fallback picks one,
   * which is not a protection (`UpdateOptions.versionEpoch`).
   */
  readonly versionEpoch?: string
  /**
   * The confirmed values. Read only: frozen at every level, so an in-place
   * change (`values.tags.push(x)`) throws a `TypeError`. Change a copy
   * (`structuredClone(value)`) and pass it to `DataWriter.update`.
   *
   * A field has three states. No key — not read (a lazy field of a list row).
   * An own key with `undefined` — the server sent a value the loaded client
   * catalog does not know (a new enumeration value, a new target type of a
   * reference): show it as unknown, not as empty, and do not write the field;
   * reloading the page brings the new catalog. `null` — empty. Ask
   * {@link isUnknownValue}: `values[field] ?? null` takes an unknown value for
   * an empty one.
   */
  readonly values: Values
  /** The lazy fields read with an older row version (`client-data.md` «Сховища, власність рядка й версія», «Часткове злиття»). */
  readonly staleFields: readonly string[]
  /**
   * Header field → the mutation that carries it; the shared empty record
   * without one. The same object while the key queue is unchanged. Read only:
   * `value` is the value the waiting edit sends, frozen at every level, so an
   * in-place change (`value.push(x)`) throws a `TypeError`. Change a copy
   * (`structuredClone(value)`) and pass it to `DataWriter.update`.
   */
  readonly fields: Readonly<Record<string, FieldMutation>>
  /** The target rows of a view's `include`, by `Ref` attribute. */
  readonly refs?: Readonly<Record<string, RowView | null>>
}

/** A row variant that shows the state of its own mutation. */
type RowInMutation<M extends RowMutation<"live">> = RowWithValues & {
  readonly state: M["state"]
  /**
   * The stored row is known to be outdated — a version below the known one or
   * a version epoch switch not proved since; a signal gap does not count: the
   * mutation state takes the label, the fact stays here.
   */
  readonly stale: boolean
  /** The oldest live mutation of the key in this state. */
  readonly mutation: M
}

/**
 * A row as a view shows it, one variant per
 * `state`. `removed` and `hidden` keep the place without values: they carry
 * no `values`, `version`, `versionEpoch`, `fields`, `staleFields` or `refs`,
 * so the values of a hidden row never reach the host.
 */
export type RowView =
  | {
      readonly key: Key
      readonly state: "removed"
      readonly mutation?: RowMutation<"removed">
    }
  | {
      /**
       * The values are hidden by a mark (the eviction horizon, `Writer.hide`,
       * a narrowing of rights, an incompatible build) or by a `hidden` slot of
       * an SSR snapshot, until a read that started after it.
       */
      readonly key: Key
      readonly state: "hidden"
      readonly mutation?: RowMutation<"hidden">
    }
  | RowInMutation<Extract<RowMutation<"live">, { state: "conflict" }>>
  | RowInMutation<Extract<RowMutation<"live">, { state: "failed" }>>
  | RowInMutation<Extract<RowMutation<"live">, { state: "unknown" }>>
  | RowInMutation<Extract<RowMutation<"live">, { state: "pending" }>>
  | (RowWithValues & {
      /** The stored row is known to be outdated and has no live mutation. */
      readonly state: "stale"
      readonly stale: true
    })
  | (RowWithValues & { readonly state: "synced"; readonly stale: false })

/** Why a session or view was closed. */
export type CloseReason =
  | "connection-refused"
  | "disposed"
  | "session-changed"
  | "signed-out"
  | "subject-changed"

/**
 * What a preload has read at the moment its promise resolves. Empty `rows` say
 * «there are none» only with `ready` or `refreshing`: a preload may end while
 * the view still loads, or without access.
 */
export type PreloadedView = Pick<ViewSnapshot, "status" | "rows">

/** The immutable snapshot of one view. */
export interface ViewSnapshot {
  readonly status: "loading" | "ready" | "refreshing" | "error" | "purged"
  /** A server refusal, or a developer error found while loading (`data.full-too-large`). */
  readonly error?: CommandError | DataError<DataStateCode>
  readonly reason?: CloseReason | "access-changed"
  readonly rows: readonly RowView[]
  readonly hasNewRows: boolean
  readonly needsRefresh: boolean
  /**
   * The object of the view is marked stale (`docs/architecture/client-data.md`
   * «Звірка сумісності й контракт сесії»): the server contract of its kernel
   * differs from this build, no write to it passes. Sticky until the page
   * reloads. Present only while true; not to be confused with a `stale` row.
   */
  readonly isStale?: boolean
  /**
   * The composition of the view is not confirmed (`docs/architecture/client-data.md`
   * «Знімок для хоста», «Ціль і вимога»): a
   * create, a delete or an edit may have been missed — after a gap of a
   * channel of its object (cleared by the first successful read that started
   * at or after the channel's next join), or while the requirement «not
   * confirmed since e» stands (cleared only by a successful read with
   * `readEpoch ≥ e`). Any view kind, visible or not. Present only while
   * true; not a row's `stale`.
   */
  readonly staleComposition?: true
  readonly section?: {
    readonly ownerVersion: number | undefined
    /**
     * The full set of lines, read for the confirmed header version
     * (`section-store.ts::sectionConfirmed`): `false` while {@link lines} are
     * older than the header, though all of them were loaded.
     */
    readonly complete: boolean
    readonly lines: readonly SectionLine[]
    /**
     * The state of the owner header, from the row state vocabulary: `removed`
     * (no lines shown), `stale`, `unknown` when the store has no header.
     */
    readonly ownerState: RowState
  }
  readonly strategy?: "full" | "window"
  readonly truncated?: boolean
  readonly atEnd?: boolean
  /** Window only: the list starts at the first row of the sort order. */
  readonly atStart?: boolean
  /**
   * Window only: the number of the composition. It changes only together
   * with a new composition (`docs/architecture/client-data.md` «Публічний API
   * читання»), so a list host remounts by it.
   */
  readonly chain?: number
  /** Window only: where the host scrolls when a new chain replaces the old one. */
  readonly target?: "start" | "end" | "keep"
}

/** A memoized handle of one view form (`docs/architecture/client-data.md` «Публічний API читання»). */
export interface ViewHandle {
  /** The immutable snapshot; the same object while the view is unchanged. */
  getSnapshot(): ViewSnapshot
  /**
   * Holds the view and loads it on the first hold; returns the release
   * function (idempotent). Throws `DataError` `data.views-limit` when a new
   * held form would exceed `viewsMax`.
   */
  subscribe(listener: () => void): () => void
  /**
   * A user action: re-reads the view; may change its composition. A view
   * `purged` by a loss of access opens anew: `loading`, then the answer of the
   * server; without the right — `ready` with no row. After `close()` nothing.
   */
  refresh(): void
  /** A user action: re-reads the view and clears `hasNewRows`. */
  showNew(): void
  /** Window only (no-op elsewhere): reads the page before the first one. */
  loadBefore(): void
  /** Window only (no-op elsewhere): reads the page after the last one. */
  loadAfter(): void
  /**
   * The rows a list host shows, by index in the composition. Does nothing in
   * the thin M3 slice: the tiers it would drive are #206.
   */
  setVisibleRange(range: { first: number; last: number }): void
}

/**
 * A row of a core snapshot (`docs/architecture/client-data.md` «SSR-гідратація»). A row with values is a tuple
 * `[values, extra?]`: its key and version are the key and version fields of
 * `values`, so nothing is repeated. A `removed` or `hidden` slot carries no
 * values and no facts of the row (a slot keeps the place, nothing more):
 * the HTML and the first client frame show the same composition without a
 * value leaving the server.
 */
export type RowSlot =
  | readonly [values: Values]
  | readonly [values: Values, extra: RowSlotExtra]
  | {
      readonly key: Key
      readonly state: "removed"
      readonly scope: string | null
    }
  | {
      readonly key: Key
      readonly state: "hidden"
      readonly scope: string | null
    }

/** What a row slot adds to its values; absent when it is all the default. */
export interface RowSlotExtra {
  /** The version epoch of the row, when it is not the object's `epoch`. */
  readonly epoch?: string | null
  /** The row version each lazy field was read with. */
  readonly lazy?: Readonly<Record<string, number>>
  /** The version epoch of a lazy field, when it is not the row's. */
  readonly lazyIn?: Readonly<Record<string, string | null>>
  /** The row is known to be outdated (the epochs of the marks stay on the server). */
  readonly stale?: true
  /**
   * The fields sent with a value the catalog does not know: JSON drops their
   * own `undefined`, and a field without a key would read as not sent.
   */
  readonly unknown?: readonly string[]
}

/** The rows of one object in a core snapshot. */
export interface ObjectSnapshot {
  /** The version epoch most rows are in; a slot names its own when it differs. */
  readonly epoch: string | null
  readonly slots: readonly RowSlot[]
}

/** One tabular section of one owner in a core snapshot. */
export interface SectionSnapshot {
  readonly owner: Key
  readonly section: string
  /** The values of the lines, in order; a line key is the section's key field. */
  readonly lines: readonly Values[]
  /** By line key: the fields of `unknown` of {@link RowSlotExtra}, for a line that has them. */
  readonly unknown?: Readonly<Record<Key, readonly string[]>>
  readonly ownerVersion: number
  readonly epoch: string | null
  readonly complete: boolean
  /** The scope of the owner when the lines were read; `"unknown"` — no header then. */
  readonly scope: string | null
  /** A `null` answer after an epoch switch was not ordered with the lines. */
  readonly stale?: true
}

/** The cursor of a window page edge: the sort columns and the key of a row. */
export interface CursorSnapshot {
  readonly values: Values
  readonly key: Key
}

/** The lower bound a window page was read with (`docs/architecture/client-data.md` «Публічний API читання»). */
export type LowerSnapshot =
  | { readonly kind: "start" }
  | { readonly kind: "after" | "from"; readonly cursor: CursorSnapshot }

/** The pages of a window in a core snapshot: counts of rows, not keys. */
export interface WindowSnapshot {
  readonly pages: readonly {
    readonly size: number
    readonly lower: LowerSnapshot
    readonly generation: number
  }[]
  readonly chain: number
  readonly target: "start" | "end" | "keep"
  readonly atStart: boolean
  readonly generation: number
  readonly frontier: {
    readonly after?: CursorSnapshot
    readonly before?: CursorSnapshot
  }
}

/**
 * A ready held view in a core snapshot. `layout` and `unshown` are runs
 * `[start, length, …]` of indices into `objects[spec.object].slots`: the
 * rows of the composition in list order, and the rows the view owns without
 * showing (a `full` filter drops them locally). The `include` targets are not
 * listed: they follow from the values of the rows.
 */
export interface SubsetSnapshot {
  readonly spec: ViewSpec
  readonly layout?: readonly number[]
  readonly unshown?: readonly number[]
  /**
   * `full` and `window` forms: the rows of `layout` that were not in their
   * place, as runs of the same indices; absent when there are none. No value
   * of the place goes with them, so the client shows `needsRefresh` until it
   * loads the list again.
   */
  readonly misplaced?: readonly number[]
  readonly window?: WindowSnapshot
  /** `full` and `window` forms: the list reached the end of the order. */
  readonly atEnd?: boolean
  readonly truncated?: true
  /**
   * Section views only: the state of the owner header when the store holds
   * it but no row of the snapshot carries it (the header belongs to a view
   * that is not ready), so `ownerState` is the same on both sides.
   */
  readonly ownerState?: RowState
}

/**
 * The state of a core a client takes over before its first render
 * (`docs/architecture/client-data.md` «SSR-гідратація»): only what ready held views show — never the journal of mutations,
 * the listeners, the rows nobody owns or the epochs of the session.
 */
export interface CoreSnapshot {
  readonly format: 1
  readonly objects: Readonly<Record<ObjectName, ObjectSnapshot>>
  readonly sections: Readonly<Record<ObjectName, readonly SectionSnapshot[]>>
  readonly subsets: readonly SubsetSnapshot[]
  /** The ready held results of registers. */
  readonly results: readonly HeldResultSnapshot[]
  /**
   * The rights snapshot the server rendered with
   * (`docs/architecture/client-data.md` «SSR-гідратація», «Кеш прав клієнта»
   * «Обчислювач»), so
   * `useCan` answers the same in the HTML and the first client frame. Only the
   * user's own facts; absent when the server held none.
   */
  readonly rights?: {
    readonly rightsVersion: string
    readonly snapshot: RightsSnapshot
  }
}

/** A generation token: async branches write only while it is valid. */
export interface GenerationToken {
  readonly valid: boolean
}

/** Limits of the core; defaults in `DEFAULT_CORE_LIMITS`. */
export interface CoreLimits {
  readonly seenMax: number
  readonly tombstonesMax: number
  /**
   * The journal limit (`docs/architecture/client-data.md` «Сховища, власність
   * рядка й версія»): it counts mutations, a key queue
   * included; a new mutation over it is `data.journal-full`. A knob of the
   * core for the model test, which needs a small journal; hosts keep the
   * default.
   */
  readonly journalMax: number
  readonly horizonBuckets: number
  readonly viewsMax: number
  readonly readParallel: number
  /**
   * How long a sent read request waits for its answer (default 30 s): past it
   * the request is aborted, its parts fail with `command.timeout` and its read
   * slot is free. Keep it above the server read budget
   * (`readBudgetMs`, 15 s by default): a host that raises that budget
   * raises this limit too, or the client drops reads the server still runs.
   */
  readonly readTimeoutMs: number
  /**
   * How long a sent write waits for its answer (default 75 s): past it the
   * request is aborted and the mutation settles `unknown` (`command.timeout`,
   * `fate: "unknown"`), because the server may still have run it. Keep it above
   * the server command budget (`commandBudgetMs`, 60 s by default): a host that
   * raises that budget raises this limit too, or the client gives up on writes
   * the server still runs.
   */
  readonly runTimeoutMs: number
  /**
   * How long a sent report waits for its answer (default 30 s): past it the
   * request is aborted and the report fails with `command.timeout`. Keep it
   * above the server read budget, as `readTimeoutMs`.
   */
  readonly reportTimeoutMs: number
  /**
   * How long a `fill` waits for its answer (default 10 s): past it the request
   * is aborted and refused with `command.timeout`. A person waits for it in an
   * open form; keep it above the server budget of the call.
   */
  readonly fillTimeoutMs: number
  readonly keysPerRequest: number
  readonly fullPageSize: number
  /**
   * The rows of a window page (default 100). A knob of the core for
   * the model test, which needs small pages; hosts keep the default.
   */
  readonly windowPage: number
  readonly fullLimit: number
  readonly releaseDelayMs: number
  readonly preloadTtlMs: number
  /**
   * After a version epoch switch, visible views are re-read at a moment
   * uniform on `[0, revalidateIntervalMs)` (`docs/architecture/client-data.md`
   * «Сховища, власність рядка й версія», «Епоха версій»): a primary
   * restart switches every client at once. It is also the interval of the
   * freshness tick: a visible view is re-read this long after its last read
   * (`docs/architecture/client-data.md` «Стан цілі»).
   */
  readonly revalidateIntervalMs: number
  /**
   * The least age of a view's freshness mark for `resume()` to re-read it
   * (`docs/architecture/client-data.md` «Швидкодія», «Частота»). The default is 15 s, but not above
   * `revalidateIntervalMs`; an explicit value above it is `DataError` `data.limit-order`.
   */
  readonly resumeMinIntervalMs: number
}

/** The default journal limit (`docs/architecture/client-data.md` «Сховища, власність рядка й версія»). */
export const JOURNAL_MAX = 500

/** Default limits of the core; frozen, override per store through options. */
export const DEFAULT_CORE_LIMITS: CoreLimits = Object.freeze({
  seenMax: 10_000,
  tombstonesMax: 10_000,
  journalMax: JOURNAL_MAX,
  horizonBuckets: 65_536,
  viewsMax: 200,
  readParallel: 4,
  readTimeoutMs: 30_000,
  runTimeoutMs: 75_000,
  reportTimeoutMs: 30_000,
  fillTimeoutMs: 10_000,
  keysPerRequest: 200,
  fullPageSize: 200,
  windowPage: 100,
  fullLimit: 5_000,
  releaseDelayMs: 1_000,
  preloadTtlMs: 5_000,
  revalidateIntervalMs: 60_000,
  resumeMinIntervalMs: 15_000,
})

/** Diagnostic events of the core. */
export type CoreLogEntry =
  | { kind: "full-truncated"; object: ObjectName; limit: number }
  | { kind: "late-response"; what: string }
  | { kind: "listener-failed"; error: unknown }
  | { kind: "removed-restored"; object: ObjectName; count: number }
  /**
   * Rows hidden by the answer of a read: an eviction horizon, a move into a
   * marked or denied pair, a new row under a `hide` mark of its key.
   */
  | { kind: "horizon-hidden"; object: ObjectName; count: number }
  /**
   * The `rights` part failed; the old snapshot stays
   * (`docs/architecture/client-data.md` «Кеш прав клієнта» «Свіжість»). */
  | { kind: "rights-failed" }
  /**
   * The age of the oldest own mark of the signal receiver (`minVersion` or a
   * disconnect gap), written on a tick while a mark exists
   * (`docs/architecture/realtime.md` «Метрики»).
   * No keys, no values.
   */
  | { kind: "stale-age"; ageMs: number; object?: ObjectName }
  /**
   * A batch or a rejoin wave, at the moment of the event: counts of objects
   * and of their visible views — those it raised the requirement of, or those
   * whose keys it reads. The due time of a view reads it later.
   */
  | { kind: "revalidate-burst"; objects: number; views: number }
  | ({ kind: "form-handler-failed" } & FormCodeFailure)

/**
 * The form code of an object did not load (`load`), or it threw or returned a
 * promise (`change`). `report-items` — the items an application adds to the menu
 * of a report threw; `object` is the report.
 */
export interface FormCodeFailure {
  readonly object: ObjectName
  readonly phase: "load" | "change" | "report-items"
  /** What the code of the application or its import threw: the author reads it. */
  readonly error: unknown
}

/**
 * The rights snapshot of the session (`docs/architecture/client-data.md` «Кеш
 * прав клієнта» «Знімок») with the two epochs of its order: `rightsEpoch` —
 * `epochs.next()` when its `rights` part was sent (a snapshot replaces the
 * current one only with a larger one), `appliedEpoch` — the epoch the current
 * rights barrier acts from (`PairBarrier.appliedEpoch`).
 */
export interface RightsState {
  readonly snapshot: RightsSnapshot
  readonly rightsVersion: string
  readonly rightsEpoch: number
  readonly appliedEpoch: number
}

/** A view the signal receiver re-reads (`docs/architecture/realtime.md` «Обробка пачки об'єкта»). */
export interface ActiveView {
  readonly spec: ViewSpec
  /** The composition keys; a card — its key, a section — its owner. */
  readonly keys: readonly Key[]
  readonly visible: boolean
  /** The held form: a new row is judged and the view marked by it. */
  readonly form: { readonly test: (values: Values) => boolean }
}

/** The only way to change the store (`docs/architecture/client-data.md` «Сесія й рантайм», «Точка змін»). */
export interface Writer {
  /**
   * Applies one answer of a receiver re-read (`docs/architecture/client-data.md`
   * «Сховища, власність рядка й версія», «Епоха версій»): the
   * session gates it once by `versionEpoch` and the epochs of its rows
   * (`acceptEpochs`), so a row of an abandoned epoch discards the whole
   * answer; a discard counts toward the pass of its `commit`, not once per
   * answer. `rows` patch keys that have an owner (a signal brings no new key
   * in); `absent` are keys the answer did not return (`removed`). Returns what
   * the store did with each patched row, by its key; a key without an owner is
   * not listed. `"discarded"` — nothing was written: the answer came from an
   * abandoned epoch, from a read started before a switch, or the session is
   * unavailable.
   */
  apply(
    object: ObjectName,
    answer: { rows: readonly ServerRow[]; absent: readonly Key[] },
    readEpoch: number,
    versionEpoch: string | null
  ): ReadonlyMap<Key, PutResult> | "discarded"
  purge(
    object: ObjectName,
    target: { keys: readonly Key[] } | { scope: string | null },
    // `rights`: purge із заміни знімка прав — не рухає позначку purge
    // об'єкта, бо читання дозволених пар у польоті лишаються чинними.
    options?: { readonly rights?: boolean }
  ): void
  markStale(object: ObjectName, keys: readonly Key[], minVersion: number): void
  /**
   * The reaction of the store to an eviction horizon newer than a read
   * (`client-data.md` «Сховища, власність рядка й версія», «Правило версії»): hides the values of the keys and re-reads them; the
   * receiver asks it where the horizon alone says an answer may have crossed
   * a purge, instead of a mark that a purge could make unreachable.
   */
  hideByHorizon(object: ObjectName, keys: readonly Key[]): void
  /**
   * Writes the rows of an own command result (`docs/architecture/client-write.md`
   * «Спроба й write-back»), and
   * only the journal calls it. A row is written by the version rule only for
   * a key with an owner, whose stored row and session are in `epoch`; it
   * never lifts a mark. Returns the keys whose answer the store skipped and the
   * caller re-reads by key: `epoch` is not the one of the session or of the
   * stored row, or the verdict refuses the row (`StoreVerdict.judge`,
   * `write-back`; `readEpoch` — the start of the attempt). A key without an
   * owner is judged by its epoch and the marks alone and otherwise not
   * returned (nothing to write — the answer row stands), nor is a row older
   * than the stored one (the store holds a newer confirmed version).
   *
   * `created` — the rows of an own `create` (`docs/architecture/client-write.md`,
   * «`create`»): a key without
   * an entry is inserted by the same judgement with `readEpoch` the start of
   * the attempt, so a pair purged or denied by the rights after the start —
   * also a tombstone evicted since (the horizon) or a `hide` of the key —
   * keeps the row out of the store and every view, and so does another
   * epoch; such a key is returned and nothing re-reads it. An inserted row
   * becomes, once and first, part of every live `full` and `window` view of
   * the object whose local filter accepts it, and those views own it (`client-write.md`,
   * «`create`»); with no accepting view it is not kept.
   */
  writeBack(
    object: ObjectName,
    rows: readonly ServerRow[],
    epoch: string,
    readEpoch: number,
    options?: { readonly created?: boolean }
  ): readonly Key[]
  /**
   * Judges the row the last own settle of the key confirmed (`values`; not
   * whatever the store holds by then) by the filter of every live
   * `full`/`window` view that holds the key (`client-data.md` «Стани рядка й правило стабільності», «Суд власного запису — одна точка»), once, when the key
   * queue of the journal empties and no refusal is left unresolved, in the
   * `commit` where that happens: a view
   * whose filter refuses the row drops it without a re-read; one that still
   * accepts it keeps it in place. Foreign and system changes never come here — they go
   * through `apply`.
   */
  judgeOwn(object: ObjectName, key: Key, values: Values): void
  /**
   * Hides the values of the keys (rights, the eviction horizon): the only
   * entry point of rights narrowing. The values return only
   * with a read that started after this call, in every view that holds the
   * key — invisible ones, `include` targets and window snapshots included —
   * re-read after the `commit`; a failed re-read leaves them hidden. Stored
   * tabular section lines of the keys are dropped, whether the header is in
   * the store or not. A write-back does not lift the mark. Whether the key
   * is gone for good is `purge`, not `hide`.
   */
  hide(object: ObjectName, keys: readonly Key[]): void
  /**
   * A gap of the held `channel` (of every held channel when omitted) began:
   * records its `gapAt` and sets the internal gap mark on its rows
   * (`docs/architecture/realtime.md` «Відмова й розрив»). The mark judges
   * neither `writable` nor the row view. Marks are kept per channel; only an
   * applied read lifts them — of a held channel one that started at or after
   * its next join.
   */
  markDisconnected(channel?: string): void
  /**
   * The receiver holds `channel` (subscribes it). A released channel whose
   * rows stayed in the store rejoins after a gap: they are marked with its
   * release epoch.
   */
  holdChannel(channel: string): void
  /**
   * The receiver released `channel` (unsubscribed or refused): its rows wait
   * for no signal, a read after the release proves them, and views are no
   * longer judged by it. Marks stay.
   */
  releaseChannel(channel: string): void
  /** Forgets released channels the store holds no row of (bounded registers). */
  forgetReleased(): void
  /**
   * Sets the flags of the object's views (`view`, from `activeViews`, — of
   * that view only; a view no longer held is marked by nothing).
   * `unconfirmedSince` (a `readEpoch()` value) raises the requirement «the
   * composition is not confirmed since this epoch» (`client-data.md` «Ціль і вимога»): only a successful
   * read of the view that started at it or later lifts it; a visible view is read
   * by its due time, an invisible one on becoming visible,
   * and until then its snapshot shows `needsRefresh`.
   */
  markViews(
    object: ObjectName,
    flags: {
      needsRefresh?: boolean
      hasNewRows?: boolean
      unconfirmedSince?: number
    },
    view?: ActiveView
  ): void
}

/** Why a row may not be edited now; the closed list of `docs/architecture/client-data.md` «Публічний API читання». */
export type WritableReason =
  "removed" | "hidden" | "stale-row" | "stale-field" | "stale-client"

/** Whether a row or a field may be edited now: `"ok"` or the first reason. */
export type WritableAnswer = "ok" | WritableReason

/**
 * An existing row as a target: its key and the pair of its version.
 * `versionEpoch` — the row version epoch of `expectedVersion`
 * (`RowView.versionEpoch`): a target that outlives the shown row must carry
 * it, a command over the row shown now may omit it; the fallback without it
 * is not a protection (`UpdateOptions.versionEpoch`).
 */
interface PerformRow {
  readonly key: Key
  readonly expectedVersion: number
  readonly versionEpoch?: string
}

/** The target of `DataWriter.perform`: one row, a new row, or a selection. */
export type PerformTarget =
  | PerformRow
  | {
      readonly new: true
      readonly key?: Key
      readonly creatorMember?: Values
    }
  | readonly PerformRow[]

/** The lines a command writes: a section name to its whole array of lines. */
export type SectionLines = Readonly<Record<string, readonly Values[]>>

/**
 * One operation of `DataWriter.writeRecords`, by logical names. `filter` is a
 * part of the record key by equality (a scoped register always needs its scope
 * attribute); `records` name the rest of the key and the fields, never an
 * attribute of `filter` again. A dimension named in neither is empty; the
 * server refuses an empty required one.
 *
 * `replace` changes or inserts `records` and deletes every other record under
 * `filter`; `merge` leaves the others; `keepExisting` only inserts the missing
 * ones, and its `ok` does not tell whether a record was inserted. A field left
 * out keeps its value in an existing record and takes the default of the column
 * in a new one; `null` clears it.
 *
 * The server cuts the period to the periodicity of the register in the time
 * zone of the project: take the period of an existing record from its shown
 * row, and look for a new record by the cut period.
 *
 * `expected` holds the records the author saw **when the edit began**, each the
 * `values` of a shown row as they are — never the row shown at the moment of
 * the save, which may already carry a foreign change. For `merge` these are the
 * records with the keys of `records`, for `replace` every record under
 * `filter`; `[]` states that there were none. The writer takes out what the
 * server does not need: the attributes of `filter`, and of a changed record the
 * fields the write does not name. A record with another value of an attribute of
 * `filter` is a record of another key: the call throws.
 */
export type RegisterWriteOperation = {
  readonly filter: Values
  readonly records: readonly Values[]
} & (
  | {
      readonly mode: "merge" | "replace"
      readonly expected: readonly Values[]
    }
  | { readonly mode: "keepExisting"; readonly expected?: undefined }
)

/**
 * The payload of `DataWriter.perform`. `values` or `mark` the action does not
 * take is ignored, as is `tabularSections` by `markDeletion` and `unpost`.
 */
export interface PerformPayload {
  readonly values?: Values
  /**
   * The lines of the document, taken by `create`, `update` and `post`: a
   * section name to its whole array in the shown order. Over an existing row
   * the server deletes every line the array leaves out, so build it only from
   * lines read whole in the version of the target. A line carries its
   * key, a lowercase UUID that no other line of the section has, and the
   * attributes the write takes, by logical names; it carries neither its
   * number, which is its place in the array, nor its owner. A section left out
   * is not written; an empty array means no lines.
   */
  readonly tabularSections?: SectionLines
  readonly mark?: boolean
}
