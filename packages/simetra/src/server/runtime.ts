import {
  APPLIED_RUNTIME_CATALOG_FUNCTION_NAME,
  CENTRIFUGO_CHANNEL_MAX,
  LIMIT_REASONS,
  MODEL_MISMATCH_REASONS,
  OBJECT_MODULE_KEYS,
  REPORT_MODULE_KEYS,
  PLATFORM_ROLES,
  PLATFORM_SCHEMA,
  PRIVILEGED_LOGIN_REASONS,
  STORAGE_FUNCTIONS,
  PROVIDER_API_ROLES,
  PROVIDER_IDENTITY_SOURCES,
  PRINCIPAL_KEY_KINDS,
  PRINCIPAL_KEYS_OF_FUNCTION_NAME,
  PRINCIPAL_SESSION_FUNCTION_NAME,
  isAnonymousClaimValue,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
  READ_BATCH_FOREIGN_MAX,
  READ_BATCH_VALUES_MAX,
  READ_BATCH_MAX,
  READ_BATCH_STATEMENTS_MAX,
  RIGHTS_MY_SCOPES_FUNCTION_NAME,
  SIGNAL_MERGE_THRESHOLD,
  SIGNAL_TOPIC_ALLOWED_FUNCTION_NAME,
  invitationIssueSchema,
  judgeCatalogCompatibility,
  reportName,
  runtimeCatalogSchema,
  type CommandError,
  type CommandResult,
  type ObjectModules,
  type Operation,
  type ServerReadPart,
  type ReadPartValue,
  type ServerReadQuery,
  type ReadResultOf,
  type ReadRightsPart,
  type ReportResult,
  type ReportModule,
  type ReportRequestSettings,
  type RequestRolePurpose,
  type RightsSnapshot,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeReport,
  type SessionClaims,
  CommandFailure,
  type CallContext,
  type DiagnosticEvent,
  type DiagnosticSink,
  type MetadataRef,
  diagnosticEventSchema,
  initiatorSchema,
  type Initiator,
} from "simetra/model"
import { z } from "zod"
import { FileStoreError, parseBinding, type FileStore } from "./file-store"
import {
  reconcile,
  type ReconcileOptions,
  type ReconcileReport,
  type ReconcileSource,
} from "./reconcile"
import { withObject, type ReadTarget } from "./errors"
import { invitationSecretHash } from "./invitation-secret"
import {
  isPrincipalKeyText,
  newPrincipalKey,
  principalKeyHash,
} from "./principal-key"
import { defaultSink } from "./default-sink"
import { originRefused, type RequestOrigin } from "./origin"
import { rejectNested } from "./hook-context"
import { callLimit } from "./call-limit"
import {
  anomalyDetail,
  currentCall,
  inCall,
  randomUUID,
  thrownDetail,
  type CallRequest,
  type CallSpec,
} from "./call-scope"
import { type MethodFate } from "./write-fate"
import { type CommandDatabase } from "./port"
import {
  executeRead,
  ident,
  prepareRead,
  textArray,
  type ReadPlan,
  type ReadStatementRunner,
} from "./read"
import { prepareReport, type ResolvedReport } from "./report"
import {
  documentMoments,
  judgeReport,
  reportMoments,
  type ReportAccess,
  type ReportMoments,
} from "./report-access"
import { reportModuleOf, withComputedValues } from "./report-computed"
import { reportResult } from "./report-result"
import {
  ANONYMOUS_SNAPSHOT,
  RIGHTS_SNAPSHOT_STATEMENT,
  rightsValueOf,
  snapshotFromRows,
} from "./rights-snapshot"
import { createChannelGrant, type ChannelGrant } from "./signals/grant"
import {
  prepareAttach,
  scopeOf,
  storageObjectOf,
  type AttachFileInput,
  type CheckUploadInput,
  type UploadLimits,
} from "./files"
import { runFill, type FillAnswer, type FillInput } from "./fill"
import {
  BudgetExpired,
  inStartTransaction,
  inTransaction,
  type Send,
  type ShellBody,
  statement,
  valueOrThrow,
} from "./db-transaction"
import {
  CURRENT_USER,
  EPOCH,
  epochOf,
  runAttach,
  runAccept,
  runCommand,
  runEnroll,
  hasActClaim,
  claimsText,
  NO_CLAIMS,
  type ClaimsText,
  type RuntimeState,
} from "./transaction"

/** Options of {@link createCommandRuntime}. */
export interface CommandRuntimeOptions {
  /**
   * The database port. Its connections log in as the runtime login role
   * directly: the runtime judges `session_user`, which must reach neither
   * the owner nor a privileged role (`command.privileged-login`). A pool that
   * logs in as a superuser and switches with `SET SESSION AUTHORIZATION` is
   * outside this trust model — such a host already holds a superuser DSN.
   */
  database: CommandDatabase
  /** The runtime catalog object (`runtime-catalog.json`); validated here. */
  catalog: unknown
  /**
   * Object and report modules keyed `"<kind>.<name>"`, e.g. `"Catalog.Client"`
   * or `"Report.Sales"`: pass `objectModules` of the generated
   * `object-modules.server.ts`. The start refuses when an object has a module
   * file and no module is given for it, when an object declares the event
   * `filling` and its module has no such function, or a report a field with
   * `computed` and its module no function of that name, or the other way round.
   * `"none"` is for a host that has no application code on purpose (a developer
   * tool): it starts, reads and writes without hooks, and refuses only a report
   * whose settings name a field computed by code.
   */
  objectModules?: ObjectModules | "none"
  /** Hands `afterCommit` work to the platform (`waitUntil`); without it `run` awaits that work. */
  defer?: (work: Promise<unknown>) => void
  /**
   * Reads through the fallback path when the login role lacks the user
   * request role. Membership in the anonymous request role is always
   * required.
   */
  readFallback?: boolean
  /** Attempts in total on serialization failure or deadlock; default 3. */
  maxAttempts?: number
  /** Depth limit of phases started by hooks; default 8. */
  maxDepth?: number
  /**
   * `statement_timeout` ceiling of a server read statement in milliseconds
   * (integer ≥ 1); default 15 000. A statement past it fails its part with
   * `command.timeout`.
   */
  readStatementTimeoutMs?: number
  /**
   * Time budget of one server read transaction, all its parts, in
   * milliseconds (integer ≥ 1000); default 15 000. A part not started
   * before it fails with `command.timeout`.
   */
  readBudgetMs?: number
  /**
   * Time budget of one `run` call, retries and their pauses included, in
   * milliseconds (integer ≥ 1000); default 60 000. A command past it rejects
   * with `command.timeout`.
   */
  commandBudgetMs?: number
  /**
   * Time budget of one call that runs application code and always rolls back
   * (`filling`), in milliseconds (integer ≥ 1000); default 5 000. At its
   * end the call rejects with `command.timeout` without waiting for the
   * application code, whose `ctx` is closed from then on.
   */
  trialBudgetMs?: number
  /**
   * Simultaneous calls of one user that run application code and always roll
   * back (`filling`), counted in this runtime (integer ≥ 1); default 4. A call
   * over it rejects with `command.busy` before a connection is taken.
   */
  maxConcurrentTrials?: number
  /**
   * `lock_timeout` of a command transaction in milliseconds (integer ≥ 1);
   * default 5 000. A lock wait past it rejects with `command.busy`.
   */
  lockTimeoutMs?: number
  /**
   * Signal phases of one command transaction, `ctx.run` phases included, that
   * each send a row signal (integer ≥ 1); default 90. The phases after it run
   * in signal merge mode: one `invalidate` per (scope, object) pair instead of
   * a signal per phase (`docs/architecture/realtime.md` «Злиття»). Keep it
   * below the channel history size, so the signals of one pair fit the history
   * and a short gap still recovers.
   */
  signalMergeThreshold?: number
  /**
   * Receives the diagnostic events of each runtime call as one batch, after
   * the call ended and outside its transaction; a sink failure never changes
   * the call. Default: every `warn` and `error` event as one JSON line on
   * `console.error`, without the operator cause.
   */
  diagnostics?: DiagnosticSink
  /**
   * The request context of the `start` call only (its events and the refusal
   * of a failed start carry this `requestId`); later calls take their context
   * from `withRequest`. Checked by the same parse as `withRequest`: an invalid
   * `requestId` rejects with `command.invalid` `request-id` before any
   * database call.
   */
  startRequest?: CallContext
}

/** Options of one {@link CommandRuntime.run} call. */
export interface CommandRunOptions {
  /**
   * A tabular section array of `update` replaces the section as given:
   * existing rows it leaves out are deleted. Without it (the default) such
   * rows must be named in `deleteIds`, or the phase fails with
   * `command.invalid` `reason: "tabular-rows-missing"`. `ctx.run` is always
   * strict. An operation with `deleteIds` under this option is
   * `command.invalid` with `path` `deleteIds`.
   */
  fullTabularArrays?: true
  /**
   * The row version epoch in which the caller got the `expectedVersion` of
   * the operations (`epoch` of a read or of a command result, 64 hex); one per
   * call. When it differs from the epoch of the database and at least one
   * operation has `expectedVersion`, the command rolls back and fails with
   * `command.conflict` `reason: "version"`, `object` of the first such
   * operation and no `currentVersion`. A phase that fails earlier because the
   * numbers differ gives the same code with `currentVersion`; that number
   * belongs to the epoch of the database at the refusal, so never compare it
   * with a version the caller holds. After either refusal read the row again
   * and retry with its version and epoch. Without the option only the version
   * numbers are compared.
   */
  versionEpoch?: string
}

/** The snapshot and its fingerprint, see {@link CommandRuntime.rightsSnapshot}. */
export interface RightsSnapshotValue {
  rightsVersion: string
  snapshot: RightsSnapshot
}

/** The outcome of one part of {@link CommandRuntime.readParts}. */
export type ReadPartOutcome =
  { ok: true; value: ReadPartValue } | { ok: false; error: CommandError }

/**
 * The result of {@link CommandRuntime.readParts}: the row version epoch of
 * its transaction (`null` without an epoch or without a transaction) and an
 * outcome per part, in request order.
 */
export interface ReadPartsResult {
  epoch: string | null
  items: ReadPartOutcome[]
}

/** Options of one {@link CommandRuntime.readParts} call. */
export interface ReadPartsOptions {
  /**
   * Called after each part that read its value, before the next part runs;
   * `"overflow"` stops the transaction there: the parts after it fail with
   * `command.unavailable` `reason: "batch-budget"` without running, and the
   * part keeps its value for the caller to cut or drop.
   */
  fit?: (index: number, value: ReadPartValue) => "accept" | "overflow"
}

/** A request of {@link CommandRuntime.report}; every reference is an `id`. */
export type ReportRequest = { report: string } & (
  | { variant: string; settings?: undefined }
  | { settings: ReportRequestSettings; variant?: undefined }
)

