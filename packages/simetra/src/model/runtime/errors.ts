import type { MetadataRef } from "../schemas/metadata-ref"
import type { RuntimeCatalog } from "./catalog"
import { COMMAND_CORE_ERRORS } from "./core"
import type { Shortage } from "./module"
import type { ObjectOperation } from "./operation"
import type { Problem } from "./problem"

/**
 * Error codes a command or the runtime factory reports
 * (`docs/architecture/server-command.md` «Помилки»).
 */
export const COMMAND_ERROR_CODES = [
  "command.forbidden",
  "command.conflict",
  "command.invalid",
  "command.constraint",
  "command.context",
  "command.unauthenticated",
  "command.rejected",
  "command.nested",
  "command.depth",
  "command.retry-exhausted",
  "command.model-mismatch",
  "command.read-role-missing",
  "command.privileged-login",
  "command.unavailable",
  "command.timeout",
  "command.busy",
  "command.stale-client",
  "command.internal",
  // Запрошення (спека запрошень §4, §5): видача й прийняття. Прийняття
  // відмовляє одним кодом `invalid` для сплилого, невідомого й використаного
  // секрету, тож відповідь не розрізняє їх.
  "invitation.invalid",
  "invitation.already-member",
  "invitation.rate-limited",
  "invitation.not-pending",
  // Провізія службового користувача (спека принципалів §5.2): рядок учасника
  // вже не очікує — користувач заповнений чи рядок позначено.
  "principal.not-pending",
  // Ключі принципала (спека ключів §5.3, §5.4): принципал не `machine` чи
  // недійсний; межа двох живих постійних ключів; відкликання ключа своєї
  // сесії чи всіх із неї; ключ не за форматом, невідомий, відкликаний,
  // сплилий чи ключ входу там, де потрібен постійний, — одним кодом.
  "principal.not-machine",
  "principal.key-limit",
  "principal.own-session-key",
  "principal.invalid-key",
] as const

export type CommandErrorCode = (typeof COMMAND_ERROR_CODES)[number]

/**
 * `reason` values a `CommandError` carries for envelope and size limits
 * (`docs/architecture/data-read.md` «Конверт і обробник»), session changes and
 * refused origins. Most come from a schema issue's `params.reason`, which T3
 * moves into `CommandError`; `sessionChanged` and `origin` are set by the
 * handler directly. `disposed` is client-only: the data runtime sets it locally
 * and it is never on the wire (`docs/architecture/client-write.md` «Помилки»).
 */
