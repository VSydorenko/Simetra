import type { LocalizedString } from "../schemas/localized-string"
import type { MetadataRef } from "../schemas/metadata-ref"
import type { ObjectOperation, Operation } from "./operation"
import type { Problem } from "./problem"
import type { ReadResultOf, ServerReadQuery } from "./read"

/** The attributes of a generated entity type, without its tabular sections. */
export type EntityHeader<E> = Omit<E, "tabularSections">

/**
 * The row `onWrite` gets: the attributes, and under `tabularSections` only the
 * sections the phase wrote — those of the draft `beforeWrite` returned; read
 * the others with
 * `ctx.read({ object, id, tabularSections: ["<section>"] })`. In the phase
 * that creates a scope root, a row its author may not read has only the key
 * and the version.
 */
export type WrittenRow<E> = EntityHeader<E> & {
  tabularSections?: E extends { tabularSections: infer S }
    ? Partial<S>
    : Record<string, Record<string, unknown>[]>
}

/**
 * The input of a phase a `beforeWrite` hook may change. Без `id` і `mark`:
 * хук не перенаправляє операцію на інший рядок, а позначку бачить у
 * `ctx.mark`.
 */
export interface Draft<E> {
  /**
   * Attributes only: a tabular section goes to `tabularSections`. They are the
   * input of the command, not the row: the `date` of a document is absent when
   * the caller omitted it, or a day `YYYY-MM-DD` without a time, because the
   * database gives the moment later, on the write. The hook may set a moment or
   * a day, or remove the date: on create that is the current time, on update
   * the date stays as it was.
   */
  values?: Partial<EntityHeader<E>>
  /** Whole section arrays of the operation; `deleteIds` is not part of the draft. */
  tabularSections?: Record<string, Record<string, unknown>[]>
  /**
   * Prefix of the automatic number of the root row of the phase. Accepted
   * only in the draft of `create`/`update` of an object with `numbering`;
   * on any other object the key is refused like an unknown one. An invalid
   * prefix is refused with `command.invalid` `reason: "number-prefix"`.
   */
  numberPrefix?: string
}

/**
 * An operation a hook may run through `ctx.run`: any but a principal key
 * operation (principal keys spec §5.3).
 */
// Операції ключів — лише верхній рівень `run` (спека ключів §5.3): ключ не йде
// в код хука, а виняток хука платформа журналює. Тип не дає їх навіть назвати.
export type HookOperation = Exclude<
  Operation,
  { action: "issuePrincipalKey" | "revokePrincipalKey" }
>

/**
 * What a hook sees and may do within its phase
 * (`docs/architecture/server-command.md` «Хуки»).
 */