/** The command runtime of one catalog and database. */
export interface CommandRuntime {
  /**
   * The runtime catalog the runtime was created with: parsed by
   * `runtimeCatalogSchema`, the runtime's own deep-frozen copy.
   */
  readonly catalog: RuntimeCatalog
  /**
   * A view of this runtime whose calls carry the request: every event of a
   * call has `requestId`, and `traceId` and `spanId` from `traceparent`
   * (W3C Trace Context; an invalid one is ignored). Without a view the
   * runtime makes a UUID `requestId` per call. Synchronous; throws
   * `CommandFailure` `command.invalid` `reason: "request-id"` for a
   * `requestId` outside the field pattern (letters, digits, `.`, `_`, `-`,
   * 1 to 64). The view keeps its own copy of the checked values; its own
   * `withRequest` replaces the context.
   */
  withRequest(context: CallContext): CommandRuntime
  /** Runs an operation or a batch in one transaction; rejects with `CommandFailure`. */
  run(
    session: SessionClaims,
    input: Operation | readonly Operation[],
    options?: CommandRunOptions
  ): Promise<CommandResult>
  /**
   * Reads rows under the user request role, or through the fallback
   * path (P4 spec §6.11); rejects with `CommandFailure`.
   */
  read<Q extends ServerReadQuery>(
    session: SessionClaims,
    query: Q
  ): Promise<ReadResultOf<Q>>
  /**
   * Reads the parts in one `REPEATABLE READ READ ONLY` transaction
   * (`docs/architecture/data-read.md` «Транзакція й пакет»): every part sees
   * the same snapshot. An invalid part fails alone, before the database; past
   * the deadline a part and those after it fail with `command.timeout`; a
   * database error fails its part, and those after it fail with
   * `command.unavailable` `reason: "batch-aborted"` (or without a reason on a
   * lost connection). Rejects with `CommandFailure` for the whole request:
   * `command.unauthenticated`, `command.invalid` `reason: "batch-too-large"`
   * over `READ_BATCH_MAX` parts or `READ_BATCH_STATEMENTS_MAX` statements.
   */
  readParts(
    session: SessionClaims,
    parts: readonly ServerReadPart[],
    options?: ReadPartsOptions
  ): Promise<ReadPartsResult>
  /**
   * Forms a report: `report` is its `id`, with either `variant` (the `id` of a
   * declared variant) or the full `settings` by `id`. One `REPEATABLE READ
   * READ ONLY` transaction under the request role: the judgment of the rights
   * first, then one statement of numbers with every level for each chain of
   * rows across a chain of columns, from the root of its tree to a leaf, and one
   * of names per kind of the references. A number is final decimal text. Rejects with `CommandFailure`: `command.nested` from inside a
   * hook; `command.unauthenticated`; `command.forbidden` — for an anonymous
   * session and a project without rights functions before the database, naming
   * the report without the right `use` and the register when its source is
   * closed; `command.invalid` with the `path` in the request, `reason:
   * "too-many-groups"` over `REPORT_ROWS_MAX`, `REPORT_COLUMNS_MAX` or
   * `REPORT_CELLS_MAX`, and `path` names the rows, the columns or the part of
   * the settings that is too large; `command.timeout` past the
   * time budget of a read.
   *
   * The rows are a tree laid flat: the grand total first, a parent before its
   * children, siblings by `order`. A reference the reader may not see is a
   * `hiddenRef`: its numbers stay, its name is not given. `applied` tells what
   * the numbers were formed with.
   */
  report(session: SessionClaims, request: ReportRequest): Promise<ReportResult>
  /**
   * Asks the object for the values its form is missing: the defaults of a new
   * row, then its `filling` event. It writes nothing: one transaction that is
   * read only and always rolls back. The database judges the right of the write
   * (`create` with the scope, or `update` of the row) and `read` of the source
   * before any application code. The answer holds the changes only; it is empty
   * for a folder and when nothing changes. Rejects with `CommandFailure`:
   * `command.nested` from inside a hook; `command.unauthenticated`;
   * `command.forbidden` for an anonymous session, and `no-right` alike for a
   * hidden and a missing row, scope or source; `command.invalid` with the
   * `path`, or with `reason: "filling-without-modules"` on a host created with
   * `objectModules: "none"`; `command.busy` over `maxConcurrentTrials`;
   * `command.timeout` past `trialBudgetMs`; `command.internal` when the hook
   * throws or returns what the write would not take — the journal names it.
   */
  fill(session: SessionClaims, input: FillInput): Promise<FillAnswer>
  /**
   * The rights snapshot of the session's user and its `rightsVersion`
   * (`docs/architecture/client-data.md` «Кеш прав клієнта» «Знімок»), read as
   * a one-part batch: one `REPEATABLE READ READ ONLY` transaction, one
   * statement under the request role. An anonymous session gets the empty
   * snapshot without a database call. Rejects with `CommandFailure`:
   * `command.unauthenticated` for an invalid session; `command.invalid` when
   * the catalog has no rights functions; `command.internal` when the
   * function's output fails `rightsSnapshotSchema`.
   */
  rightsSnapshot(session: SessionClaims): Promise<RightsSnapshotValue>
  /**
   * The signal channels the session may subscribe to (реалтайм «Токени»), as
   * the `ChannelGrant` the token port of `simetra/server/signals` signs. One
   * `READ ONLY` transaction under the request role asks `current_user_id()`
   * and `signal_topic_allowed(<channel>, false)` for every channel.
   * `subject` is that user id, not the raw `sub`; `null` — an anonymous
   * session (no database call) or no valid user, and then no channels.
   * `channels` — the allowed ones, sorted, without duplicates. Rejects with
   * `CommandFailure`: `command.unauthenticated`; `command.invalid` before the
   * database — over 256 channels (`reason:
   * "batch-too-large"`) or a channel over `CENTRIFUGO_CHANNEL_MAX` UTF-8
   * bytes (`reason: "too-large"`, `path` — its index).
   */
  authorizeChannels(
    session: SessionClaims,
    channels: readonly string[]
  ): Promise<ChannelGrant>
  /**
   * The pre-check of an upload (platform spec §8.2 step 2): one `READ ONLY`
   * transaction under the request role asks `storage_headroom`, then, under
   * the storage role, reads the database binding string (`instance`: the
   * `storage_instance` uuid with the cluster `system_identifier`, the
   * database oid and the WAL timeline; never cached, so a promotion or a
   * restore of a live process is seen by the next upload). The caller passes
   * it to `FileStore.put` as option `instance`. Returns the limits of the
   * object's `storage` with the binding, or `null` — for a guest (no database
   * call), an unknown object or one without `storage`, a scope that does not
   * fit, and a refusal of the right or of the quota alike. The check is
   * necessary, not sufficient: `attachFile` judges the row. Rejects with
   * `CommandFailure`: `command.unauthenticated` for an invalid session; with
   * `FileStoreError` `no-binding` when the runtime has not created the
   * `storage_instance` row (it does so at start).
   */
  checkUpload(
    session: SessionClaims,
    input: CheckUploadInput
  ): Promise<UploadLimits | null>
  /**
   * Creates the row of an uploaded file (platform spec §8.2 step 4): one
   * transaction — `file_attach` with the size and type under the storage
   * role, then the `create` phase under the command role — with the retries
   * and the budget of `run`. Rejects with a `CommandFailure` whose error
   * carries `fate` (the diagnostic journal spec §5.3): only `not_applied`
   * proves the row was not written, so the caller deletes the bytes only
   * then; `unknown` (`COMMIT` sent and the session closed) and `applied` keep
   * them. The error `command.rejected` with `reason` `storage.<reason>` is a
   * storage refusal.
   */
  attachFile(
    session: SessionClaims,
    input: AttachFileInput
  ): Promise<CommandResult>
  /**
   * The reconciliation of the byte store with the database (platform spec
   * §8.2): the only sweep of bytes (the upload endpoint deletes only the bytes of its own attempt, on `fate: "not_applied"`). Refuses (deletes
   * nothing, `report.refused`) for a bucket of another database, a marker of a
   * copied or restored database, a database in recovery, or when the guard
   * trips. Rejects with `command.nested` from inside a hook.
   * A `FileStoreError` may arrive after a committed step (the pending sweep).
   * Its errors carry no `fate`: a failed reconciliation may have done part of
   * its work; a retry is safe.
   */
  reconcileFiles(
    store: FileStore,
    options: ReconcileOptions
  ): Promise<ReconcileReport>
  /**
   * The operator command that makes the first binding of a bucket to this
   * database: writes the marker only into a completely empty bucket and reads
   * it back; the same marker is a no-op, another database's marker or objects
   * without a marker are `FileStoreError` `foreign-bucket`. Uploads never bind
   * (`no-binding` on an unbound bucket). Refused with `in-recovery` on a
   * standby. Rejects with `command.nested` from inside a hook.
   * A retry after a `FileStoreError` is safe: the same marker is a no-op.
   */
  bindFileStore(store: FileStore): Promise<void>
  /**
   * The operator command after a legitimate restore (dump/restore, PITR, a
   * promoted replica): rewrites the bucket marker with the current binding of
   * this database. Only a marker of the same `storage_instance` uuid is
   * rewritten (`FileStoreError` `foreign-bucket` otherwise); refused with
   * `in-recovery` on a standby. Reads the binding fresh from the database.
   * Rejects with `command.nested` from inside a hook.
   * A retry after a `FileStoreError` is safe: the same marker is a no-op.
   */
  rebindFileStore(store: FileStore): Promise<void>
  /**
   * Accepts an invitation by its secret (invitations spec §5) in a command
   * transaction of its own. The origin is checked first: a foreign origin
   * and `inProcess` alike are `command.forbidden` `reason: "origin"`, before
   * the database. Rejects with `CommandFailure` before the database:
   * `command.invalid` in a catalog without invitations, `command.forbidden`
   * for a session without a user (invalid, no `sub`), an anonymous one or
   * one with the `act` claim,
   * `invitation.invalid` for a secret that is not 43 base64url characters.
   * The database answer is committed whatever it is, then mapped: an unknown,
   * expired, used or changed secret and an issuer who no longer covers the
   * acceptance alike — `invitation.invalid`;
   * `invitation.already-member`; `invitation.rate-limited`;
   * `command.forbidden` when the database sees no actor. Every error carries
   * `fate`; such a refusal after the commit is `not_applied`: the commit never
   * holds the membership, only the attempt count (`invitation.rate-limited` —
   * a later retry may pass) and a deleted invitation.
   */
  acceptInvitation(
    session: SessionClaims,
    secret: string,
    origin: RequestOrigin
  ): Promise<AcceptedInvitation>
  /**
   * The scopes the session's user is a member of (invitations spec §7):
   * `rights_my_scopes()` and the root row of each scope, read in one
   * `REPEATABLE READ READ ONLY` transaction under the request role; a root
   * the user cannot read is `null`. `inProcess` is allowed, as for reads. An
   * anonymous session gets `[]` without a database call. Rejects with
   * `CommandFailure`: `command.forbidden` `reason: "origin"`,
   * `command.unauthenticated` for an invalid session. It does not depend on
   * the `invitations` key: a scope membership exists without invitations too
   * (a root creator).
   */
  workspaces(
    session: SessionClaims,
    origin: RequestOrigin
  ): Promise<Workspace[]>
  /**
   * Enrolls a machine principal by its entry key (principal keys spec §5.3):
   * consumes the entry key and rebinds the principal to one new permanent
   * key — every live permanent key of it is revoked — in a short command
   * transaction without claims. Rejects with `CommandFailure` before the
   * database: `command.invalid` in a catalog without principal keys,
   * `principal.invalid-key` for a key that is not `smk_` and 43 base64url
   * characters. The database answer is committed whatever it is (a consumed
   * entry key stays consumed), then an unknown, expired, consumed or revoked
   * entry key and an issuer who no longer holds `fullAccess` at the
   * principal's level alike are `principal.invalid-key`. The permanent key
   * is in the result once and nowhere else. Every error carries `fate`; the
   * refusal after the commit is `not_applied`: no permanent key is held, but
   * the consumed entry key stays consumed — a retry needs a new entry key.
   */
  principalEnroll(entryKey: string): Promise<PrincipalEnrollment>
  /**
   * The session claims of a machine principal by its permanent key
   * (principal keys spec §5.4): `sub`, `principal_key` (the hex `sha256` of
   * the key) and the provider's anonymous claim set to `false`. One
   * `READ ONLY` transaction under the command role without claims. Rejects
   * with `CommandFailure`: `command.invalid` without principal keys;
   * `principal.invalid-key` for a key not of the form (before the
   * database), unknown, revoked or expired, an entry key, or a principal
   * that is not a valid `machine`.
   */
  principalSession(key: string): Promise<SessionClaims>
  /**
   * The session claims of a system executor (principal keys spec §5.4):
   * `sub` = `userId`, `system: true` and the provider's anonymous claim set
   * to `false`, without a database call. The database judges the kind on
   * every statement: a `userId` that is not a valid `system` user gets
   * `command.unauthenticated` from a command. For host code only, never for
   * an entry that accepts requests from outside. `options.initiator` names
   * who started the work (`{ userId?, job? }`, at least one); the claims carry
   * a validated copy, and the call events of the session name it in
   * `actor.initiator`. Rejects with `command.invalid` without principal keys,
   * and with `command.invalid` `reason: "initiator"` for an initiator that
   * `initiatorSchema` refuses.
   */
  systemSession(
    userId: string,
    options?: { initiator?: Initiator }
  ): Promise<SessionClaims>
  /**
   * The key log of a principal, without hashes (principal keys spec §5.3):
   * one `READ ONLY` transaction under the command role with the session's
   * claims. The principal itself or an actor with `administerRights` at the
   * principal's level reads it; anyone else gets `command.forbidden`
   * `no-right`. Rejects with `CommandFailure` before the database:
   * `command.invalid` without principal keys or for a `userId` that is not
   * a UUID, `command.unauthenticated` for an invalid session,
   * `command.forbidden` for a session with the `act` claim.
   */
  principalKeys(
    session: SessionClaims,
    userId: string
  ): Promise<PrincipalKeyRecord[]>
}