export const LIMIT_REASONS = {
  /** A batch longer than `BATCH_MAX`. */
  batchTooLarge: "batch-too-large",
  /**
   * A tabular section array, or `records` or `expected` of a `write`, longer
   * than `TABULAR_LINES_MAX`.
   */
  tabularTooLarge: "tabular-too-large",
  /** A read with `groupBy` over the groups of its entrance (`ReadLimits`). */
  tooManyGroups: "too-many-groups",
  /**
   * Report settings name `recorder`, and a document kind that writes the
   * register is not in the runtime catalog. Remove `recorder`.
   */
  reportRecorderUnavailable: "report-recorder-unavailable",
  /**
   * An opening or closing balance together with a filter by `recorder` that is
   * not `eq` of one document joined by "and" only, or stands in a field of rows or
   * columns. A balance is taken at the moment of one document for a whole part:
   * filter the report or the part by one, or remove the balance.
   */
  reportRecorderBalance: "report-recorder-balance",
  /**
   * An opening or closing balance in a part with several branches of columns and
   * a field `period` in rows. A period stands in the rows where something moved
   * in its own branch, so a balance of the other branch would be missing. Keep
   * one branch of columns, or remove the balances and the measures computed
   * from them from `measures`, `order` and `filters`.
   */
  reportBlocksBalance: "report-blocks-balance",
  /**
   * One filter of a report names both fields and measures: a filter by fields
   * holds before the numbers are counted, one by measures after.
   */
  reportFilterMixed: "report-filter-mixed",
  /**
   * A field of the columns of a report is filtered or ordered by a measure: a
   * column has a number of its own in every row. Filter or order a field of the
   * rows by it, or the whole part.
   */
  reportColumnsMeasure: "report-columns-measure",
  /**
   * Report settings with more than `REPORT_CROSSINGS_MAX` pairs of a branch of
   * rows and a branch of columns, all parts together: each pair reads the
   * register once more. Remove a field beside others, a branch of columns or a
   * part.
   */
  reportCrossings: "report-crossings",
  /**
   * Report settings name a path `<dimension id>/<attribute id>/…` that leads to no
   * field: an `id` the catalog does not know, a start that is no dimension, a step
   * from an attribute that does not refer to one object, or an end nothing can be
   * grouped by. Build the path of the `id` of attributes, step by step.
   */
  reportPath: "report-path",
  /**
   * Report settings name one field twice: by its `id` and by the path that the
   * declared field takes. Keep one of them.
   */
  reportSameField: "report-same-field",
  /**
   * A field of a report stands in one row with others where it may not: `period`
   * in any place, `recorder` in `with`. Give `period` a field of its own above or
   * inside; write `recorder` as `field` and the others in `with`.
   */
  reportPairField: "report-pair-field",
  /**
   * Report settings name more than `REPORT_COMPUTED_FIELDS_MAX` different fields
   * computed by the code of the application, all parts, filters and orders
   * together. Remove the field at the path, or take one that is named already.
   */
  reportComputedFields: "report-computed-fields",
  /**
   * Report settings name a field computed by the code of the application, and
   * this host does not run that code. Open the report in the application, or
   * remove the field.
   */
  reportComputedHost: "report-computed-host",
  /**
   * A field of a report computed by the code of the application belongs to more
   * than `REPORT_COMPUTED_OBJECTS_MAX` objects the person sees under the filters
   * of the report. Filter the report by that object or by its attributes, or
   * remove the field: a filter by the field itself does not lower the number.
   */
  reportComputedObjects: "report-computed-objects",
  /** A value over its attribute's `maxBytes`. */
  tooLarge: "too-large",
  /** A request body over `PAYLOAD_MAX_BYTES`. */
  payloadTooLarge: "payload-too-large",
  /** A response over `RESPONSE_BUDGET_BYTES` that cannot be cut. */
  responseTooLarge: "response-too-large",
  /**
   * A read of a list whose order or condition names a field through references
   * did not fit the time of a statement (`command.timeout`): such a read joins
   * and sorts every row under the condition. Narrow the condition, or order by a
   * field of the object itself. The client does not repeat the read by itself.
   */
  narrowFilter: "narrow-filter",
  /**
   * The order or the condition of a list or a count names a path through
   * references that leads to no field: a name the catalog does not know, a step
   * after an attribute that does not refer to one object, more than
   * `REPORT_PATH_MAX` names, or an end that cannot be compared for equality or
   * refers to several kinds. Build the path from the attributes of each object.
   * In `values` of a read by keys: a name without a path, too; there an end may
   * refer to several kinds.
   * Also `isHidden` on a field of the read object itself: only a field through
   * references can be without access.
   */
  fieldPath: "field-path",
  /**
   * The order and the condition of one read name more than
   * `READ_FOREIGN_FIELDS_MAX` different fields through references. Remove the
   * field at the path, or take one that is named already.
   */
  foreignFieldsTooMany: "foreign-fields-too-many",
  /**
   * The fields in `values` of a read by keys weigh more than `LIST_VALUES_MAX`: a
   * field weighs one, and a reference to several kinds as many as its kinds.
   * Split `values` into several reads, starting a new one at the path.
   */
  listValuesTooMany: "list-values-too-many",
  /**
   * More than `READ_BATCH_FOREIGN_MAX` reads of one request order or filter by a
   * field through references, or more than `READ_BATCH_VALUES_MAX` of them read
   * `values` by `keys`. Send this read in a request of its own.
   */
  foreignReadsTooMany: "foreign-reads-too-many",
  /** The session changed between the client's request and the server. */
  sessionChanged: "session-changed",
  /** A request from an origin the handler does not accept. */
  origin: "origin",
  /** A client request after its data runtime was disposed (`command.unavailable`). */
  disposed: "disposed",
  /**
   * The client could not re-read the row its attempt is checked against: the
   * attempt is not sent (`command.unavailable`, `not_applied`; `docs/architecture/client-write.md` «`update`: база — клітинки й версія»).
   */
  baseUnread: "base-unread",
  /**
   * `markDeletion` of a row with more subordinate rows than the transaction
   * may still spread the mark to: `MARK_TARGETS_MAX` for all operations of a
   * batch together, fewer when hooks have already started
   * nearly `BATCH_MAX` phases with `ctx.run`. Mark in parts, from the bottom
   * up, one command per part: first the lower groups and subordinate rows,
   * then this row. A row that already has the requested mark is not counted.
   */
  subordinatesTooMany: COMMAND_CORE_ERRORS.invalid.subordinatesTooMany,
} as const