export interface HookContext {
  readonly object: MetadataRef
  readonly id: string
  /** The operation of the phase, not the action of the command context. */
  readonly action: ObjectOperation
  readonly isNew: boolean
  readonly mark?: boolean
  /** Data shared by the hooks of one phase. */
  readonly additionalProperties: Map<string, unknown>
  readonly user: string
  readonly act?: { sub: string }
  /**
   * The moment to read registers and prices at, for a document date `value`
   * that may be a moment, a day `YYYY-MM-DD` or absent. Synchronous. A full
   * moment is returned as it is; today's day or nothing gives "now", one value
   * for the whole attempt from the database clock; any other day gives the last
   * instant of that day in the project time zone. An invalid value is refused.
   * The application passes the date itself: `ctx.at(draft.values?.date)`.
   * Works in `filling`, `beforeWrite` and `fillCheck`.
   */
  at(value?: string | null): string
  /**
   * Runs an operation in the same transaction and returns the row of its phase.
   * The calls of one hook run one after another, also when the hook starts them
   * together. So a hook of a nested phase must not await a call its outer hook
   * started later: that call waits for this phase, and the command ends with
   * `command.timeout`.
   * `beforeWrite` has no `run`.
   */
  run(
    operation: Exclude<
      HookOperation,
      { action: "provisionPrincipal" | "write" }
    >
  ): Promise<Record<string, unknown>>
  /** `null`: the records a `write` changes have no row of the phase. */
  run(operation: Extract<HookOperation, { action: "write" }>): Promise<null>
  /**
   * The row of the phase; `null` for a rowless operation
   * (`isRowlessOperation`): `write` and `provisionPrincipal` on the global level. A hook
   * never runs a principal key operation (principal keys spec §5.3): the
   * phase refuses one at run time with `command.invalid`.
   */
  run(operation: HookOperation): Promise<Record<string, unknown> | null>
  /**
   * Reads with the user's claims in the transaction of the hook: under the
   * command role in a command and in `filling`, under the role of the request in
   * the code of a report field. Object forms and register forms. `in` takes up to
   * `TABULAR_LINES_MAX` values (200 for a polymorphic reference), and `limit`
   * up to as many rows: one read finds the rows for all lines of a document.
   * `orderBy` and `where` of a list or a count also take a path through
   * references, such as `client.country`; a list answers such fields in `cells`
   * beside `rows`, place by place, and names in `hidden` those the user has no
   * access to.
   * `groupBy` gives up to as many groups; more are refused with
   * `too-many-groups`, never cut.
   */
  read<Q extends ServerReadQuery>(query: Q): Promise<ReadResultOf<Q>>
  /**
   * Refuses the command with `command.rejected`, `reason` = `code`,
   * `operation` = the operation of the phase of this hook (`unpost` in
   * `undoPosting`, also when a deletion mark starts it). `shortage`
   * names the register key and resource that fell short
   * (`docs/architecture/posting.md` «Події й читання для контролю»). T3 checks
   * it against the catalog: a register the document moves with a `balance`
   * virtual table, a resource of that register, and exactly the key columns of
   * the table, with values of their types. Any other `shortage` is a hook
   * anomaly (`command.internal`).
   *
   * The refusal has the same form as that of `fillCheck`: `problems` with this
   * one reason, its `path` and `message` inside.
   *
   * `message` is the reason in the words of the application: the form shows it
   * at the place `path` names, an agent gets it too. One short sentence, at
   * most 500 characters in each given language; a longer or a blank one is a
   * hook anomaly. It must hold no data that the author of the request may not
   * see. `code` is a constant without values: it goes to the journal. It has 1
   * to 64 characters of a-z, 0-9, `.` and `-` and no prefix of
   * `PLATFORM_PROBLEM_PREFIXES`; any other code is a hook anomaly.
   *
   * In a phase started by `ctx.run` the refusal carries no `path`: the form of
   * the outer command would put it at its own field. In a phase of a row a
   * deletion mark spreads to, only `code` reaches the caller, as `reason`.
   */
  reject(code: string, options?: RejectOptions): never
  /** Runs `fn` after the commit, at most once; `beforeWrite` has none. */
  afterCommit(fn: () => unknown): void
  /**
   * Adds an application event to the technical journal of the call: it stays in
   * the call buffer and is delivered after a rollback too. `name` must start
   * with `app.` and `severity` is one of `debug`, `info`, `warn`, `error`.
   * `attributes` is a producer field (`DIAGNOSTIC_FIELD_CLASSES`): the
   * application guarantees identifiers only, never personal or free-form
   * values; invalid attributes drop from the event. A dropped event (wrong
   * name or severity, more than 16 `app.*` events per call) is counted in
   * `counts.dropped` of the `runtime.call` event. Outside its hook the call is
   * refused with `command.internal`.
   */
  diagnose(event: {
    name: `app.${string}`
    severity: "debug" | "info" | "warn" | "error"
    attributes?: Record<string, string | number | boolean>
  }): void
}

/**
 * The context of `beforeWrite`: `HookContext` without the methods that write.
 * The hook runs before the row is stored, so it reads, changes its draft and
 * may refuse. Write another object in `onWrite`; when the row must refer to a
 * new object, send a batch whose first operation creates it. At run time `run`
 * and `afterCommit` fail the command with `command.internal` for as long as a
 * `beforeWrite` runs, also through the `ctx` an outer hook kept.
 */