/** The result of {@link CommandRuntime.principalEnroll}. */
export interface PrincipalEnrollment {
  keyId: string
  /** The new permanent key: shown here once. */
  key: string
  /** The end of the key, as the database clock set it. */
  expiresAt: string
  /** The session claims of the key, as `principalSession` gives them. */
  claims: SessionClaims
}

/** One key of {@link CommandRuntime.principalKeys}: never the key or its hash. */
export type PrincipalKeyRecord = z.infer<typeof principalKeyRecordSchema>

// Рядок журналу ключів у формі API (camelCase, як `keyId` рядка видачі);
// строки — текстом `jsonb`, як `expiresAt` видачі.
const principalKeyRecordSchema = z.strictObject({
  id: z.guid(),
  kind: z.enum(PRINCIPAL_KEY_KINDS),
  issuedBy: z.guid(),
  entryKeyId: z.guid().nullable(),
  issuedAt: z.string().min(1),
  expiresAt: z.string().min(1),
  revokedBy: z.guid().nullable(),
  revokedAt: z.string().min(1).nullable(),
})

/** The membership an accepted invitation created. */
export interface AcceptedInvitation {
  /** The scope kind id. */
  scopeKind: string
  scope: string
  /** The member row id. */
  member: string
}

/** One scope of {@link CommandRuntime.workspaces}. */
export interface Workspace {
  /** The scope kind id. */
  scopeKind: string
  scope: string
  /** The user's member row id. */
  member: string
  /** The root row of the scope by logical names; `null` — not readable. */
  root: Record<string, unknown> | null
}

// Межа каналів одного виклику `authorizeChannels`.
const AUTHORIZE_CHANNELS_MAX = 256

/** The request role of `purpose` the server reads under (P4 spec Рт18). */
export function readRoleOf(purpose: RequestRolePurpose = "user"): string {
  return PROVIDER_API_ROLES[purpose]
}

/**
 * The kind of a session by the anonymous claim of the provider
 * (`PROVIDER_IDENTITY_SOURCES.anonymousClaim`): `true` or `"true"` —
 * `"anonymous"`, `false` or `"false"` — `"user"`, any other value or none —
 * `"invalid"`.
 */
export function sessionKind(
  claims: SessionClaims
): "user" | "anonymous" | "invalid" {
  const claim = PROVIDER_IDENTITY_SOURCES.anonymousClaim
  // Лише власний ключ: claim, успадкований від прототипу, — не claim сесії.
  const value: unknown = Object.hasOwn(claims, claim)
    ? (claims as Record<string, unknown>)[claim]
    : undefined
  // Текстова форма — як судить SQL (`->> … = 'true'`): інакше SQL бачив би
  // гостя під роллю користувача. Предикат — один із відмовою службових claims.
  if (isAnonymousClaimValue(value)) return "anonymous"
  if (value === false || value === "false") return "user"
  // Відсутній claim — відмова, а не користувач: адаптер host-а, що забув
  // claim, інакше тихо дав би анонімові права користувача.
  return "invalid"
}

/** Вид сесії для запиту; недійсна сесія — відмова до будь-якого I/O. */
function checkedKind(session: SessionClaims): "user" | "anonymous" {
  let kind: ReturnType<typeof sessionKind>
  try {
    kind = sessionKind(session)
  } catch {
    // Claims, читання яких кидає, — збій викликача, а не відмова сесії.
    throw new CommandFailure({ code: "command.internal" })
  }
  if (kind === "invalid") {
    throw new CommandFailure({ code: "command.unauthenticated" })
  }
  return kind
}

/**
 * Ключ модуля — `"<kind>.<name>"` об'єкта каталогу. Об'єкт із файлом модуля
 * мусить мати його в мапі: забутий модуль інакше мовчки не виконувався б.
 * Зайвий у мапі виконується, тож правила не губить. Подія `filling` звіряється
 * в обидва боки: без функції форма мовчки лишилась би порожньою, а функція без
 * оголошення ніколи не виконалась би. Так само поля звіту, які рахує код:
 * `checkReportModule`. Модулі об'єктів і звітів вертає нарізно: хуки фази шукають
 * лише серед перших.
 */
function checkModules(
  catalog: RuntimeCatalog,
  modules: ObjectModules
): Pick<RuntimeState, "objectModules" | "reportModules"> {
  const reports = catalog.reports ?? []
  for (const report of reports) checkReportModule(report, modules)
  const names = new Set(reports.map(reportName))
  const given = (isOfReport: boolean) =>
    Object.fromEntries(
      Object.entries(modules).filter(([name]) => names.has(name) === isOfReport)
    )
  const own = given(false) as RuntimeState["objectModules"]
  for (const [name, module] of Object.entries(own)) {
    if (!catalog.objects.some((o) => `${o.kind}.${o.name}` === name)) {
      throw new Error(
        `objectModules: unknown object "${name}". A key is "<kind>.<name>" of an object or a report of the runtime catalog. ` +
          "Correct the key, or generate the catalogs from the current metadata. [object-modules.unknown-object]"
      )
    }
    // Збірка дає `undefined` там, де файл модуля не має `export default`.
    if (typeof (module as unknown) !== "object" || module === null) {
      throw new Error(
        `objectModules: the module of "${name}" is not an object. The generated map takes the default export of the module file. ` +
          `Write "export default defineObjectModule<…>({ … })" in the module file of "${name}". [object-modules.no-default]`
      )
    }
    for (const [key, hook] of Object.entries(module)) {
      if (
        !(OBJECT_MODULE_KEYS as readonly string[]).includes(key) ||
        typeof hook !== "function"
      ) {
        throw new Error(
          `objectModules: unknown hook "${name}.${key}". A module holds only functions named ${OBJECT_MODULE_KEYS.join(", ")}. ` +
            "Rename or remove the key. [object-modules.unknown-hook]"
        )
      }
    }
  }
  for (const object of catalog.objects) {
    const name = `${object.kind}.${object.name}`
    if (object.hasModule === true && !Object.hasOwn(own, name)) {
      throw new Error(
        `objectModules: "${name}" has a module file, and no module is given for it. ` +
          "A host runs every hook the application has; without the module its rules would be skipped silently. " +
          `Pass objectModules of the generated object-modules.server.ts; a host without application code passes objectModules: "none". [object-modules.module-missing]`
      )
    }
    const declared = object.filling !== undefined
    if (declared === (own[name]?.filling !== undefined)) continue
    throw new Error(
      declared
        ? `objectModules: "${name}" declares the event "filling", and no function handles it. ` +
            "Every declared event has a function in the module of its object. " +
            `Pass the module of "${name}" with "filling"; a host without application code passes objectModules: "none". [object-modules.filling-missing]`
        : `objectModules: the module of "${name}" has "filling", and the object does not declare this event. ` +
            "A function runs only for an event the metadata declares. " +
            `Add { "event": "filling" } to "events" of "${name}" and generate the catalogs, or remove the function. [object-modules.filling-undeclared]`
    )
  }
  return {
    objectModules: own,
    reportModules: given(true) as RuntimeState["reportModules"],
  }
}

/**
 * Поля звіту, які рахує код, і функції його модуля — один перелік імен: без
 * функції поле відмовило б уже людині, а зайва ніколи не виконалась би.
 */
function checkReportModule(
  report: RuntimeReport,
  modules: ObjectModules
): void {
  const name = reportName(report)
  const fields = report.fields.flatMap((field) =>
    "computed" in field ? [field.name] : []
  )
  if (!Object.hasOwn(modules, name)) {
    if (fields.length === 0) return
    throw new Error(
      `objectModules: "${name}" has the field "${fields[0]}" computed by code, and no module is given for the report. ` +
        "A host computes every field with computed that its reports declare. " +
        `Pass objectModules of the generated object-modules.server.ts; a host without application code passes objectModules: "none". [object-modules.module-missing]`
    )
  }
  const module: unknown = modules[name]
  if (typeof module !== "object" || module === null)
    throw new Error(
      `objectModules: the module of "${name}" is not an object. The generated map takes the default export of the module file. ` +
        `Write "export default defineReportModule({ fields: { … } })" in the module file of "${name}". [object-modules.no-default]`
    )
  const { fields: given = {} } = module as Partial<ReportModule>
  const wrong =
    Object.keys(module).find(
      (key) => !(REPORT_MODULE_KEYS as readonly string[]).includes(key)
    ) ??
    (typeof given !== "object" || given === null
      ? "fields"
      : Object.entries(given)
          .filter(([, code]) => typeof code !== "function")
          .map(([key]) => `fields.${key}`)[0])
  if (wrong !== undefined)
    throw new Error(
      `objectModules: "${name}.${wrong}" is not a function of a field. The module of a report holds only { fields: { <field>({ ctx, ids }) { … } } }. ` +
        "Rename or remove the key. [object-modules.unknown-hook]"
    )
  const missing = fields.find((field) => !Object.hasOwn(given, field))
  if (missing !== undefined)
    throw new Error(
      `objectModules: the field "${missing}" of "${name}" is computed by code, and the module has no function for it. ` +
        "Every field with computed has a function of the same name in fields of the module. " +
        `Add ${missing}({ ctx, ids }) { … } to fields of defineReportModule, or remove the field and generate the catalogs. [object-modules.report-field-missing]`
    )
  const extra = Object.keys(given).find((field) => !fields.includes(field))
  if (extra !== undefined)
    throw new Error(
      `objectModules: the module of "${name}" computes "${extra}", and the report has no such field with computed. ` +
        "A function runs only for a field the metadata declares. " +
        `Add { "name": "${extra}", "computed": { "of": ["<dimension>"], "type": { … } } } to fields of "${name}" and generate the catalogs, or remove the function. [object-modules.report-field-undeclared]`
    )
}

// Читання частин: один знімок на всі; транзакція лише для читання на цьому
// рівні помилок серіалізації не дає.
// Факти ролі входу судять `session_user`, а не ім'я: `'MEMBER'` бачить саму
// роль і будь-яке членство, зокрема без успадкування — `SET ROLE` однаково
// дає владу ролі. Відсутня роль дає `false`, а не `42704`: підзапити з
// `COALESCE` і `EXISTS`. Членство в `pg_database_owner` Postgres дає неявно
// власникові поточної бази, тож факт ловить і вхід, що володіє базою.
const LOGIN_FACTS = `SELECT
  COALESCE((SELECT pg_catalog.pg_has_role(session_user, n.nspowner, 'MEMBER')
            FROM pg_catalog.pg_namespace n WHERE n.nspname = $1), false)
    OR COALESCE((SELECT pg_catalog.pg_has_role(session_user, o.oid, 'MEMBER')
                 FROM pg_catalog.pg_roles o WHERE o.rolname = $2), false) AS owner,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolsuper
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS superuser,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolbypassrls
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS bypassrls,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolcreaterole
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS createrole,
  EXISTS (SELECT FROM pg_catalog.pg_roles x
          WHERE x.rolname IN ('pg_execute_server_program', 'pg_read_server_files', 'pg_write_server_files')
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS server_files,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolname = 'pg_read_all_data'
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS read_all_data,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolname = 'pg_write_all_data'
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS write_all_data,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolname = 'pg_database_owner'
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS database_owner,
  EXISTS (SELECT FROM pg_catalog.pg_roles x WHERE x.rolname = ANY ($3::text[])
          AND pg_catalog.pg_has_role(session_user, x.oid, 'MEMBER')) AS provider_login`