/**
 * The `reason` of `command.invalid` when a posted document would be left
 * reopened: movements without a posted header. An `update` of a posted document
 * reopens it and posts it again, so a later `unpost` or `markDeletion` of the
 * same document in the batch contradicts it. Unpost first: send
 * `[unpost, update]`, or `[unpost, update, markDeletion]` for the mark
 * (`docs/architecture/posting.md` «Операції й пакет»).
 */
// Одна стала для трьох: рання відмова T3, мапінг `23503` відкладеного FK
// реєстратора й фейк сервера T4.
export const REOPEN_WITHOUT_POST = "reopen-without-post"

/**
 * The `reason` of `command.internal` when the code of the application failed to
 * compute a field of a report: it threw, asked `ctx.read` a wrong query or returned
 * something else than a map of values of the declared type. `path` is the place of
 * the settings that names the field, and the cause is in the technical journal.
 * Remove the field from the report, or correct its function.
 */
export const REPORT_COMPUTED_FAILED = "report-computed-failed"

/**
 * The `reason` of `command.constraint` when a movement of a posted document
 * takes the record key of an information register that another record already
 * has. `object` is the register and `attributes` are the fields of its key.
 */
export const RECORD_KEY_TAKEN = "register.record-key-taken"

/**
 * The `reason` of `command.invalid` when the `source` of a register read names
 * a parameter that this virtual table of this register does not take: a slice
 * is bounded by a document only in a register with periodicity `Recorder`.
 * Without the refusal the read would answer without the bound.
 */
export const SOURCE_PARAMETER_UNKNOWN = "register.source-parameter"

/**
 * The `reason` of `command.invalid` when `ctx.run` sends an `update` of a
 * document whose `posting` event is still running, directly or through another
 * document. The update would post the document again from inside its own
 * posting. Change the row in `beforeWrite` instead, or write the movements by
 * the movement query of the document, not from its own event
 * (`docs/architecture/posting.md` «Події й читання для контролю»).
 */
export const POSTING_IN_PROGRESS = "posting-in-progress"

/**
 * The `reason` of `command.invalid` when `fill` names an object whose `filling`
 * event this host cannot run: its runtime was created with `objectModules:
 * "none"`. Send the request to the host of the application, or create the
 * runtime with the object modules.
 */
export const FILLING_WITHOUT_MODULES = "filling-without-modules"

/**
 * `reason` values a `command.invalid` carries for a value its attribute's
 * type refuses beyond the type itself (multilingual data spec §5.7). The place
 * inside the value stays out of the error: the client gets it from the T0
 * check itself (`checkRichText`).
 */
export const VALUE_REASONS = {
  /** A `RichText` value outside `RICH_TEXT_PROFILE`, or nested too deep. */
  richTextProfile: "rich-text-profile",
} as const

/**
 * `reason` values a `command.invalid` carries when a condition or a sort asks
 * of an attribute what its type does not give (filter operator spec §5.1).
 * `path` names the refused node; `filterOperatorRefusal` picks the value.
 */
export const OPERATOR_REASONS = {
  /** `Bytes`, `Json`, `RichText`, `Raw` and arrays: only `isNull` applies. */
  onlyIsNull: "only-isNull",
  /**
   * `Ref`, `UUID`, `Version`, `Parent` have no order: compare with `eq`, `ne`,
   * `in`. To sort by a reference, sort by its presentation attribute if it has
   * one.
   */
  equalityOnly: "equality-only",
  /** `contains` and `startsWith` apply to `String` and `Text`: use equality or order. */
  textOnly: "text-only",
} as const

/**
 * `reason` values of `command.privileged-login`: the fact through which the
 * login role of the runtime (`session_user`, itself or through any
 * membership) reaches a power the runtime must not hold (postgres profile
 * spec §4.2, "trust boundary"). When several facts hold, the reason is the
 * first in this order.
 */