export type BeforeWriteContext = Omit<HookContext, "run" | "afterCommit">

/**
 * What a rejection of the application points at (`docs/architecture/posting.md`
 * «Події й читання для контролю»).
 */
export interface Shortage {
  register: MetadataRef
  /** Logical name of the resource of the register. */
  resource: string
  /** `{ <logical key column of the balance virtual table>: value }`. */
  key: Record<string, unknown>
}

export interface RejectOptions {
  /** Path of an attribute or section of the object of the phase. */
  path?: string
  shortage?: Shortage
  /** The reason in the words of the application, shown as it is. */
  message?: LocalizedString
}

/**
 * Where `ctx.balances` reads the balance (`docs/architecture/posting.md` «Події
 * й читання для контролю»).
 */
export type BalanceMoment = "document" | "current" | { date: string }

/** A balance row: logical names of the virtual table, values by catalog type. */
export type BalanceRow = Record<string, unknown>

/** The context of `posting` and `undoPosting`: `HookContext` plus the balance check. */
export interface PostingContext extends HookContext {
  /**
   * Balances of a register of the document's `registerMovements`, narrowed to
   * the keys the document touched. Exists only in `posting` and `undoPosting`.
   */
  balances(
    register: string | MetadataRef,
    options?: { at?: BalanceMoment }
  ): Promise<BalanceRow[]>
}

/** One changed input of the form, in the order of its last change. */
export interface FillChange {
  /** Name of the tabular section; absent for a header attribute. */
  section?: string
  /** Key of the changed row of the section. */
  rowId?: string
  /** Logical name of the attribute. */
  attribute: string
  /**
   * What stood there when the form last took an answer of `filling`; before the
   * first one — the stored row or the opening value of a new record. In the form
   * of `draft`; `null` — it was empty; absent — not known, or the line is new.
   * With it a hook tells the price it gave itself (the one of the previous date)
   * from a price a person typed. It is a hint of the form, not a fact of the
   * database: judge no right, refusal or write by it, and work without it, too.
   * `beforeWrite` has none.
   */
  previous?: unknown
}

/** Why `filling` is called. */
export type FillCause =
  { type: "new" } | { type: "change"; changed: readonly FillChange[] }

/** The object a new one is filled from. */
export interface FillSource {
  object: MetadataRef
  id: string
}

/**
 * The context of `filling`: the reading part of `HookContext`. The call only
 * reads and ends with a rollback, so there is nothing to run, to reject or to
 * do after a commit.
 */
export type FillingContext = Pick<
  HookContext,
  "object" | "user" | "act" | "read" | "at" | "diagnose"
>

/**
 * The context of `fillCheck`: the reading part of `HookContext`, as in
 * `filling`. The check returns its problems, so it has no `reject`, and it
 * writes nothing.
 */
export type FillCheckContext = FillingContext

/** A row of a tabular section in `filling`: any of its cells, each may be `null`. */
type FillRow<R> = { [K in keyof R]?: R[K] | null }

/** Sections by the entity type, as in `WrittenRow`: each a whole array of rows. */
type FillSections<E> = E extends { tabularSections: infer S }
  ? {
      [K in keyof S]?: S[K] extends readonly (infer R)[] ? FillRow<R>[] : never
    }
  : Record<string, Record<string, unknown>[]>

/**
 * The full candidate `filling` gets: the defaults or the stored row under the
 * working values of the caller, with every row of every tabular section. An
 * erased value is `null`, also on a required attribute. The `date` of a
 * document may be a day `YYYY-MM-DD`, a moment or absent.
 */
export interface FillDraft<E> {
  /** Attributes only: a tabular section goes to `tabularSections`. */
  values?: FillRow<EntityHeader<E>>
  /** Whole section arrays. */
  tabularSections?: FillSections<E>
}

/** Names of the tabular sections of an entity type. */
type SectionName<E> = Extract<keyof FillSections<E>, string>