// Колонка факту → причина відмови, у порядку пріоритету причин.
const LOGIN_FACT_REASONS = [
  ["owner", PRIVILEGED_LOGIN_REASONS.owner],
  ["superuser", PRIVILEGED_LOGIN_REASONS.superuser],
  ["bypassrls", PRIVILEGED_LOGIN_REASONS.bypassRls],
  ["createrole", PRIVILEGED_LOGIN_REASONS.createRole],
  ["server_files", PRIVILEGED_LOGIN_REASONS.serverFiles],
  ["read_all_data", PRIVILEGED_LOGIN_REASONS.readAllData],
  ["write_all_data", PRIVILEGED_LOGIN_REASONS.writeAllData],
  ["database_owner", PRIVILEGED_LOGIN_REASONS.databaseOwner],
  ["provider_login", PRIVILEGED_LOGIN_REASONS.providerLogin],
] as const

const LOGIN_FACTS_PARAMS = [
  PLATFORM_SCHEMA,
  PROVIDER_OWNER_ROLES,
  textArray(PROVIDER_LOGIN_ROLES),
]

/**
 * Причина відмови за рядком фактів; `null` — жодного факту. Відповідь не з
 * `t`/`f` — `undefined`: гейт не пропускає того, чого не зміг прочитати.
 */
function privilegedReason(
  row: Record<string, unknown> | undefined
): string | null | undefined {
  if (row === undefined) return undefined
  if (
    LOGIN_FACT_REASONS.some(
      ([column]) => row[column] !== "t" && row[column] !== "f"
    )
  )
    return undefined
  return LOGIN_FACT_REASONS.find(([column]) => row[column] === "t")?.[1] ?? null
}

// Членство в ролі — факт, а не відповідь на помилку: відсутня роль дає
// `false` (`COALESCE` над порожнім підзапитом), а не `42704`, тож другої
// транзакції немає. `SET` — вимога `SET LOCAL ROLE`, а не наслідування.
const MEMBER = `SELECT COALESCE((SELECT pg_catalog.pg_has_role(session_user, r.oid, 'SET')
            FROM pg_catalog.pg_roles r WHERE r.rolname = $1), false) AS member`
// Застосований каталог — факти про схему й функцію, а не `3F000`/`42883`.
// `to_regprocedure` без `USAGE` на схемі кидає `42501`, тож `pg_namespace` і
// `pg_proc`; виклик функції — лише коли вона є.
const APPLIED_FACTS = `SELECT
  EXISTS (SELECT FROM pg_catalog.pg_namespace n WHERE n.nspname = $1) AS schema_exists,
  EXISTS (SELECT FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = $1 AND p.proname = $2 AND p.pronargs = 0) AS function_exists`
