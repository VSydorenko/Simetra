import {
  isPlainObject,
  plainCopy,
  sectionLineFields,
  type CatalogIndex,
} from "simetra/model"
import { DataError, ident, knownField, what } from "./errors"
import type { FillOptions, FillOutcome, FillRequest } from "./fill"
import { runtimeHandleOf } from "./runtime/handle"
import type { DataRuntime } from "./runtime/runtime"
import type { CoreSession } from "./store/core"
import type { FillCall } from "./store/fill-call"
import type {
  CreateOptions,
  MarkDeletionOptions,
  UpdateOptions,
} from "./store/overlay"
import type {
  Key,
  Mutation,
  ObjectName,
  PerformPayload,
  PerformTarget,
  SectionLines,
  RegisterWriteOperation,
  Values,
} from "./store/types"

/**
 * The write API of the data runtime (`docs/architecture/client-write.md`). Each call is one
 * mutation in the journal and one `run`, with the `await` policy.
 */
export interface DataWriter {
  /**
   * Sends the changed attributes of one row with `expectedVersion`, the
   * confirmed version the edit is based on, and `versionEpoch`, the epoch of
   * that version (`RowView.versionEpoch`): a number is comparable only within
   * its epoch. A draft that outlives the shown row must pass the pair; a
   * command over the row shown now may omit the epoch, and the fallback the
   * core then takes is not a protection. The shown row keeps its values
   * until the answer and has the state `pending`; `settled` resolves when
   * the attempt settles and never rejects. Throws synchronously, before the
   * transport, only for a caller error, as a `DataError`: `data.unknown-object`
   * for a name outside the catalog, `data.field-not-writable` for the key or
   * the version of the row in `values` or for an attribute the catalog does
   * not let `update` write, `data.unknown-attribute` for a field the object
   * does not declare, `data.base-values-incomplete` for `baseValues` that do
   * not cover every field of `values`, `data.version-required`, and before
   * them `data.value-not-copyable` for a field of `values` or `baseValues`
   * that has no full copy: a field is plain data — primitives, arrays and
   * plain objects of them; at any depth a `Date`, a class instance, a
   * function, a symbol, a cycle, a hole or a getter that throws has none. A
   * copied value that does not fit the type of the attribute settles
   * `command.invalid` with its `path`. A refusal by the write
   * state settles failed with its `DataError`, without the transport and
   * with the journal unchanged: `data.journal-full`. An update of a key
   * whose attempt is in flight waits in the key queue and starts once that
   * attempt settles; an update of a key with a `failed`, `conflict` or
   * `unknown` mutation replaces the ones whose fields it covers.
   *
   * Send only the changed fields, with `baseValues` or without: a refused
   * edit gives way only to a newer one that covers its fields. An edit with
   * `baseValues` that was refused without being written leaves the journal
   * once a newer edit with `baseValues` covers its fields — its `settled`
   * keeps the refusal — and the newer one, made from the refused values, is
   * checked against the bases of the refused one. A newer update replaces
   * every other refusal it covers too, on a busy key as on a free one, without
   * taking its base; a refused edit with `baseValues` is covered only by an
   * edit with `baseValues`, an erased refusal by any newer mutation. An `unknown`, erased
   * or not, that settles behind the newer update stays with its actions until
   * that update settles `ok` or a new edit replaces it.
   *
   * With `baseValues` — the value of each field of `values` when the edit
   * began — their bases go as `expectedValues` (a concurrent change of
   * another field is kept). A field equal to its base, compared in the wire
   * form of its type (`1.5` and `1.50` differ: another notation of a value is
   * an edit), is not sent, whatever the key queue holds: an earlier
   * edit or refusal of that field keeps its value and actions. With a field
   * left the update settles `{ ok: true }` only from the server's answer to
   * its own `run`. With none left it is a local `noop`: it settles
   * `{ ok: true, rows: [undefined], writtenVersions: [undefined], versionEpoch: undefined }` at once,
   * outside the journal and without the write admission or a `run`, and
   * leaves every refusal in place; `ok` without a `run` does not confirm
   * the value on the server. A base is the value the user saw in the field:
   * over an own edit still in flight, the value of that edit
   * (`RowView.fields`). For a document date sent as a day without a time that
   * value is the day: the same day is then no edit, and an edit called while
   * that write is in flight stands over the moment the server gave. Called after
   * its answer, pass as the base the moment of the row its `settled` carries:
   * the day settles `conflict`. The
   * bases are checked before the attempt against
   * the confirmed row; when the stored row is not confirmed — missing,
   * removed, hidden, marked stale by a version epoch switch or a newer known
   * version, of another epoch, or no current epoch is known yet (after
   * hydration) — or a lazy field is not loaded, the key is first re-read by
   * key and the bases are checked against that answer. A base that does not
   * match settles `conflict` without the transport; a re-read that gives no
   * row settles `failed` (`command.unavailable`) without the transport,
   * with `retry` unless the row is hidden or removed. A version refusal gets one retry over a re-read row whose
   * bases still match. Without `baseValues` every given field is sent,
   * with `expectedVersion` as given: called while an own write of the key is
   * in flight, the update settles `conflict` after that write settles `ok`,
   * even over other fields. Wait for its `settled` and pass
   * the last of `writtenVersions` with `versionEpoch` of the result, or give
   * `baseValues`.
   *
   * The confirmed row of the own write (its `run` answer or the
   * confirmation re-read) is judged by the filter of every live `full` and
   * `window` view of the object that holds the key, once the key queue
   * empties with no refusal left unresolved (while a successor waits or a
   * refusal awaits `cancel`, `dismiss` or `retry`, the row stays): a view whose filter
   * refuses it drops the row without a re-read, one that still accepts it
   * keeps it in place; a refusal alone changes no composition. A changed sort
   * field shows in `needsRefresh` of the view as soon as the row shows it, and
   * goes when the value returns.
   */
  update(
    object: ObjectName,
    id: Key,
    values: Values,
    options: UpdateOptions
  ): Mutation
  /**
   * Creates one row. Its id is `options.key`, the same for every attempt to save
   * the same new row, or one the writer generates (`crypto.randomUUID`): a second
   * `create` without the key after an `unknown` outcome may give a second row.
   * `values` never carry the key. A scope kind root takes no id — the
   * server generates it. The host learns the id from the row `settled`
   * resolves with. The values go as given: `create`
   * fills none (a missing field gets the column default; `defaults` gives
   * the initial values of a form). The row shows nowhere until the answer;
   * `settled` resolves `{ ok: true }` only from the server's answer to its own
   * `run`, and the confirmed row then appears once, first, in every live
   * `full` and `window` view of the object whose filter accepts it — unless
   * its scope was purged or lost to the rights since the call; then it shows
   * nowhere and `settled` carries `rows: [undefined]`; so does an answer of
   * another row version epoch than the session's (also while no read has
   * given one yet) — the row appears with the next load or `refresh()`. A
   * view with `include` shows the row's references as `null` until its next
   * re-read. A refusal
   * leaves the mutation in the journal with its state and actions. Throws
   * synchronously only for a caller error, as a `DataError`:
   * `data.unknown-object` for a name outside the catalog,
   * `data.field-not-writable` for the key or the version of the row in
   * `values` or in `creatorMember`, or for an attribute the catalog does not
   * let `create` write in either, `data.unknown-attribute` for a field the
   * object does not declare, `data.creator-member-not-taken` for
   * `creatorMember` on an object that is not a scope root with a creator,
   * `data.create-key-invalid` and `data.create-key-busy` for `options.key`,
   * and before them `data.value-not-copyable` for a field of `values` or
   * `creatorMember` that has no full copy, as in {@link update};
   * `data.journal-full` settles failed without the transport.
   */
  create(object: ObjectName, values: Values, options?: CreateOptions): Mutation
  /**
   * Sets or clears the deletion mark of one row by id and the confirmed
   * version (`expectedVersion`, with its `versionEpoch` as for `update`; the
   * version path only: no `baseValues`).
   * The server spreads the mark to the subordinate rows; their new state
   * comes with signals and rereads, not with this mutation.
   * It always sends a `run`, even when the mark equals the current value,
   * and `settled` resolves `{ ok: true }` only from the server's answer to
   * it; the shown row keeps its values until then and has the state
   * `pending`. The key queue, the write admission and the table of codes
   * and states are those of `update`: a refusal leaves the mutation in the
   * journal with its state and actions, and a failed `markDeletion` is
   * replaced only by another one. Throws synchronously, before the
   * transport, only for a caller error, as a `DataError`: `data.unknown-object`
   * for a name outside the catalog, `data.version-required`;
   * `data.journal-full` settles failed without the transport.
   * The confirmed row of the own write is judged once the key queue empties and no
   * refusal is left unresolved, as for `update`: a view whose filter refuses it drops the row without a
   * re-read.
   */
  markDeletion(
    object: ObjectName,
    id: Key,
    mark: boolean,
    options: MarkDeletionOptions
  ): Mutation
  /**
   * Performs a standard action by name (`docs/architecture/client-write.md` «Пакет команди»):
   * one call is one mutation per row, sent as one `run` in one transaction.
   * `update`, `markDeletion`, `post` and `unpost` take a row `{ key,
   * expectedVersion, versionEpoch? }` (the pair, as in the options of
   * `update`) or an array of rows, `create` takes `{ new: true, key?,
   * creatorMember? }`, `post` also `{ new: true, key }`: take the key once per
   * new row, so a repeat after a lost answer gives no second document.
   * `values` and `tabularSections` go to `update`, `create` and `post`, `mark` to `markDeletion`; `values` or `mark`
   * the action does not take is ignored, as are `tabularSections` by
   * `markDeletion` and `unpost`. A row target gives one
   * {@link Mutation}, an array gives `readonly Mutation[]` in the order of the
   * targets, each an independent mutation of its own key; an empty array gives
   * `[]`. No bases are taken: `update`, `post` and `unpost` send the version of
   * the target as given, so behind an own write of the key still in flight an
   * `update` or an `unpost` settles `conflict`, as {@link update} without
   * `baseValues`. Every target of a selection is validated before the first
   * mutation starts, so a synchronous error never leaves half of a selection
   * running.
   *
   * `tabularSections` is a section name to its whole array of lines in the
   * shown order, saved in the same `run` as the row; a line carries its key and
   * the attributes the write takes, by logical names. A section left out is not
   * written, an empty array means no lines, and a line of the server the array
   * leaves out is deleted: over an existing row build it only from lines read
   * whole in the version of the target. Take the key of a line once, as the
   * key of the row: a repeat then gives no second line. The lines are part of
   * the mutation: `retry` sends them as they were at the call, and what erases
   * the values erases them. An `ok` puts no line in the store: read the section
   * for them.
   *
   * `post` with `values` or `tabularSections` saves and posts in one transaction; a refusal of
   * either writes nothing. An `update` is one operation over a posted row too:
   * the server posts the row again itself, and a refusal of that posting
   * (`operation` `post`) writes nothing. While another own mutation of the row has not settled, `post`
   * (and `retry` of a refused one) settles `refused` with `data.key-busy`,
   * without the journal and the transport: await its `settled` and post again.
   *
   * `markDeletion` settles `{ ok: true, key, rows: [undefined] }` (`key` of
   * the target) locally, without the transport, only when the row is
   * confirmed, already has the requested mark and the key has no own
   * mutation; otherwise it sends a `run` as the method does. Throws synchronously, before the transport, only for a
   * caller error, as a `DataError` with a stable code: an object
   * outside the catalog (`data.unknown-object`), a name that is not a
   * standard action (`data.perform-unknown-action`; custom actions arrive
   * with #816), a standard action the writer does not perform, or `post` and
   * `unpost` of an object without posting
   * (`data.perform-not-performable`), `delete` until #208
   * (`data.perform-delete-pending`), an action given a target of the wrong
   * form, `post` of a new row without `key` included
   * (`data.perform-target-mismatch`), `markDeletion` without a boolean
   * `mark` (`data.perform-mark-required`), a payload that is neither an
   * object nor `undefined` or whose `tabularSections` is not an object of
   * arrays of lines (`data.perform-payload-invalid`), and `tabularSections`
   * in `create` of a scope kind root (`data.perform-root-tabular-sections`).
   * Of the lines themselves: a section the object does not declare
   * (`data.unknown-section`), a line whose key is absent, is not a
   * lowercase UUID or repeats in its section (`data.line-key-invalid`),
   * a line with a field the write does not take, its number and its owner
   * included (`data.unknown-attribute`).
   * The codes of `values` and of the target are those of {@link update} and
   * {@link create}.
   * A field of `values`, `creatorMember` or a line that has no full copy is
   * `data.value-not-copyable`, as in {@link update}, before every other code.
   * `DataError` `data.version-required` for an `expectedVersion` that is not
   * a safe integer of at least 1 or a `versionEpoch` that is not an epoch; it is thrown before the `noop` decision.
   */
  perform(
    object: ObjectName,
    action: string,
    target: Extract<PerformTarget, readonly unknown[]>,
    payload?: PerformPayload
  ): readonly Mutation[]
  perform(
    object: ObjectName,
    action: string,
    target: Exclude<PerformTarget, readonly unknown[]>,
    payload?: PerformPayload
  ): Mutation
  /**
   * Writes records of an independent information register: one call is one
   * mutation, one `run` and one transaction. The modes, the key and
   * `expected` of an operation: {@link RegisterWriteOperation}.
   *
   * - To add a record from a form, use `merge` with `expected: []`: an occupied
   *   key settles `conflict`, while `keepExisting` passes over it silently.
   * - To change the key, pass two operations over the register: `replace` of the
   *   old key with empty `records`, then `merge` of the new one with
   *   `expected: []`. The second creates a record, so it names every field to keep.
   *
   * A record has no id, so the write stands outside the journal and the key
   * queue: until the answer the views show the previous values, and two writes
   * of one record do not wait for each other. The status (`mutationStatus`,
   * `useMutation`) goes `pending`, then by the answer of its `run`:
   *
   * - `settled` — `{ ok: true, key: undefined, rows: [undefined, …] }`, one
   *   `undefined` per operation;
   * - `conflict` (`cancel`) — a record differs from `expected`, nothing is
   *   written; `error.operationIndex` names the operation;
   * - `unknown` (`dismiss`) — the write may stand: the answer is lost;
   * - `failed` (`cancel`) — any other refusal, nothing is written; a register
   *   marked stale-client fails so without the transport;
   * - `dropped` (`dismiss`) — the runtime closed before the answer; a call on a
   *   closed runtime is `refused`.
   *
   * There is no `retry` and no `overwrite`: the form holds what the user typed,
   * and a repeat is a new call. After `ok`, `conflict` and `unknown` every view
   * of the register is read again, and by the moment `settled` resolves each is
   * `isUnconfirmed` (`useResult`) until a read that started later succeeds:
   * judge a view only when it is `ready` and not `isUnconfirmed`. After
   * `conflict` and `unknown` show the record re-read so next to what the user
   * typed, and take the new `expected` from it only when the user saves again:
   * an automatic repeat would erase the foreign change. A repeat with the old
   * `expected` does no harm — if the first write reached the database, it
   * settles `conflict`. The writer itself never repeats a `run`.
   *
   * Throws synchronously, before the transport, only for a caller error, as a
   * `DataError`: `data.unknown-object` for a name that is not a register of the
   * catalog, `data.perform-not-performable` for a register without the
   * operation, `data.perform-payload-invalid` for an empty array, an
   * operation of a wrong form or a record of `expected` whose value of an
   * attribute of `filter` is another one (the record of another key), `data.unknown-attribute`,
   * `data.base-values-incomplete` for a field a record changes and `expected` of
   * the same key does not name, and before them `data.value-not-copyable`, as in
   * {@link update}.
   */
  writeRecords(
    register: ObjectName,
    operations: readonly RegisterWriteOperation[]
  ): Mutation
  /**
   * The initial values of a new row of the object: the literals and `empty`
   * of its attributes' `defaultValue`, and the attributes that carry the
   * owning user, filled with the current user's id (none before the rights
   * snapshot arrives). Only the fields a `create` writes: the author
   * (`createdBy`) is set by the server. A number of a `Numeric` or `BigInt`
   * attribute is a decimal string. Values the database computes (`now`,
   * `today`, `newUuid`) stay out. A fresh object every call; `data.unknown-object` for a
   * name outside the catalog.
   */
  defaults(object: ObjectName): Values
  /**
   * Asks the `filling` hook of the object for the values that depend on the
   * server: a price of a product. Writes nothing, checks no version, enters no
   * journal and puts nothing in the store: the answer belongs to the caller.
   * Resolves with one of three outcomes. `filled` — the changes; without
   * `values` and `tabularSections` the application changed nothing; an
   * attribute or a section this catalog does not know is dropped, as in a read, a
   * value it cannot read is `command.unavailable`. `stale` —
   * the rights, the row, the scope of the new record or the source changed on
   * the way: the content is dropped, ask again. `refused` — the server's
   * `error`, or `command.timeout` when no answer came in time; nothing is
   * repeated by itself, `command.busy` included.
   *
   * Pass every working value a write of the record takes: `create` for
   * `{ new: true }`, `update` for `{ id }`; `null` is an erased value. A header
   * attribute of `content` the operation does not write is
   * `data.field-not-writable`, and one of a line is `data.unknown-attribute`,
   * both as in {@link perform}; an attribute only `cause.changed` names is not
   * refused for it. An `autotime` date may be a day without a time, both ways.
   * `cause.changed` is in the order of the last change. Aborting
   * `options.signal` rejects with its reason. Rejects, before the transport, for
   * a caller error, as a `DataError`: `data.unknown-object`,
   * `data.unknown-attribute`, `data.unknown-section`,
   * `data.field-not-writable`, `data.fill-request-invalid` for a target that
   * names no record or `values` that are not an object, `data.line-key-invalid`,
   * `data.perform-payload-invalid` and `data.perform-root-tabular-sections` as
   * in {@link perform}, `data.value-not-copyable` as in {@link update}.
   */
  fill(request: FillRequest, options?: FillOptions): Promise<FillOutcome>
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

type ValueInput =
  | "values"
  | "baseValues"
  | "creatorMember"
  | "tabularSections"
  | "filter"
  | "records"
  | "expected"
/** `section` — the tabular section of the line or of the array without a copy. */
type Refuse = (input: ValueInput, field?: string, section?: string) => DataError

/**
 * Повна копія запису значень або помилка викликача. Примітив і `null` на
 * місці запису судить ядро; масив чи функція з полями копії не мають.
 */
function valuesOf<T>(values: T, input: ValueInput, refuse: Refuse): T {
  if (Object(values) !== values) return values
  if (!isRecord(values)) throw refuse(input)
  // `fromEntries` лишає власний ключ `__proto__` даними.
  return Object.fromEntries(
    Object.keys(values).map((name) => {
      let copy: ReturnType<typeof plainCopy>
      try {
        copy = plainCopy(values[name])
      } catch {
        // Геттер самого поля кинув: копії немає.
      }
      if (copy === undefined) throw refuse(input, name)
      return [name, copy.value]
    })
  ) as T
}

/**
 * Знімок власних полів об'єкта; глибоко — лише запис значень `name`. Так ідуть
 * опції методу: ядро читає з них поля й не судить їхнього виду, тож функція чи
 * масив з полями пронесли б живу базу. Не-об'єкт судить ядро.
 */
function fieldsOf<T>(input: T, name?: ValueInput, refuse?: Refuse): T {
  if (Object(input) !== input) return input
  const out = { ...(input as Record<string, unknown>) }
  if (name === undefined || refuse === undefined || !(name in out))
    return out as T
  // `baseValues` не записом відхиляє ядро своїм кодом (`baseCovers`).
  if (name !== "baseValues" || isRecord(out[name]))
    out[name] = valuesOf(out[name], name, refuse)
  return out as T
}

/**
 * Повна копія рядків ТЧ, заморожена на кожному рівні; рядок копіює
 * {@link valuesOf}. Примітив на місці запису, масиву чи рядка судить ядро;
 * `Map` чи екземпляр класу на місці запису — теж: копія їхніх власних полів
 * мовчки втратила б рядки.
 */
function linesOf(sections: unknown, refuse: Refuse): unknown {
  if (Object(sections) !== sections) return sections
  if (!isRecord(sections)) throw refuse("tabularSections")
  if (!isPlainObject(sections)) return sections
  const copyOf = (name: string): unknown => {
    const inLine: Refuse = (input, field) => refuse(input, field, name)
    const lines = sections[name]
    if (Object(lines) !== lines) return lines
    if (!Array.isArray(lines)) throw inLine("tabularSections")
    // `Array.from` проходить і дірки: `map` лишив би їх у копії непоміченими.
    return Object.freeze(
      Array.from(lines, (line: unknown) =>
        Object.freeze(valuesOf(line, "tabularSections", inLine))
      )
    )
  }
  return Object.freeze(
    Object.fromEntries(
      Object.keys(sections).map((name) => {
        try {
          return [name, copyOf(name)]
        } catch (error) {
          // Кинув геттер самої ТЧ чи рядка: копії немає.
          throw error instanceof DataError
            ? error
            : refuse("tabularSections", undefined, name)
        }
      })
    )
  )
}

/**
 * Повна копія операцій `writeRecords`: `filter` і кожен запис. `Map` чи
 * екземпляр класу на місці запису відмовлено тут: копія їхніх власних полів
 * порожня, і заміна мовчки стерла б записи. Решту хибного виду судить ядро.
 */
function operationsOf(operations: unknown, refuse: Refuse): unknown {
  if (!Array.isArray(operations)) return operations
  const rowOf = (row: unknown, input: ValueInput): unknown => {
    if (isRecord(row) && !isPlainObject(row)) throw refuse(input)
    return valuesOf(row, input, refuse)
  }
  const copyOf = (op: Record<string, unknown>, input: ValueInput): unknown => {
    try {
      const given = op[input]
      // `Array.from` проходить і дірки, щоб ядро їх побачило.
      return Array.isArray(given)
        ? Array.from(given, (row: unknown) => rowOf(row, input))
        : rowOf(given, input)
    } catch (error) {
      // Кинув геттер самого поля: копії немає.
      throw error instanceof DataError ? error : refuse(input)
    }
  }
  return Array.from(operations, (op: unknown) =>
    isPlainObject(op)
      ? {
          mode: op.mode,
          filter: copyOf(op, "filter"),
          records: copyOf(op, "records"),
          expected: copyOf(op, "expected"),
        }
      : op
  )
}

/** Знімок цілі чи `payload` дії `perform`: хибний вид лишається, його відхиляє ядро. */
const inputOf = <T>(input: T, name?: ValueInput, refuse?: Refuse): T =>
  isRecord(input) ? fieldsOf(input, name, refuse) : input

/**
 * Builds the writer of a core; `createDataRuntime` calls it once and keeps
 * the writer in the runtime handle. The input of the caller (`values`,
 * `baseValues`, `creatorMember`, `tabularSections`, `payload`, the targets of `perform`,
 * the operations of `writeRecords`) is
 * copied once here, on the public boundary, each field in full: neither a getter
 * nor a later change by the caller, also inside a `Json` value, changes a
 * queued edit or its base. The copy is frozen, the object of the caller is not. A field that has no full copy is
 * `data.value-not-copyable`, thrown before the core sees the call. `index` is
 * the client catalog: the error names only what it declares.
 */
export function createWriter(
  core: CoreSession,
  index: Pick<CatalogIndex, "byRef" | "byId" | "registerByRef">,
  fill: FillCall
): DataWriter {
  const perform = core.perform as (
    object: ObjectName,
    action: string,
    target: PerformTarget,
    payload?: PerformPayload
  ) => Mutation | readonly Mutation[]

  const refusing =
    (
      action: "update" | "create" | "perform" | "fill",
      object: ObjectName
    ): Refuse =>
    (input, field, section) => {
      const entry = index.byRef.get(object)
      const membership = entry?.creatorMembership
      const owner =
        input === "creatorMember"
          ? membership === undefined
            ? undefined
            : index.byId.get(membership)
          : entry
      const on =
        entry === undefined
          ? what`an object outside the catalog`
          : what`${ident(`${entry.kind}.${entry.name}`)}`
      const known = entry?.tabularSections.find((s) => s.name === section)
      const at =
        section === undefined
          ? what`${ident(input)}`
          : known === undefined
            ? what`a section outside the object in ${ident(input)}`
            : what`${ident(input)}.${ident(known.name)}`
      const fields =
        section === undefined
          ? (owner?.attributes ?? [])
          : known === undefined
            ? []
            : sectionLineFields(known)
      return new DataError(
        "data.value-not-copyable",
        field !== undefined
          ? what`${ident(action)} on ${on}: ${at} has no full copy of ${knownField(fields, field)}`
          : section === undefined
            ? what`${ident(action)} on ${on}: ${at} is not a plain object of fields`
            : what`${ident(action)} on ${on}: ${at} is not an array of lines, each a plain object of fields`
      )
    }

  const refusingRecords =
    (register: ObjectName): Refuse =>
    (input, field) => {
      const entry = index.registerByRef.get(register)
      const on =
        entry === undefined
          ? what`a register outside the catalog`
          : what`${ident(`${entry.kind}.${entry.name}`)}`
      return new DataError(
        "data.value-not-copyable",
        field === undefined
          ? what`writeRecords on ${on}: ${ident(input)} is not a plain object of fields`
          : what`writeRecords on ${on}: ${ident(input)} has no full copy of ${knownField(entry?.records?.columns ?? [], field)}`
      )
    }

  return Object.freeze({
    update: (object, id, values, options) => {
      const refuse = refusing("update", object)
      return core.update(
        object,
        id,
        valuesOf(values, "values", refuse),
        fieldsOf(options, "baseValues", refuse)
      )
    },
    create: (object, values, options) => {
      const refuse = refusing("create", object)
      return core.create(
        object,
        valuesOf(values, "values", refuse),
        fieldsOf(options, "creatorMember", refuse)
      )
    },
    markDeletion: (object, id, mark, options) =>
      core.markDeletion(object, id, mark, fieldsOf(options)),
    perform: ((
      object: ObjectName,
      action: string,
      target: PerformTarget,
      payload?: PerformPayload
    ) => {
      const refuse = refusing("perform", object)
      // Геттер `payload` прочитано раз, у знімку `inputOf`.
      const payloadOf = (given: PerformPayload | undefined) => {
        const copy = inputOf(given, "values", refuse)
        return isRecord(copy) && "tabularSections" in copy
          ? { ...copy, tabularSections: linesOf(copy.tabularSections, refuse) }
          : copy
      }
      const targetOf = <T>(one: T) => inputOf(one, "creatorMember", refuse)
      return perform(
        object,
        action,
        Array.isArray(target)
          ? (target.map((one) => targetOf(one)) as PerformTarget)
          : targetOf(target),
        // Позначка й скасування проведення полів не беруть: зайве поле `payload` ігнорується, не судиться.
        action === "markDeletion" || action === "unpost"
          ? inputOf(payload)
          : (payloadOf(payload) as PerformPayload | undefined)
      )
    }) as DataWriter["perform"],
    writeRecords: (register, operations) =>
      core.writeRecords(
        register,
        operationsOf(
          operations,
          refusingRecords(register)
        ) as readonly RegisterWriteOperation[]
      ),
    defaults: (object) => core.defaults(object),
    // Копія до першого очікування: запит чекає знімка прав, а форма живе далі.
    fill: async (request, options) => {
      const refuse = refusing("fill", request.object)
      const { values, tabularSections } = request.content
      return fill(
        {
          ...request,
          content: {
            values: valuesOf(values, "values", refuse),
            ...(tabularSections === undefined
              ? {}
              : {
                  tabularSections: linesOf(
                    tabularSections,
                    refuse
                  ) as SectionLines,
                }),
          },
        },
        options
      )
    },
  } satisfies DataWriter)
}

/** The writer of a runtime made by `createDataRuntime`. */
export function writerOf(runtime: DataRuntime): DataWriter {
  // Writer живе в хендлі, а не в мапі цього модуля: хук `simetra/data/react`
  // бере той самий об'єкт через хендл, не тягнучи журнал у спільний чанк.
  return runtimeHandleOf(runtime).writer
}