/**
 * One state of the object of a phase: the stored one, or the candidate, which is
 * the stored one under the draft. A copy: changing it changes nothing of the
 * write.
 *
 * `null` is a value that was erased or is stored empty. An absent key means that
 * nobody named the attribute and it has no constant default: the database may
 * still fill it (the current time, an automatic number) or refuse the row. The
 * same holds for the cells of a new line, and for the marks the system keeps
 * (`deletionMark`, `posted`, `isFolder`): test them with `=== true`.
 */
export interface Candidate<E> {
  /** Attributes only: the lines come from {@link Candidate.rows}. */
  readonly values: FillRow<EntityHeader<E>>
  /**
   * All lines of one tabular section, in the order of the draft when it names
   * the section, with the key of each and without the owner and the number: they
   * may go back into the draft as they are. The stored lines are read once per
   * section, only when a hook asks, with the rights of the person.
   */
  rows<S extends SectionName<E>>(
    section: S
  ): Promise<NonNullable<FillSections<E>[S]>>
}

/**
 * What `filling` returns: the changes, in the shape of a draft. An absent key
 * leaves the value as it is and `null` erases it; a returned tabular section is
 * the whole array of its rows. A row may omit cells and its key: the server
 * gives a key to a new row. The result must be consistent in itself: no form
 * handler runs after it, so a price comes together with the amount computed
 * from it.
 */
export type FillResult<E> = FillDraft<E>

/**
 * Hooks of one object, keyed by 1C write events (ADR-0071). Методи, а не
 * властивості-функції: так модуль типу сутності вкладається в мапу
 * `ObjectModule<object>` host-а.
 */
export interface ObjectModule<E extends object = Record<string, unknown>> {
  /**
   * Fills the form of a new object or recomputes it after a change; declared as
   * the `filling` event in the metadata of the object. Writes nothing.
   */
  filling?(args: {
    ctx: FillingContext
    cause: FillCause
    source?: FillSource
    draft: FillDraft<E>
  }): FillResult<E> | Promise<FillResult<E>>
  /**
   * Changes the draft or refuses, before the row is stored. It runs only after
   * the database admitted the person: an existing row is already locked and
   * read as the last writer left it. The core judges the result once more.
   *
   * Compute from `candidate`: it has the whole object also when one cell
   * changed. Compare with `stored` to see what changed: a line with another
   * product and no price has the price of the previous product in `candidate`.
   * Return only `draft`; `candidate` and `stored` are copies.
   */
  beforeWrite?(args: {
    ctx: BeforeWriteContext
    /** What the operation names: an absent key is not an erased value. */
    draft: Draft<E>
    /** The stored row, as the last writer left it; absent for a new row. */
    stored?: Candidate<E>
    /** The stored row, or the defaults of a new one, under the draft. */
    candidate: Candidate<E>
  }): Draft<E> | Promise<Draft<E>>
  /**
   * Returns everything the object lacks, at once; an empty list lets the write
   * go on. Runs on `create`, `update` and `post`, after `beforeWrite` and before
   * the row is stored or posted, once the database admitted the person. The
   * platform puts the empty required attributes into the same refusal
   * (`command.rejected` with `problems`).
   *
   * `code` is a constant without values: it goes to the journal. `path` names
   * an attribute (`contract`), a cell (`lines.2.price`, where the number is the
   * position from zero in `candidate.rows("lines")`) or a section (`lines`).
   *
   * It runs also when the platform already found an empty required attribute:
   * any value of `candidate` may be `null` or absent, and the check must not
   * throw on it. The empty attributes of the platform come first, then the list
   * in its order, up to `PROBLEMS_MAX` problems; a `message` at a cell replaces
   * the word of the platform about the same cell. A row that `beforeWrite` added
   * has no place on the screen, so its problem names the whole section.
   *
   * A wrong answer (no array, a code outside the rule, an unknown `path`, a row
   * beyond the candidate, a longer `message`) fails the command with
   * `command.internal`: it never counts as "nothing is missing". In the creation
   * of a scope root the root is checked first, then the membership of its
   * creator, whose empty required attributes the database names one by one.
   */
  fillCheck?(args: {
    ctx: FillCheckContext
    /** The row as it is to be stored: the stored one under the draft. */
    candidate: Candidate<E>
    /** The stored row, as the last writer left it; absent for a new row. */
    stored?: Candidate<E>
    /**
     * The document is to be posted: the operation is `post`, or the last
     * `create` or `update` before a `post` of the same document in the batch, or
     * the last `update` of a posted document. `false` for a draft and for an
     * earlier write of the batch, which a later one may complete: ask then only
     * for what a draft needs.
     */
    forPosting: boolean
  }): readonly Problem[] | Promise<readonly Problem[]>
  onWrite?(args: { ctx: HookContext; row: WrittenRow<E> }): void | Promise<void>
  /**
   * After the core `post` wrote the movements, also when an `update` of a posted
   * document posts it again. `row` has no tabular sections:
   * read them with `ctx.read({ object, id, tabularSections: ["<section>"] })`.
   */
  posting?(args: {
    ctx: PostingContext
    row: EntityHeader<E>
  }): void | Promise<void>
  /** After the core `unpost` deleted the movements; `row` as in `posting`. */
  undoPosting?(args: {
    ctx: PostingContext
    row: EntityHeader<E>
  }): void | Promise<void>
}