const APPLIED_CATALOG = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(APPLIED_RUNTIME_CATALOG_FUNCTION_NAME)}() AS applied`
// Межі повтору, глибини й часу читання — помилка конфігурації host-а, як і
// каталог; 0 для часу вимкнув би межу, тож теж відмова.
const limitSchema = z.int().min(1).optional()
// Бюджет менший за секунду не вміщує й одного кругового запиту з запасом.
const budgetSchema = z.int().min(1000).optional()

/**
 * Створення рантайму — одна транзакція `READ ONLY` на оболонці (режим
 * `start`): факти ролі входу, членство в кожній ролі запиту й у ролі
 * сховища, роль команд, застосований каталог рантайму. `applied` — відповідь
 * функції каталогу як є (`jsonb` текстом); `null` — рядка marker немає чи
 * схеми платформи немає, `undefined` — функції немає. Керування через
 * помилки немає: кожна відповідь — факт запиту.
 */
async function inspect(
  database: CommandDatabase,
  roles: Readonly<Record<RequestRolePurpose, string>>
): Promise<{
  members: Record<RequestRolePurpose, boolean>
  applied: string | null | undefined
}> {
  return inStartTransaction({ database }, async ({ send, asRole, record }) => {
    const anomaly = (what: string): CommandFailure => {
      record(anomalyDetail(`runtime check answered ${what}`))
      return new CommandFailure({ code: "command.internal" })
    }
    // Першим оператором: привілейована роль входу відмовляє раніше, ніж
    // рантайм щось про базу вирішив.
    const facts = (await send(statement(LOGIN_FACTS, ...LOGIN_FACTS_PARAMS)))
      .rows[0]
    const reason = privilegedReason(facts)
    if (reason === undefined) throw anomaly("no login facts")
    if (reason !== null) {
      throw new CommandFailure({ code: "command.privileged-login", reason })
    }
    const isMember = async (role: string) =>
      (await send(statement(MEMBER, role))).rows[0]?.member === "t"
    // Ролі без членства за замовчуванням: його доводить лише відповідь бази.
    const members: Record<RequestRolePurpose, boolean> = {
      user: false,
      anonymous: false,
    }
    for (const [purpose, role] of Object.entries(roles) as [
      RequestRolePurpose,
      string,
    ][]) {
      members[purpose] = await isMember(role)
    }
    // Роль сховища: без членства рантайм не стартує, а не падає на першому
    // завантаженні (І20). Першою, бо `SET LOCAL ROLE` замінює поточну роль, а
    // каталог далі читає роль команд.
    if (!(await isMember(PLATFORM_ROLES.files))) {
      throw new CommandFailure({
        code: "command.read-role-missing",
        role: PLATFORM_ROLES.files,
      })
    }
    await asRole("files")
    await asRole("command")
    const present = (
      await send(
        statement(
          APPLIED_FACTS,
          PLATFORM_SCHEMA,
          APPLIED_RUNTIME_CATALOG_FUNCTION_NAME
        )
      )
    ).rows[0]
    const known = (v: unknown) => v === "t" || v === "f"
    if (!known(present?.schema_exists) || !known(present?.function_exists)) {
      throw anomaly("no catalog facts")
    }
    if (present!.schema_exists === "f") return { members, applied: null }
    if (present!.function_exists === "f") return { members, applied: undefined }
    const applied = (await send(statement(APPLIED_CATALOG))).rows[0]?.applied
    // Функція повертає рядок завжди (`NULL` без marker): відповідь без рядка
    // чи не текстом — аномалія, а не «не застосовано».
    if (typeof applied !== "string" && applied !== null) {
      throw anomaly("no catalog")
    }
    return { members, applied }
  }).then(valueOrThrow)
}

/**
 * Суд застосованого каталогу (П4 §6.3) — після `COMMIT`: транзакція перевірки
 * не тримає з'єднання, поки суддя розбирає каталог. Шляху старту без суду
 * немає: кожна відповідь, крім сумісного каталогу, — відмова.
 */
function judgeApplied(
  catalog: RuntimeCatalog,
  answer: string | null | undefined
): void {
  if (answer === null) mismatch(catalog, MODEL_MISMATCH_REASONS.notApplied)
  if (answer === undefined) {
    mismatch(catalog, MODEL_MISMATCH_REASONS.catalogNotRecorded)
  }
  // Порт віддає `jsonb` текстом; обгортка `{"catalog": …}` — форма функції,
  // інша — аномалія бази, а не «не записано». Текст, що не є JSON, — та сама
  // аномалія: сирий `SyntaxError` обійшов би журнал і `command.internal`.
  let wrapper: unknown
  try {
    wrapper = JSON.parse(answer)
  } catch {
    wrapper = undefined
  }
  if (
    typeof wrapper !== "object" ||
    wrapper === null ||
    Array.isArray(wrapper) ||
    !("catalog" in wrapper)
  ) {
    currentCall().write(
      anomalyDetail("runtime check answered no catalog wrapper")
    )
    throw new CommandFailure({ code: "command.internal" })
  }
  const applied = wrapper.catalog
  if (applied === null) {
    mismatch(catalog, MODEL_MISMATCH_REASONS.catalogNotRecorded)
  }
  const verdict = judgeCatalogCompatibility(catalog, applied)
  if (verdict.status === "incompatible") {
    // Каталог може не розбиратися схемою (`format`): хеш — лише рядком.
    const hash = (applied as { snapshotHash?: unknown } | null)?.snapshotHash
    mismatch(
      catalog,
      MODEL_MISMATCH_REASONS.incompatible,
      typeof hash === "string" ? hash : null,
      verdict
    )
  }
}

function mismatch(
  catalog: RuntimeCatalog,
  reason: string,
  applied: string | null = null,
  place: { section?: keyof RuntimeCatalog; id?: string } = {}
): never {
  const error: CommandError = {
    code: "command.model-mismatch",
    reason,
    ...(place.section === undefined ? {} : { section: place.section }),
    ...(place.id === undefined ? {} : { id: place.id }),
    hashes: { catalog: catalog.snapshotHash, applied },
  }
  throw new CommandFailure(error)
}

/**
 * Creates the command runtime (P4 spec §6.5): validates the catalog and the
 * object modules, checks the facts of the login role, the request-role
 * membership and reads the applied runtime catalog in one read-only
 * transaction, then judges the catalog compatible with the applied one.
 * Rejects with `CommandFailure` (`command.privileged-login`,
 * `command.model-mismatch`, `command.read-role-missing`, …); an invalid
 * catalog or module map throws before any database call.
 */
export async function createCommandRuntime(
  options: CommandRuntimeOptions
): Promise<CommandRuntime> {
  // Власна копія: обробник конверта бере з неї `serverHash` і `version`, тож
  // зміна об'єкта host-а після створення не розвела б їх з тим, що рантайм
  // перевірив проти бази.
  const catalog = deepFreeze(
    structuredClone(runtimeCatalogSchema.parse(options.catalog))
  )
  const modules = options.objectModules ?? {}
  const checked =
    modules === "none"
      ? { objectModules: {}, reportModules: undefined }
      : checkModules(catalog, modules)
  const maxAttempts = limitSchema.parse(options.maxAttempts) ?? 3
  const maxDepth = limitSchema.parse(options.maxDepth) ?? 8
  const readTimeout =
    limitSchema.parse(options.readStatementTimeoutMs) ?? 15_000
  const readBudgetMs = budgetSchema.parse(options.readBudgetMs) ?? 15_000
  const budgetMs = budgetSchema.parse(options.commandBudgetMs) ?? 60_000
  const trialBudgetMs = budgetSchema.parse(options.trialBudgetMs) ?? 5_000
  const trialLimit = callLimit(
    limitSchema.parse(options.maxConcurrentTrials) ?? 4
  )
  const lockTimeoutMs = limitSchema.parse(options.lockTimeoutMs) ?? 5_000
  const signalMergeThreshold =
    limitSchema.parse(options.signalMergeThreshold) ?? SIGNAL_MERGE_THRESHOLD
  const sink = options.diagnostics ?? defaultSink
  const startRequest =
    options.startRequest === undefined
      ? undefined
      : checkedRequest(options.startRequest)
  // Створення рантайму — виклик `start`: перевірка, суд каталогу й рядок
  // екземпляра пишуть у його пакет, доставлений і тоді, коли старт відмовив.
  const state = await inCall(
    sink,
    () =>
      start(options.database, options, catalog, checked, {
        maxAttempts,
        maxDepth,
        readTimeout,
        readBudgetMs,
        budgetMs,
        trialBudgetMs,
        trialLimit,
        lockTimeoutMs,
        signalMergeThreshold,
      }),
    {
      method: "start",
      fate: "outside",
      objectIdOf: objectIdOf(catalog),
      ...(startRequest === undefined ? {} : { request: startRequest }),
    }
  )
  return runtimeOf(state, sink)
}

/** Межі рантайму з опцій, уже перевірені. */
type Limits = Pick<
  RuntimeState,
  | "maxAttempts"
  | "maxDepth"
  | "readTimeout"
  | "readBudgetMs"
  | "budgetMs"
  | "trialBudgetMs"
  | "trialLimit"
  | "lockTimeoutMs"
  | "signalMergeThreshold"
>

/** Звернення до бази на створенні рантайму: усе — в одному виклику `start`. */
async function start(
  database: CommandDatabase,
  options: Pick<CommandRuntimeOptions, "defer" | "readFallback">,
  catalog: RuntimeCatalog,
  modules: Pick<RuntimeState, "objectModules" | "reportModules">,
  limits: Limits
): Promise<RuntimeState> {
  const roles = {
    user: readRoleOf("user"),
    anonymous: readRoleOf("anonymous"),
  }
  const { members, applied } = await inspect(database, roles)
  judgeApplied(catalog, applied)
  if (!members.user && options.readFallback !== true) {
    throw new CommandFailure({
      code: "command.read-role-missing",
      role: roles.user,
    })
  }
  // Запасного шляху для аноніма немає: роль команд читала б гостя
  // від імені користувача.
  if (!members.anonymous) {
    throw new CommandFailure({
      code: "command.read-role-missing",
      role: roles.anonymous,
    })
  }
  const state: RuntimeState = {
    database,
    catalog,
    ...modules,
    defer: options.defer,
    ...limits,
    readRoles: {
      // Явний запасний шлях — читання користувача під роллю команд.
      user: members.user ? roles.user : undefined,
      anonymous: roles.anonymous,
    },
  }
  if (catalog.objects.some((o) => o.storage !== undefined))
    await ensureInstanceRow(state)
  return state
}

/**
 * Методи рантайму над готовим станом: кожен — окремий виклик зі своїм
 * `callId` і пакетом журналу (спека журналу «Сервер» §5.2).
 */
function runtimeOf(
  state: RuntimeState,
  sink: DiagnosticSink,
  request?: CallRequest
): CommandRuntime {
  const { catalog } = state
  const reconcileOf = (
    store: FileStore,
    options: ReconcileOptions
  ): Promise<ReconcileReport> => {
    rejectNested()
    return reconcile(
      catalog.objects.filter((o) => o.storage !== undefined).map((o) => o.id),
      reconcileSource(state),
      store,
      options
    )
  }
  const methods: Pick<CommandRuntime, RuntimeMethod> = {
    // Анонімна команда йде далі: її судить `current_user_id()` = `NULL`.
    run: async (session, input, options) => {
      checkedKind(session)
      return runCommand(
        state,
        session,
        input,
        options?.fullTabularArrays === true,
        options?.versionEpoch
      )
    },
    // Одиночне читання — пакет з однієї частини: та сама транзакційна
    // дисципліна; відмова частини — відмова читання.
    read: async <Q extends ServerReadQuery>(
      session: SessionClaims,
      query: Q
    ) => {
      const { items } = await readParts(
        state,
        session,
        [{ type: "query", query }],
        undefined
      )
      const item = items[0]!
      if (!item.ok) throw new CommandFailure(item.error)
      // Форму результату задає форма запиту; без `known` маркерів нема.
      return item.value as ReadResultOf<Q>
    },
    readParts: (session, parts, options) =>
      readParts(state, session, parts, options),
    report: (session, request) => report(state, session, request),
    fill: async (session, input) => {
      rejectNested()
      // Гість запису не має, тож і чернетки, яку заповнювати.
      if (checkedKind(session) === "anonymous")
        throw new CommandFailure({ code: "command.forbidden" })
      return runFill(state, session, input)
    },
    rightsSnapshot: async (session) => {
      const { items } = await readParts(
        state,
        session,
        [{ type: "rights" }],
        undefined
      )
      const item = items[0]!
      if (!item.ok) throw new CommandFailure(item.error)
      // Без `known` знімок іде завжди.
      return item.value as RightsSnapshotValue
    },
    authorizeChannels: (session, channels) =>
      authorizeChannels(state, session, channels),
    checkUpload: (session, input) => checkUpload(state, session, input),
    attachFile: async (session, input) => {
      checkedKind(session)
      const prepared = prepareAttach(catalog, input)
      return runAttach(state, session, prepared.operation, prepared.attach)
    },
    reconcileFiles: (store, options) => reconcileOf(store, options),
    bindFileStore: async (store) => {
      rejectNested()
      if (await inRecovery(state))
        throw new FileStoreError(
          "in-recovery",
          "the database is in recovery: bind on the primary"
        )
      await store.bind(await fileInstance(state))
    },
    rebindFileStore: async (store) => {
      rejectNested()
      if (await inRecovery(state))
        throw new FileStoreError(
          "in-recovery",
          "the database is in recovery: rebind on the primary"
        )
      await store.rebind(await fileInstance(state))
    },
    acceptInvitation: (session, secret, origin) =>
      acceptInvitation(state, session, secret, origin),
    workspaces: (session, origin) => workspaces(state, session, origin),
    principalEnroll: (entryKey) => principalEnroll(state, entryKey),
    principalSession: (key) => principalSession(state, key),
    systemSession: async (userId, options) => {
      rejectNested()
      const initiator = checkedInitiator(options?.initiator)
      requirePrincipalKeys(state)
      return serviceSession(userId, {
        system: true,
        ...(initiator === undefined ? {} : { initiator }),
      })
    },
    principalKeys: (session, userId) => principalKeys(state, session, userId),
  }
  return {
    catalog,
    ...inCalls(sink, state.catalog, methods, request),
    withRequest: (context) => runtimeOf(state, sink, checkedRequest(context)),
  }
}

/** Ключі `CommandRuntime`, що є викликами: без `catalog` і `withRequest`. */
export type RuntimeMethod = Exclude<
  keyof CommandRuntime,
  "catalog" | "withRequest"
>

/** Лічильники результату виклику (Р-Ж2-8); непрочитане відкидає подія. */
type CountsOf = (
  args: readonly unknown[],
  value: unknown
) => NonNullable<DiagnosticEvent["counts"]>

/** Про що виклик: об'єкт і стала причина, без значень входу. */
type SubjectOf = (
  args: readonly unknown[]
) => ReturnType<NonNullable<CallSpec["subjectOf"]>>

/**
 * Рядок на метод (Р-Ж2-8): повноту тримає `Record` — метод без рядка не
 * компілюється. Атрибуцію визначає лише `claimsText`, не таблиця. `fate` —
 * клас методу для долі запису (спека журналу «Сервер» §5.3): методи режиму
 * `write` і ті, чия оголошена відмова за контрактом іде після коміту.
 */
export const RUNTIME_METHODS: Record<
  RuntimeMethod,
  { fate: MethodFate; counts?: CountsOf; subject?: SubjectOf }
> = {
  run: {
    fate: "write",
    counts: ([, input], value) => {
      const result = value as CommandResult
      return {
        operations: Array.isArray(input) ? input.length : 1,
        phases: result.changes.length,
        rows: result.operations.filter(({ row }) => row !== null).length,
      }
    },
  },
  read: { fate: "outside" },
  readParts: {
    fate: "outside",
    counts: ([, parts], value) => ({
      parts: (parts as readonly unknown[]).length,
      partsFailed: (value as ReadPartsResult).items.filter((i) => !i.ok).length,
    }),
  },
  report: {
    fate: "outside",
    counts: (_, value) => ({
      rows: (value as ReportResult).parts.reduce(
        (sum, part) => sum + part.rows.length,
        0
      ),
    }),
  },
  fill: {
    fate: "outside",
    subject: ([, input]) => {
      const { object, cause } = input as FillInput
      return { object, reason: cause?.type }
    },
  },
  rightsSnapshot: { fate: "outside" },
  authorizeChannels: { fate: "outside" },
  checkUpload: { fate: "outside" },
  attachFile: { fate: "write" },
  // Звірка — поза моделлю: її помилка означає, що частину могло виконано, а
  // повтор безпечний (§5.3).
  reconcileFiles: { fate: "outside" },
  bindFileStore: { fate: "outside" },
  rebindFileStore: { fate: "outside" },
  acceptInvitation: { fate: "write-refusal-after-commit" },
  workspaces: { fate: "outside" },
  principalEnroll: { fate: "write-refusal-after-commit" },
  principalSession: { fate: "outside" },
  systemSession: { fate: "outside" },
  principalKeys: { fate: "outside" },
}

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/

/**
 * Розбір контексту запиту без винятку (Р-Ж3-2): власна копія примітивів, або
 * `undefined`, коли `requestId` недійсний чи контекст не читається.
 * Недійсний `traceparent` — подія без `traceId` і `spanId`.
 */
export function parsedRequest(context: unknown): CallRequest | undefined {
  let requestId: unknown
  let traceparent: unknown
  try {
    const source = context as CallContext
    requestId = source.requestId
    traceparent = source.traceparent
  } catch {
    return undefined
  }
  if (
    typeof requestId !== "string" ||
    !diagnosticEventSchema.shape.requestId.safeParse(requestId).success
  ) {
    return undefined
  }
  const parts =
    typeof traceparent === "string" ? TRACEPARENT.exec(traceparent) : null
  const [, version, traceId, spanId] = parts ?? []
  const valid =
    version !== undefined &&
    version !== "ff" &&
    !/^0+$/.test(traceId!) &&
    !/^0+$/.test(spanId!)
  return valid
    ? { requestId, traceId: traceId!, spanId: spanId! }
    : { requestId }
}

/**
 * Контекст запиту з перевіркою (Р-Ж2-9): недійсний `requestId` — відмова
 * одразу `command.invalid` `request-id`.
 */
function checkedRequest(context: unknown): CallRequest {
  const request = parsedRequest(context)
  if (request === undefined) {
    throw new CommandFailure({ code: "command.invalid", reason: "request-id" })
  }
  return request
}

/**
 * The call context of a host boundary (a data handler, an MCP entry, a
 * template route): the host's `requestId` when it matches the field pattern
 * (letters, digits, `.`, `_`, `-`, 1 to 64), otherwise a fresh UUID — an
 * invalid value is never repeated. `traceparent` of the host passes on as a
 * string; `withRequest` judges it. Never throws, also for a context that is
 * not an object or a getter that throws.
 */
export function callContextOf(context: unknown): CallContext {
  const request = parsedRequest(context)
  const requestId = request?.requestId ?? randomUUID()
  let traceparent: unknown
  try {
    traceparent = (context as CallContext).traceparent
  } catch {
    traceparent = undefined
  }
  return typeof traceparent === "string"
    ? { requestId, traceparent }
    : { requestId }
}

/**
 * Request fields of a host event (`host.*`): `requestId`, and `traceId` and
 * `spanId` from `traceparent`. The parse is the one runtime events use, so a
 * `host.*` event and `runtime.call` of one request carry equal trace fields;
 * an invalid `traceparent` gives neither. Never throws.
 */
export function contextFieldsOf(context: unknown): CallRequest {
  // `callContextOf` гарантує дійсний `requestId`, тож розбір не дає `undefined`
  return parsedRequest(callContextOf(context))!
}

/** Id об'єкта каталогу за посиланням помилки. */
// Регістр — теж ціль операції й читання: без нього подія про його відмову не
// каже, де вона сталась.
const objectIdOf =
  (catalog: RuntimeCatalog) =>
  (ref: MetadataRef): string | undefined =>
    [...catalog.objects, ...(catalog.registers ?? [])].find(
      (o) => o.kind === ref.kind && o.name === ref.name
    )?.id

/**
 * Кожен метод — у власній області виклику: буфер і `callId` на виклик, пакет
 * і подія завершення — після його кінця. Ітерація — за таблицею методів, а не
 * за ключами об'єкта: метод без рядка не лишається без події. Методи, що
 * кличуть інші внутрішньо (`read` — `readParts`), лишаються одним викликом.
 */
function inCalls(
  sink: DiagnosticSink,
  catalog: RuntimeCatalog,
  methods: Pick<CommandRuntime, RuntimeMethod>,
  request: CallRequest | undefined
): Pick<CommandRuntime, RuntimeMethod> {
  const wrapped = Object.fromEntries(
    (Object.keys(RUNTIME_METHODS) as RuntimeMethod[]).map((method) => [
      method,
      (...args: unknown[]) =>
        inCall(
          sink,
          () =>
            (methods[method] as (...a: unknown[]) => Promise<unknown>)(...args),
          {
            method,
            fate: RUNTIME_METHODS[method].fate,
            request,
            anonymousClaim: PROVIDER_IDENTITY_SOURCES.anonymousClaim,
            objectIdOf: objectIdOf(catalog),
            countsOf: (value) => RUNTIME_METHODS[method].counts?.(args, value),
            subjectOf: () => RUNTIME_METHODS[method].subject?.(args),
          }
        ),
    ])
  )
  return wrapped as Pick<CommandRuntime, RuntimeMethod>
}

/**
 * Без операцій ключів у каталозі (спека ключів §5.3, «Доступність») функцій
 * ключів у базі немає (`42883`), а без «Користувачів» `sub` службової сесії
 * пройшов би як є: методи й операції ключів відмовляють до бази.
 */
function requirePrincipalKeys(state: RuntimeState): void {
  if (
    !state.catalog.objects.some(
      (o) => o.operations?.issuePrincipalKey !== undefined
    )
  ) {
    throw new CommandFailure({ code: "command.invalid" })
  }
}

/**
 * `initiator` системної сесії: форму судить `initiatorSchema` до будь-чого,
 * claims несуть результат розбору (нову копію), а не об'єкт викликача.
 */
function checkedInitiator(raw: unknown): Initiator | undefined {
  if (raw === undefined) return undefined
  const checked = initiatorSchema.safeParse(raw)
  if (!checked.success) {
    throw new CommandFailure({ code: "command.invalid", reason: "initiator" })
  }
  return checked.data
}

const INVALID_KEY: CommandError = { code: "principal.invalid-key" }

/**
 * Claims службової сесії (спека ключів §5.4): claim анонімності провайдера —
 * явно `false`, бо сесію без нього T3 відмовляє, а `true` — відмова
 * службовим claims.
 */
function serviceSession(
  sub: string,
  service: { principal_key: string } | { system: true; initiator?: Initiator }
): SessionClaims {
  return {
    sub,
    ...service,
    [PROVIDER_IDENTITY_SOURCES.anonymousClaim]: false,
  }
}

/**
 * Вхід принципала (спека ключів §5.3): форма ключа — до бази; постійний
 * ключ генерується раз, до спроб, — повтор після відкату бере той самий.
 */
async function principalEnroll(
  state: RuntimeState,
  entryKey: string
): Promise<PrincipalEnrollment> {
  rejectNested()
  requirePrincipalKeys(state)
  if (!isPrincipalKeyText(entryKey)) throw new CommandFailure(INVALID_KEY)
  const key = newPrincipalKey()
  const hash = await principalKeyHash(key)
  const answer = await runEnroll(state, await principalKeyHash(entryKey), hash)
  // Оракула «ключ був, але спожитий чи видавця понижено» немає.
  if (answer === null) throw new CommandFailure(INVALID_KEY)
  return {
    keyId: answer.keyId,
    key,
    expiresAt: answer.expiresAt,
    claims: serviceSession(answer.userId, { principal_key: hash }),
  }
}

const PRINCIPAL_SESSION = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(PRINCIPAL_SESSION_FUNCTION_NAME)}(pg_catalog.decode($1, 'hex'))::text AS id`