export const PRIVILEGED_LOGIN_REASONS = {
  /** The owner of the platform schema or the owner role of the profile. */
  owner: "owner",
  /** A role with `SUPERUSER`. */
  superuser: "superuser",
  /** A role with `BYPASSRLS`. */
  bypassRls: "bypassrls",
  /** A role with `CREATEROLE`. */
  createRole: "createrole",
  /** `pg_execute_server_program`, `pg_read_server_files` or `pg_write_server_files`. */
  serverFiles: "server-files",
  /** `pg_read_all_data`: reads every table, past grants and RLS. */
  readAllData: "read-all-data",
  /** `pg_write_all_data`: writes every table, past grants and RLS. */
  writeAllData: "write-all-data",
  /** `pg_database_owner`: the login owns the current database. */
  databaseOwner: "database-owner",
  /** A login role of the provider (`PROVIDER_LOGIN_ROLES`). */
  providerLogin: "provider-login",
} as const

/**
 * `reason` values of `command.model-mismatch`: why the runtime refused to
 * start against the applied runtime catalog of the database
 * (`docs/architecture/server-command.md` «Старт рантайму»).
 */
export const MODEL_MISMATCH_REASONS = {
  /** No platform schema or no `simetra.marker` row: the model is not applied. */
  notApplied: "not-applied",
  /**
   * The marker row carries no runtime catalog, or the database has no
   * `simetra.applied_runtime_catalog()`: applied before the rule; apply again.
   */
  catalogNotRecorded: "catalog-not-recorded",
  /** The applied runtime catalog does not cover the host catalog. */
  incompatible: "incompatible",
} as const

/**
 * The namespace of an error `path`, set by the producer of the error:
 *
 * - `structural`: envelope heads of an operation or a read query and the
 *   containers `values`, `expectedValues`, `creatorMember`; never mapped
 *   between the logical and the wire form, so it is logical on the wire too;
 * - `attribute`: `<header attribute | keyName | versionName>[.<i>]` or
 *   `<section>[.<i>][.<attribute | section keyName>[.<j>]]` of the error's
 *   `object`;
 * - `expectedValues`: `expectedValues.<header attribute>[.<i>]` (CAS base);
 * - `creatorMember`: `creatorMember.<attribute | keyName>` (membership record);
 * - `record`: a place in a `write` of the register `object`:
 *   `filter.<attribute>`, `records.<i>[.<attribute>]` or
 *   `expected.<i>[.<attribute>]`, `<i>` from zero in the order of the input. An
 *   attribute the operation names in `filter` is refused at
 *   `filter.<attribute>`, where its value is.
 */
export const ERROR_PATH_KINDS = [
  "structural",
  "attribute",
  "expectedValues",
  "creatorMember",
  "record",
] as const

export type ErrorPathKind = (typeof ERROR_PATH_KINDS)[number]

/**
 * What became of the effect of a write that ended in an error: `applied` — it
 * stands, read the objects back, never repeat; `not_applied` — nothing was
 * written, a repeat is safe where the code allows it; `unknown` — it may or
 * may not stand, verify before any repeat.
 */
export const WRITE_FATES = ["applied", "not_applied", "unknown"] as const

export type WriteFate = (typeof WRITE_FATES)[number]

/**
 * The codes where the same input may pass later without any other action
 * (`command.stale-client` is not here: the client has to refresh first).
 * The one table for the agent and for the `retry` of a failed mutation.
 */
export const RETRYABLE_CODES = [
  "command.unavailable",
  "command.timeout",
  "command.busy",
  "command.retry-exhausted",
  "invitation.rate-limited",
] as const satisfies readonly CommandErrorCode[]

export type RetryableCode = (typeof RETRYABLE_CODES)[number]

/** Whether the same input may pass later without any other action. */
export function isRetryableCode(code: CommandErrorCode): code is RetryableCode {
  return (RETRYABLE_CODES as readonly string[]).includes(code)
}