/** Keys an object module may define. */
export const OBJECT_MODULE_KEYS = [
  "filling",
  "beforeWrite",
  "fillCheck",
  "onWrite",
  "posting",
  "undoPosting",
] as const

/** Types an object module by its generated entity type; returns it as is. */
export function defineObjectModule<E extends object>(
  module: ObjectModule<E>
): ObjectModule<E> {
  return module
}

/**
 * What the code of a report field may do: read, and nothing else. The report is
 * one read-only snapshot, so `ctx` has no method that writes, refuses or starts
 * another operation.
 *
 * `read` gives only the rows the person may read, a pinned agent only those of
 * its scopes. It may give more than the report shows: a scope the person reads
 * without the right to use this report there. `at()` without a value is the
 * "now" of the report, the same for every field.
 */
export type ReportFieldContext = Pick<
  HookContext,
  "user" | "act" | "read" | "at" | "diagnose"
>

/**
 * Gives the value of a report field for each object: a map from `id` to the
 * value, of the type `computed.type` declares.
 *
 * **The value of an object depends on that object alone.** `ids` only says whom
 * the report asks about: it is not the whole, and it is narrower in a drill-down
 * and for a person with fewer rights. So never compare the `ids` with each
 * other: for a class ABC read the turnover of all objects with `ctx.read` and
 * rank by that. The function gets neither the period nor the filters of the
 * report, because a value that followed them would differ between a cell and its
 * drill-down: choose a period of your own, such as the last 12 months from
 * `ctx.at()`.
 *
 * `ids` has no repeats and only objects the person may read, at most
 * `REPORT_COMPUTED_OBJECTS_MAX`; one `ctx.read` with `in` takes them all. An
 * object without a key in the map, or with `null`, has an empty value. A key
 * outside `ids` or a value of another type fails the report. The person sees the
 * value as it is: return nothing that is closed to them.
 */
export type ReportFieldFunction = (args: {
  ctx: ReportFieldContext
  ids: readonly string[]
}) => ReadonlyMap<string, unknown> | Promise<ReadonlyMap<string, unknown>>

/** The code of a report: one function for each field with `computed`, by its name. */
export interface ReportModule {
  fields: Readonly<Record<string, ReportFieldFunction>>
}

/** Keys a report module may define. */
export const REPORT_MODULE_KEYS = ["fields"] as const

/** Types the module of a report, `<Name>.module.ts` beside it; returns it as is. */
export function defineReportModule(module: ReportModule): ReportModule {
  return module
}

/**
 * The modules of an application, keyed `"<kind>.<name>"`: of the objects and of
 * the reports (`"Report.<name>"`). The generated `object-modules.server.ts` has
 * this map.
 */
export type ObjectModules = Readonly<
  Record<string, ObjectModule<object> | ReportModule>
>