/**
 * Сесія принципала за постійним ключем (спека ключів §5.4): функція бази —
 * без claims, під роллю команд (`EXECUTE` лише їй). Ключа T3 не тримає.
 */
async function principalSession(
  state: RuntimeState,
  key: string
): Promise<SessionClaims> {
  rejectNested()
  requirePrincipalKeys(state)
  if (!isPrincipalKeyText(key)) throw new CommandFailure(INVALID_KEY)
  const hash = await principalKeyHash(key)
  const user = await inTransaction(
    state,
    "read",
    { claims: NO_CLAIMS, role: PLATFORM_ROLES.command },
    async ({ send }) => {
      const { rows } = await send({ text: PRINCIPAL_SESSION, params: [hash] })
      const id = rows[0]?.id
      if (
        rows.length !== 1 ||
        (id !== null && !uuidSchema.safeParse(id).success)
      )
        throw new Error("principal_session answered no user id")
      return id as string | null
    }
  ).then(valueOrThrow)
  if (user === null) throw new CommandFailure(INVALID_KEY)
  return serviceSession(user, { principal_key: hash })
}

const PRINCIPAL_KEYS_OF = `SELECT pg_catalog.jsonb_build_object('id', k.id, 'kind', k.kind, 'issuedBy', k.issued_by, 'entryKeyId', k.entry_key_id, 'issuedAt', k.issued_at, 'expiresAt', k.expires_at, 'revokedBy', k.revoked_by, 'revokedAt', k.revoked_at)::text AS r FROM ${ident(PLATFORM_SCHEMA)}.${ident(PRINCIPAL_KEYS_OF_FUNCTION_NAME)}($1::uuid) k ORDER BY k.issued_at, k.id`

/**
 * Журнал ключів принципала (спека ключів §5.3): коротка транзакція `READ
 * ONLY` під роллю команд з claims сесії; суд актора — у функції. Сесія з
 * `act` ключів не читає: відмова до бази.
 */
async function principalKeys(
  state: RuntimeState,
  session: SessionClaims,
  userId: string
): Promise<PrincipalKeyRecord[]> {
  rejectNested()
  requirePrincipalKeys(state)
  checkedKind(session)
  const claims = claimsText(session, "schema")
  if (hasActClaim(claims)) throw new CommandFailure(FORBIDDEN)
  if (!uuidSchema.safeParse(userId).success) {
    throw new CommandFailure({ code: "command.invalid" })
  }
  return inTransaction(
    state,
    "read",
    { claims, role: PLATFORM_ROLES.command },
    async ({ send }) => {
      const { rows } = await send({ text: PRINCIPAL_KEYS_OF, params: [userId] })
      return rows.map((row) =>
        principalKeyRecordSchema.parse(JSON.parse(String(row.r)))
      )
    }
  ).then(valueOrThrow)
}

// Сирий запит для правила походження: прийняття — запис, тож `inProcess`
// йому відмовлено; робочі простори — читання.
const ACCEPT_REQUEST = { request: { type: "acceptInvitation" } }
const WORKSPACES_REQUEST = { request: { type: "read" } }
const ORIGIN_REFUSED: CommandError = {
  code: "command.forbidden",
  reason: LIMIT_REASONS.origin,
}
const FORBIDDEN: CommandError = { code: "command.forbidden" }

/** Без прапорця каталогу запрошень немає ні функції прийняття, ні методів. */
function requireInvitations(state: RuntimeState): void {
  if (state.catalog.invitations !== true) {
    throw new CommandFailure({ code: "command.invalid" })
  }
}

/**
 * Прийняття запрошення (спека запрошень §5): походження — першим, бо чужий
 * секрет, підсунутий з іншого походження, ввів би жертву до чужого тенанта;
 * далі все, що відомо без бази, і лише тоді хеш і транзакція команди.
 */
async function acceptInvitation(
  state: RuntimeState,
  session: SessionClaims,
  secret: string,
  origin: RequestOrigin
): Promise<AcceptedInvitation> {
  if (originRefused(origin, ACCEPT_REQUEST)) {
    throw new CommandFailure(ORIGIN_REFUSED)
  }
  rejectNested()
  requireInvitations(state)
  // Спека §5: сесія без користувача (недійсна, без `sub`), анонімна чи з
  // `act` — одна відмова `command.forbidden` до бази; агент від імені
  // користувача не приймає, і база перевіряє те саме.
  let kind: ReturnType<typeof sessionKind>
  let claims: ClaimsText
  try {
    kind = sessionKind(session)
    claims = claimsText(session, "schema")
  } catch (error) {
    // Claims, читання яких кидає, — збій викликача, а не відмова сесії.
    if (
      error instanceof CommandFailure &&
      error.error.code !== "command.unauthenticated"
    )
      throw error
    if (!(error instanceof CommandFailure)) throw new CommandFailure(INTERNAL)
    throw new CommandFailure(FORBIDDEN)
  }
  if (kind !== "user" || hasActClaim(claims))
    throw new CommandFailure(FORBIDDEN)
  // Форма секрету — та сама схема T0, що й рядок видачі.
  if (!invitationIssueSchema.shape.secret.safeParse(secret).success) {
    throw new CommandFailure({ code: "invitation.invalid" })
  }
  const answer = await runAccept(
    state,
    claims,
    await invitationSecretHash(secret)
  )
  switch (answer.outcome) {
    case "accepted":
      return {
        scopeKind: answer.scopeKind,
        scope: answer.scope,
        member: answer.member,
      }
    case "rate-limited":
      throw new CommandFailure({ code: "invitation.rate-limited" })
    case "failed":
      switch (answer.reason) {
        case "actor":
          throw new CommandFailure(FORBIDDEN)
        case "already-member":
          throw new CommandFailure({ code: "invitation.already-member" })
        // Невідомий, сплилий, використаний і змінений секрет і відкликаний
        // видавець — один код: оракула «секрет був, але сплив» немає.
        default:
          throw new CommandFailure({ code: "invitation.invalid" })
      }
  }
}

const MY_SCOPES = {
  text: `SELECT s.scope_kind_id::text AS scope_kind, s.scope::text AS scope, s.member::text AS member FROM ${ident(PLATFORM_SCHEMA)}.${ident(RIGHTS_MY_SCOPES_FUNCTION_NAME)}() s ORDER BY 1, 2, 3`,
  params: [],
}
const myScopeSchema = z.strictObject({
  scope_kind: z.guid(),
  scope: z.guid(),
  member: z.guid(),
})

/**
 * Мої робочі простори (спека запрошень §7): лише про поточного користувача,
 * і корінь — тим самим серверним читанням під claims сесії, тож невидимий
 * корінь — `null`, без оракула наявності.
 */
async function workspaces(
  state: RuntimeState,
  session: SessionClaims,
  origin: RequestOrigin
): Promise<Workspace[]> {
  if (originRefused(origin, WORKSPACES_REQUEST)) {
    throw new CommandFailure(ORIGIN_REFUSED)
  }
  rejectNested()
  // Без `requireInvitations`: робочі простори — членство, а не запрошення
  // (`rights_my_scopes` — загальна функція прав), тож у проєкті без
  // запрошень творець кореня теж бачить свій скоуп.
  // Гість не учасник жодного скоупу: до бази не йде.
  if (checkedKind(session) === "anonymous") return []
  const claims = claimsText(session, "schema")
  const role = readRoleFor(state, session)
  const { catalog } = state
  return inTransaction(
    state,
    "snapshot",
    { claims, role },
    async ({ send }) => {
      const { rows } = await send(MY_SCOPES)
      const out: Workspace[] = []
      for (const row of rows) {
        const mine = myScopeSchema.parse(row)
        // Корінь виду — об'єкт каталогу з ознакою кореня в контракті прав.
        const object = catalog.objects.find(
          (o) =>
            o.scopeKindId === mine.scope_kind && o.rights?.root !== undefined
        )
        out.push({
          scopeKind: mine.scope_kind,
          scope: mine.scope,
          member: mine.member,
          root:
            object === undefined
              ? null
              : await rootRow(catalog, object, mine.scope, send),
        })
      }
      return out
    }
  ).then(valueOrThrow)
}

/** Рядок кореня формою картки під роллю запиту; невидимий — `null`. */
async function rootRow(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  scope: string,
  send: Send
): Promise<Record<string, unknown> | null> {
  const prepared = prepareRead(catalog, {
    object: { kind: object.kind, name: object.name },
    id: scope,
  })
  if ("error" in prepared) throw new Error("root card read was refused")
  const value = await executeRead(
    prepared.object,
    prepared.plan,
    async (statement) => (await send(statement)).rows,
    null
  )
  if ("error" in value || !("rows" in value)) {
    throw new Error("root card read answered no rows")
  }
  // Запит без `known`: маркерів у відповіді немає, лише рядки.
  const [row] = value.rows
  return row === undefined ? null : (row as Record<string, unknown>)
}

/** Заморожує дані каталогу до дна: каталог — чисті дані JSON, без циклів. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze(item)
    Object.freeze(value)
  }
  return value
}

type RightsEntry = { index: number; rights: ReadRightsPart }
/** Частина пакета після перевірки: запит із планом чи знімок прав. */
type PlannedPart =
  | RightsEntry
  | { index: number; object: ReadTarget; plan: ReadPlan; inPasses: boolean }

const TIMEOUT: CommandError = { code: "command.timeout" }
/**
 * Відмова частини: на межі часу читання з чужим порядком чи відбором каже, що
 * звузити. Читанню за ключами звузити нічого.
 */
const partFailure = (entry: PlannedPart, error: CommandError): CommandError =>
  error.code === TIMEOUT.code &&
  "plan" in entry &&
  entry.plan.foreign !== undefined &&
  entry.plan.isByKeys !== true
    ? { ...error, reason: LIMIT_REASONS.narrowFilter }
    : error