interface CommandErrorFields {
  code: CommandErrorCode
  reason?: string
  object?: MetadataRef
  /**
   * The operation of the phase that refused, not of the command: marking a
   * posted document runs an `unpost` phase first, and an `update` of one runs
   * `unpost` before its own phase and `post` after it. A refused right of a write
   * and `ctx.reject` of a hook carry it.
   */
  operation?: ObjectOperation
  /**
   * The position (from zero) of the refused operation in the input of the
   * command. Only a refusal of a top-level `write` carries it, a single one
   * too: two operations over one register differ only by it. A refusal of the
   * whole request, of a `write` through `ctx.run` and of any other action has
   * none.
   */
  operationIndex?: number
  detail?: string
  currentVersion?: number
  kind?: "notNull" | "unique" | "check"
  /** Logical attributes of the violated constraint (kind `attribute`). */
  attributes?: string[]
  hashes?: { catalog: string; applied: string | null }
  /**
   * The rules-table section of the first incompatibility
   * (`command.model-mismatch`, `incompatible`); in-process only, the wire
   * form drops it.
   */
  section?: keyof RuntimeCatalog
  /** The id of the incompatible entry, where the section has entries; in-process only. */
  id?: string
  role?: string
  /**
   * `ctx.reject` of a posting event (`docs/architecture/posting.md` «Події й
   * читання для контролю»); on the wire the register is its UUID, the resource
   * and the key are physical columns.
   */
  shortage?: Shortage
  /**
   * All reasons of a write refused with `command.rejected`, found at once, up to
   * `PROBLEMS_MAX`; `reason` is the code of the first one. Every `path` is of the
   * kind `attribute` and names a place of `object`. A `message` is the text of the
   * application, never of the database: it may hold values of the row, so it goes
   * to the person and the agent, but not to the events of the technical journal.
   */
  problems?: Problem[]
  /** There were more problems than `problems` carries. */
  problemsTruncated?: true
  /**
   * What became of the write (the diagnostic journal spec §5.3): set on every
   * error of a write and only there; it crosses the wire (`wireWriteErrorSchema`).
   */
  fate?: WriteFate
}

/**
 * An error as the outside sees it: a code and fields, never Postgres text.
 * `path` always comes with its `pathKind`: the producer says which namespace
 * the path names, the mapper never guesses it from the string.
 */
export type CommandError = CommandErrorFields &
  (
    | { path?: never; pathKind?: never }
    | {
        /** Logical path of the offending input. */
        path: string
        /** The namespace of `path`. */
        pathKind: ErrorPathKind
      }
  )

/**
 * Whether a refusal is about another object or register than `own`: a hook
 * writes them in the same transaction. A refusal without `object` counts as
 * one of `own`; without `own` there is nothing to compare.
 */
export function isAboutAnother(
  about: MetadataRef | undefined,
  own: MetadataRef | undefined
): boolean {
  return (
    about !== undefined &&
    own !== undefined &&
    (about.kind !== own.kind || about.name !== own.name)
  )
}

/**
 * Whether a refused write may be sent again as is: nothing was written
 * (`fate` `not_applied`) and the code is in `RETRYABLE_CODES`. An error
 * without `fate`, or with `applied` or `unknown`, is never retryable — a
 * repeat could write twice. The one retry condition of a write.
 */
export function isRetryable(error: CommandError): boolean {
  return error.fate === "not_applied" && isRetryableCode(error.code)
}

/**
 * The rejection of `run` and `read`: `message` is the error code, no
 * `cause` — текст Postgres не має виходити назовні навіть через ланцюжок
 * причин.
 */
export class CommandFailure extends Error {
  readonly error: CommandError

  constructor(error: CommandError) {
    super(error.code)
    this.name = "CommandFailure"
    this.error = error
  }
}

// Єдине місце, що звужує поле `fate` до `WriteFate` (спека журналу «Сервер»
// §5.3): хибне `not_applied` дає дубль запису, тож будь-яке значення поза
// `WRITE_FATES` — `unknown`. Його беруть `thrownFate` (сервер, агент і
// маршрути шаблону) і клієнт шаблону, що читає відповідь; власну копію
// звуження в `src/server` забороняє лінт (`eslint.write-fate.js`).
/**
 * Fate of a value read from the outside (an answer body, a thrown error's
 * field): a member of `WRITE_FATES` as is, anything else — missing, foreign —
 * `unknown`, the write may stand. Never throws.
 */
export function wireFate(value: unknown): WriteFate {
  return (WRITE_FATES as readonly unknown[]).includes(value)
    ? (value as WriteFate)
    : "unknown"
}

/**
 * Fate of a value a write method rejected with, after the request was handed
 * to it: the `fate` of a `CommandFailure` read through {@link wireFate}. Never
 * throws: a revoked `Proxy` or a getter that throws reads as `unknown`.
 */
export function thrownFate(error: unknown): WriteFate {
  try {
    return wireFate(
      error instanceof CommandFailure ? error.error.fate : undefined
    )
  } catch {
    return "unknown"
  }
}