const INTERNAL: CommandError = { code: "command.internal" }
const UNAVAILABLE: CommandError = { code: "command.unavailable" }
const ABORTED: CommandError = {
  code: "command.unavailable",
  reason: "batch-aborted",
}
const OVER_BUDGET: CommandError = {
  code: "command.unavailable",
  reason: "batch-budget",
}

/**
 * Роль читання сесії: гість — роль `anonymous`, і ніколи не роль
 * користувача чи команд; користувач — роль `user` чи запасний шлях.
 */
function readRoleFor(state: RuntimeState, session: SessionClaims): string {
  if (checkedKind(session) === "anonymous") return state.readRoles.anonymous
  // Запасний шлях — роль команд, без `simetra.command`.
  return state.readRoles.user ?? PLATFORM_ROLES.command
}

/**
 * Серверне читання (спека П4 §6.11, `docs/architecture/data-read.md`
 * «Транзакція й пакет»): усі частини — одна транзакція `REPEATABLE READ READ
 * ONLY` під роллю запиту, тож частини бачать один знімок, а політики — рівно
 * те, що PostgREST з тими самими claims (інваріант 10). Без повтору: §6.11 його
 * не передбачає.
 */
async function readParts(
  state: RuntimeState,
  session: SessionClaims,
  parts: readonly ServerReadPart[],
  options: ReadPartsOptions | undefined
): Promise<ReadPartsResult> {
  // До будь-якого I/O: друге з'єднання в хуку чекало б на замок своєї ж
  // команди.
  rejectNested()
  const claims = claimsText(session, "schema")
  const role = readRoleFor(state, session)
  // Межу частин тримає й конверт, але викликач у процесі його не проходить.
  if (parts.length > READ_BATCH_MAX) {
    throw new CommandFailure({
      code: "command.invalid",
      reason: LIMIT_REASONS.batchTooLarge,
    })
  }
  // Знімок — один на транзакцію. Викликач у процесі конверт не проходить, а
  // розібрані частини — звичайні дані: перевірка тут остаточна.
  if (parts.filter((part) => part.type === "rights").length > 1) {
    throw new CommandFailure({ code: "command.invalid" })
  }
  const anonymous = checkedKind(session) === "anonymous"
  // Перевірка частин — до `BEGIN`: хибна частина відмовляє лише собі
  // й не займає з'єднання.
  const items: ReadPartOutcome[] = new Array(parts.length)
  const planned: PlannedPart[] = []
  let statements = 0
  let foreignReads = 0
  let valueReads = 0
  parts.forEach((part, index) => {
    if (part.type === "rights") {
      // Без функцій прав у проєкті немає й функції знімка.
      if (state.catalog.rightsSnapshot !== true) {
        items[index] = { ok: false, error: { code: "command.invalid" } }
        return
      }
      planned.push({ index, rights: part })
      // Анонім до бази не йде (`docs/architecture/client-data.md` «Кеш прав
      // клієнта» «Знімок»).
      if (!anonymous) statements += 1
      return
    }
    const prepared = prepareRead(
      state.catalog,
      part.query,
      part.known,
      undefined,
      anonymous ? "guest" : "user"
    )
    if ("error" in prepared) {
      items[index] = { ok: false, error: prepared.error }
      return
    }
    const { foreign, isByKeys } = prepared.plan
    // Понад межу відмовляє лише зайве читання: список і його лічильник лишаються.
    const isExtra =
      foreign !== undefined &&
      (isByKeys === true
        ? ++valueReads > READ_BATCH_VALUES_MAX
        : ++foreignReads > READ_BATCH_FOREIGN_MAX)
    if (isExtra) {
      items[index] = {
        ok: false,
        error: withObject(
          {
            code: "command.invalid",
            path: isByKeys === true ? "values" : foreign.at,
            pathKind: "structural",
            reason: LIMIT_REASONS.foreignReadsTooMany,
          },
          prepared.object
        ),
      }
      return
    }
    planned.push({ index, ...prepared, inPasses: false })
    statements += 1 + (prepared.plan.include?.length ?? 0)
  })
  // Межа — за найбільшим числом операторів: ціль `include` без id оператора
  // не шле, але знати це можна лише після бази.
  if (statements > READ_BATCH_STATEMENTS_MAX) {
    throw new CommandFailure({
      code: "command.invalid",
      reason: LIMIT_REASONS.batchTooLarge,
    })
  }
  if (planned.length === 0) return { epoch: null, items }
  // Другий прохід сторінки — понад межу не відмова: така частина лишає один
  // оператор.
  for (const entry of planned) {
    if ("rights" in entry || entry.plan.passes === undefined) continue
    const extra = Math.max(entry.plan.passes.plans.length - 1, 0)
    if (statements + extra > READ_BATCH_STATEMENTS_MAX) continue
    statements += extra
    entry.inPasses = true
  }
  // Невиконаним частинам, починаючи з `from`-ї з плану, — `error`.
  const rest = (from: number, error: CommandError) => {
    for (const entry of planned.slice(from)) {
      items[entry.index] = { ok: false, error }
    }
  }
  // Значення частини `rights` з уже відомого знімка; `true` — бюджет відповіді
  // зупинив пакет після неї.
  const placeRights = async (
    index: number,
    part: ReadRightsPart,
    snapshot: RightsSnapshot
  ): Promise<boolean> => {
    const value = await rightsValueOf(snapshot, part.known)
    items[index] = { ok: true, value }
    return options?.fit?.(index, value) === "overflow"
  }
  // Пакет лише з анонімних `rights`: бази немає, транзакції теж.
  if (anonymous && planned.every((entry) => "rights" in entry)) {
    for (const [n, entry] of planned.entries()) {
      if (!("rights" in entry)) continue
      if (await placeRights(entry.index, entry.rights, ANONYMOUS_SNAPSHOT)) {
        rest(n + 1, OVER_BUDGET)
        break
      }
    }
    return { epoch: null, items }
  }
  // Частини, що вже мають значення в `items`, — до кінця тіла; після нього
  // значення стоїть лише з відповіддю `COMMIT`.
  let epoch: string | null = null
  // Епоху отримано: тіло, що кинуло раніше (епоха — перший оператор), не
  // записало жодної частини.
  let started = false
  const outcome = await inTransaction(
    state,
    "snapshot",
    { claims, role },
    async ({ send, record }) => {
      // Епоху бази знає лише транзакція: проєкцію з `known` будівник рендерить
      // після неї. Окремим оператором під роллю читання: `EXECUTE` функції
      // перевіряється на старті виконавця, а в операторі налаштування
      // роль ще — роль входу.
      epoch = epochOf((await send(EPOCH)).rows)
      started = true
      // Фаза читання — лише для операторів будівника: `22P02` там — вхід клієнта.
      const run: ReadStatementRunner = async (statement, target) =>
        (await send(statement, { kind: "read", object: target })).rows
      for (const [n, entry] of planned.entries()) {
        const { index } = entry
        // Чи пішов власний оператор частини: лише тоді межу часу з'їла вона
        // сама, а не епоха чи сусід, і порада звузити читання доречна.
        let sent = false
        const own: ReadStatementRunner = async (statement, target) => {
          try {
            const rows = await run(statement, target)
            sent = true
            return rows
          } catch (error) {
            sent ||= !(error instanceof BudgetExpired)
            throw error
          }
        }
        const failed = (error: CommandError) =>
          sent ? partFailure(entry, error) : error
        try {
          if ("rights" in entry) {
            let snapshot = ANONYMOUS_SNAPSHOT
            if (!anonymous) {
              const rows = (await send(RIGHTS_SNAPSHOT_STATEMENT)).rows
              try {
                snapshot = snapshotFromRows(rows)
              } catch (error) {
                // Функція відповіла не тим, що обіцяє схема: дефект бази чи
                // версій, не вхід клієнта. Транзакція ціла — частина лише
                // собі відмовляє.
                record(thrownDetail(error))
                items[index] = { ok: false, error: INTERNAL }
                continue
              }
            }
            if (await placeRights(index, entry.rights, snapshot)) {
              rest(n + 1, OVER_BUDGET)
              break
            }
            continue
          }
          const { object, plan, inPasses } = entry
          // Рядки декодуються до `COMMIT`: з них оператор `include` бере id.
          const value = await executeRead(object, plan, own, epoch, inPasses)
          // Відмова частини без бази (`tabular-too-large`) транзакції не рве.
          if ("error" in value) {
            items[index] = { ok: false, error: value.error }
            continue
          }
          items[index] = { ok: true, value }
          if (options?.fit?.(index, value) === "overflow") {
            rest(n + 1, OVER_BUDGET)
            break
          }
        } catch (error) {
          // Дедлайн: транзакція ціла, виконані частини лишають результати;
          // значення пропущеного оператора тіло не підставляє.
          if (error instanceof BudgetExpired) {
            items[index] = { ok: false, error: failed(TIMEOUT) }
            rest(n + 1, TIMEOUT)
            break
          }
          // Помилка бази скасовує транзакцію (точок збереження немає): частина —
          // зі своєю помилкою, наступні — без виконання. Оболонка вже
          // запам'ятала відмову оператора й відкотить транзакцію; не відмова
          // бази (рядок не тієї форми) оболонка внесе в журнал сама.
          const failure =
            error instanceof CommandFailure ? error.error : INTERNAL
          items[index] = { ok: false, error: failed(failure) }
          rest(
            n + 1,
            failure.code === "command.unavailable" ? UNAVAILABLE : ABORTED
          )
          throw error
        }
      }
    }
  )
  if ("terminal" in outcome) {
    // Відмова оператора частини: частини вже записані тілом.
    if (outcome.exit === "body" && started) return { epoch, items }
    // Відкриття (з'єднання, налаштування), епоха чи відмова після того, як
    // тіло повернулось (тег не `COMMIT`, пізня дія): жодне значення не
    // стоїть, помилка кожної частини.
    rest(0, outcome.terminal.failure.error)
    return { epoch: null, items }
  }
  return { epoch, items }
}

/**
 * Звіт (спека звітів §5.4 «Виконання»): та сама оболонка, роль, бюджет і подія
 * журналу, що в {@link readParts}. Суд, моменти періоду й числа — один знімок;
 * кожен наступний оператор над ним іде тут же, до кінця тіла. Поле, яке рахує код
 * застосунку, міняє лише режим оболонки: код потребує кадру, годинника й відкату.
 */
async function report(
  state: RuntimeState,
  session: SessionClaims,
  request: ReportRequest
): Promise<ReportResult> {
  // До будь-якого I/O: друге з'єднання в хуку чекало б на замок своєї ж
  // команди.
  rejectNested()
  const claims = claimsText(session, "schema")
  const role = readRoleFor(state, session)
  const resolved = prepareReport(state.catalog, checkedKind(session), request)
  if ("error" in resolved) throw new CommandFailure(resolved.error)
  const { catalog } = state
  /** Тіло звіту; `counted` дає ту саму форму зі значеннями полів із коду. */
  const formed = async (
    send: Send,
    counted: (
      access: ReportAccess,
      moments: ReportMoments,
      run: ReadStatementRunner
    ) => Promise<ResolvedReport | { error: CommandError }>
  ) => {
    const run: ReadStatementRunner = async (statement, target) =>
      (await send(statement, { kind: "read", object: target })).rows
    const access = await judgeReport(resolved, run)
    if ("error" in access) return access
    const moments = await reportMoments(catalog, resolved, access, run)
    const documents = await documentMoments(
      catalog,
      resolved,
      access,
      moments,
      run
    )
    const whole = await counted(access, moments, run)
    if ("error" in whole) return whole
    return reportResult(catalog, whole, access, moments, documents, run)
  }
  const config = { claims, role }
  const module = reportModuleOf(state, resolved)
  const result = valueOrThrow(
    module === undefined
      ? await inTransaction(state, "snapshot", config, ({ send }) =>
          formed(send, async () => resolved)
        )
      : await inTransaction(state, "codeSnapshot", config, (tx) => {
          tx.act =
            typeof session.act?.sub === "string"
              ? { sub: session.act.sub }
              : undefined
          tx.actClaim = hasActClaim(claims)
          return formed(tx.send, (access, moments, run) =>
            withComputedValues(tx, module, resolved, access, moments, run)
          )
        })
  )
  // Відмова без помилки бази транзакції не рве, як і в частини читання.
  if ("error" in result) throw new CommandFailure(result.error)
  return result
}

const CHANNELS_ALLOWED = `SELECT c AS channel FROM pg_catalog.unnest($1::text[]) AS c WHERE ${ident(PLATFORM_SCHEMA)}.${ident(SIGNAL_TOPIC_ALLOWED_FUNCTION_NAME)}(c, false)`
const utf8 = new TextEncoder()

/**
 * Канали запиту — відсортовані й без повторів; межі — до бази: запит на
 * тисячі каналів інакше тримав би з'єднання оракулом прав на кожен.
 */
function requestedChannels(channels: readonly string[]): string[] {
  // Повний `CommandError`, а не частина: `Omit` на об'єднанні злив би
  // гілки й пропустив `path` без `pathKind`.
  const invalid = (error: CommandError) => new CommandFailure(error)
  // Викликач у процесі типу не проходить: масив — із тіла запиту host-а.
  if (!Array.isArray(channels)) throw invalid({ code: "command.invalid" })
  if (channels.length > AUTHORIZE_CHANNELS_MAX) {
    throw invalid({
      code: "command.invalid",
      reason: LIMIT_REASONS.batchTooLarge,
    })
  }
  channels.forEach((channel: unknown, index) => {
    if (typeof channel !== "string")
      throw invalid({
        code: "command.invalid",
        path: String(index),
        pathKind: "structural",
      })
    // Межа Centrifugo — в октетах, не в символах.
    if (utf8.encode(channel).length > CENTRIFUGO_CHANNEL_MAX) {
      throw invalid({
        code: "command.invalid",
        reason: LIMIT_REASONS.tooLarge,
        path: String(index),
        pathKind: "structural",
      })
    }
  })
  return [...new Set(channels)].sort()
}

/**
 * Дозвіл каналів сигналів (реалтайм «Токени»): єдиний
 * виробник `ChannelGrant`. Користувача дає `current_user_id()` під claims
 * сесії, а не сирий `sub`; канал — лише той, який оракул пропустив у режимі
 * підписки під роллю запиту, як для PostgREST з тими самими claims.
 */
async function authorizeChannels(
  state: RuntimeState,
  session: SessionClaims,
  channels: readonly string[]
): Promise<ChannelGrant> {
  // До будь-якого I/O: друге з'єднання в хуку чекало б на замок своєї ж
  // команди.
  rejectNested()
  const kind = checkedKind(session)
  const requested = requestedChannels(channels)
  // Гість не має ні з'єднання, ні каналів (реалтайм «Токени»): до бази не йде.
  if (kind === "anonymous") return createChannelGrant(null, [])
  const claims = claimsText(session, "schema")
  const role = readRoleFor(state, session)
  const { user, allowed } = await inTransaction(
    state,
    "snapshot",
    { claims, role },
    async ({ send }) => {
      const users = (await send(CURRENT_USER)).rows
      const id = users[0]?.user_id
      if (users.length !== 1 || (typeof id !== "string" && id !== null)) {
        throw new Error("current_user_id answered no user row")
      }
      let allowed: string[] = []
      // Без дійсного користувача оракул каналу не відкриє жодного: запит зайвий.
      if (id !== null && requested.length > 0) {
        const { rows } = await send({
          text: CHANNELS_ALLOWED,
          params: [textArray(requested)],
        })
        const asked = new Set(requested)
        const answered = new Set(rows.map((row) => row.channel))
        // Відповідь поза запитом — аномалія: грант несе лише запитане.
        if ([...answered].some((c) => typeof c !== "string" || !asked.has(c))) {
          throw new Error("signal_topic_allowed answered a channel not asked")
        }
        allowed = requested.filter((channel) => answered.has(channel))
      }
      return { user: id, allowed }
    }
  ).then(valueOrThrow)
  return createChannelGrant(user, allowed)
}

const UPLOAD_HEADROOM = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(STORAGE_FUNCTIONS.headroom)}($1::uuid, $2::uuid) AS ok`
const INSTANCE_ENSURE = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(STORAGE_FUNCTIONS.instanceEnsure)}()`
const INSTANCE_ID = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(STORAGE_FUNCTIONS.instanceId)}() AS id`
const uuidSchema = z.guid()

/**
 * Попередня перевірка завантаження (спека профілю postgres §8.2 крок 2):
 * `READ ONLY` під роллю запиту, один оператор `storage_headroom`. Гість, невідомий
 * об'єкт, хибний скоуп і відмова бази в «чи вміститься» — той самий `null`:
 * межа відповіді не розкриває, що саме відмовило (Р3).
 */
async function checkUpload(
  state: RuntimeState,
  session: SessionClaims,
  input: CheckUploadInput
): Promise<UploadLimits | null> {
  // До будь-якого I/O: друге з'єднання в хуку чекало б на замок своєї ж
  // команди.
  rejectNested()
  // Гість не пише файлів і до бази не йде.
  if (checkedKind(session) === "anonymous") return null
  const object = storageObjectOf(state.catalog, input?.object)
  if (object === undefined) return null
  const scope = scopeOf(object, input.scope)
  if (scope === undefined) return null
  const claims = claimsText(session, "schema")
  const role = readRoleFor(state, session)
  const instance = await inTransaction(
    state,
    "read",
    { claims, role },
    async ({ send, asRole }) => {
      const { rows } = await send({
        text: UPLOAD_HEADROOM,
        params: [object.id, scope],
      })
      const ok = rows[0]?.ok
      if (rows.length !== 1 || (ok !== "t" && ok !== "f")) {
        throw new Error("storage_headroom answered no boolean")
      }
      // `false` — відмова права чи квоти; `null` нижче — немає рядка прив'язки
      if (ok === "f") return false
      // Відбиток читається тут же і щоразу заново: `put` звіряє саме його, тож
      // промоція чи відновлення живого процесу не лишає застарілого значення.
      // `SET LOCAL ROLE` перевіряє членство користувача сесії, а не поточну
      // роль запиту, тож роль запиту нічого нового не отримує.
      await asRole("files")
      return readInstance(send)
    }
  ).then(valueOrThrow)
  if (instance === null) throw NO_BINDING
  const { storage } = object
  return instance !== false && storage !== undefined
    ? {
        maxBytes: storage.maxBytes,
        mediaTypes: [...storage.mediaTypes],
        instance,
      }
    : null
}

const PENDING_SWEEP = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(STORAGE_FUNCTIONS.pendingSweep)}() AS n`
const IN_RECOVERY = "SELECT pg_catalog.pg_is_in_recovery() AS recovery"
const DB_NOW = "SELECT floor(extract(epoch FROM now()) * 1000)::text AS ms"
const ROWS_EXIST = `SELECT t.id::text AS id FROM ${ident(PLATFORM_SCHEMA)}.${ident(STORAGE_FUNCTIONS.rowsExist)}($1::uuid, $2::uuid[]) AS t(id)`
const ROW_PAGE = `SELECT t.id::text AS id FROM ${ident(PLATFORM_SCHEMA)}.${ident(STORAGE_FUNCTIONS.rowPage)}($1::uuid, $2::uuid) AS t(id)`

/** `pg_is_in_recovery()` у `READ ONLY` транзакції: репліка чи відновлення. */
function inRecovery(state: RuntimeState): Promise<boolean> {
  return inTransaction(state, "read", STORAGE_READ, async ({ send }) => {
    const { rows } = await send({ text: IN_RECOVERY, params: [] })
    const value = rows[0]?.recovery
    if (rows.length !== 1 || (value !== "t" && value !== "f"))
      throw new Error("pg_is_in_recovery answered no boolean")
    return value === "t"
  }).then(valueOrThrow)
}

/** Сторона бази звірки: кожен виклик — коротка `READ ONLY` транзакція під роллю сховища. */
function reconcileSource(state: RuntimeState): ReconcileSource {
  const ids = async (text: string, params: (string | null)[]) =>
    inTransaction(state, "read", STORAGE_READ, async ({ send }) => {
      const { rows } = await send({ text, params })
      return rows.map((row) => {
        if (!uuidSchema.safeParse(row.id).success)
          throw new Error("storage function answered no uuid")
        return row.id as string
      })
    }).then(valueOrThrow)
  return {
    inRecovery: () => inRecovery(state),
    // Відбиток читається щоразу заново (кешу немає): промоція репліки чи
    // відновлення мінять його під живим процесом
    instance: () => fileInstance(state),
    sweepPending: () =>
      inShortWrite(state, async ({ send }) => {
        const { rows } = await send({ text: PENDING_SWEEP, params: [] })
        const n = Number(rows[0]?.n)
        if (rows.length !== 1 || !Number.isSafeInteger(n) || n < 0)
          throw new Error("storage_pending_sweep answered no count")
        return n
      }),
    now: () =>
      inTransaction(state, "read", STORAGE_READ, async ({ send }) => {
        const { rows } = await send({ text: DB_NOW, params: [] })
        const ms = Number(rows[0]?.ms)
        if (rows.length !== 1 || !Number.isFinite(ms))
          throw new Error("now() answered no time")
        return ms
      }).then(valueOrThrow),
    rowsExist: async (object, list) =>
      new Set(await ids(ROWS_EXIST, [object, textArray(list)])),
    rowPage: (object, after) => ids(ROW_PAGE, [object, after]),
  }
}

// Короткі читання сховища (стан відновлення, час бази, екземпляр, звірка) —
// без claims, під роллю сховища (спека П4 §6.11).
const STORAGE_READ = { claims: NO_CLAIMS, role: PLATFORM_ROLES.files }

/**
 * Короткий запис сховища: режим `write` із повтором на `40001`/`40P01` і
 * налаштуваннями команди без claims (спека П4 §6.5); значення — лише після
 * `COMMIT`.
 */
async function inShortWrite<T>(
  state: RuntimeState,
  body: (tx: ShellBody) => Promise<T>
): Promise<T> {
  return valueOrThrow(
    await inTransaction(
      state,
      "write",
      { claims: NO_CLAIMS, role: "files" },
      body
    )
  )
}

/**
 * Рядок прив'язки бази до бакета створюється один раз при старті, коли в
 * каталозі є об'єкти зі `storage`: коротка транзакція на запис під роллю
 * сховища, ідемпотентна й безпечна для паралельного старту (`ON CONFLICT DO
 * NOTHING`). Результату рантайм не тримає: відбиток читає `checkUpload`.
 */
async function ensureInstanceRow(state: RuntimeState): Promise<void> {
  await inShortWrite(state, async ({ send }) => {
    await send({ text: INSTANCE_ENSURE, params: [] })
  })
}

const NO_BINDING = new FileStoreError(
  "no-binding",
  "simetra.storage_instance has no row: the runtime creates it at start (storage_instance_ensure)"
)

/**
 * Відповідь `storage_instance_id()`: відбиток прив'язки, `null` — рядка ще
 * немає (іменована відмова `no-binding` кидається поза транзакцією); чужа
 * форма — помилка.
 */
async function readInstance(send: Send): Promise<string | null> {
  const { rows } = await send({ text: INSTANCE_ID, params: [] })
  const id = rows[0]?.id
  if (rows.length === 1 && id === null) return null
  if (
    rows.length !== 1 ||
    typeof id !== "string" ||
    parseBinding(id) === null
  ) {
    throw new Error("storage_instance_id answered no binding")
  }
  return id
}

/**
 * Відбиток прив'язки бази до бакета (`uuid:sysid:oid:timeline`) для звірки й
 * `rebindFileStore`: окрема `READ ONLY` транзакція під роллю сховища, без
 * кешу. Лише роль сховища має на функцію `EXECUTE`.
 */
async function fileInstance(state: RuntimeState): Promise<string> {
  rejectNested()
  const instance = await inTransaction(
    state,
    "read",
    STORAGE_READ,
    ({ send }) => readInstance(send)
  ).then(valueOrThrow)
  if (instance === null) throw NO_BINDING
  return instance
}
