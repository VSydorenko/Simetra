import {
  encodeItemValue,
  type CatalogEntryAttribute,
  type CatalogIndex,
} from "simetra/model"
import { DataError, ident, knownField, what } from "./errors"
import { runtimeHandleOf } from "./runtime/handle"
import type { DataRuntime } from "./runtime/runtime"
import type { CoreSession } from "./store/core"
import type {
  CreateOptions,
  MarkDeletionOptions,
  UpdateLineOptions,
  UpdateOptions,
} from "./store/overlay"
import type {
  Key,
  Mutation,
  ObjectName,
  PerformPayload,
  PerformTarget,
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
   * that has no full copy: a field is a primitive (`bigint` too), an array of
   * primitives, or plain JSON; a `Date`, a class instance, a function, a
   * symbol, a cycle, a hole or a getter that throws has none. A value that
   * is copied but does not fit the type of the attribute settles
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
   * (`RowView.fields`). The bases are checked before the attempt against
   * the confirmed row; when the stored row is not confirmed — missing,
   * removed, hidden, marked stale by a version epoch switch or a newer known
   * version, of another epoch, or no current epoch is known yet (after
   * hydration) — or a lazy field is not loaded, the key is first re-read by
   * key and the bases are checked against that answer. A base that does not
   * match settles `conflict` without the transport; a re-read that gives no
   * row settles `failed` (`command.unavailable`) without the transport,
   * with `retry` unless the row is hidden or removed. A version refusal gets one retry over a re-read row whose
   * bases still match. Without `baseValues` every given field is sent,
   * with `expectedVersion`; an own write of the key that settles `ok` over
   * this very version while the update waits moves it to the version it left,
   * when the epoch of the update is the epoch of that answer.
   *
   * The confirmed row of the own write (its `run` answer or the
   * confirmation re-read) is judged by the filter of every live `full` and
   * `window` view of the object that holds the key, once the key queue
   * empties with no refusal left unresolved (while a successor waits or a
   * refusal awaits `cancel`, `dismiss` or `retry`, the row stays): a view whose filter
   * refuses it drops the row without a re-read, one that still accepts it
   * but whose sort field changed keeps it in place and gets `needsRefresh`;
   * a refusal alone changes no composition.
   */
  update(
    object: ObjectName,
    id: Key,
    values: Values,
    options: UpdateOptions
  ): Mutation
  /**
   * Creates one row. The writer generates its id (`crypto.randomUUID`);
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
   * `update` and `markDeletion` take a row `{ key, expectedVersion,
   * versionEpoch? }` (the pair, as in the options of the method) or an array of rows, `create` takes `{ new: true, creatorMember? }`. The action
   * goes to the method of the same name with the target and the payload
   * (`values` for `update` and `create`, `mark` for `markDeletion`); a payload
   * field the action does not take is ignored. A row target gives one
   * {@link Mutation}, an array gives `readonly Mutation[]` in the order of the
   * targets, each an independent mutation of its own key; an empty array gives
   * `[]`. Every target of a selection is validated before the first mutation
   * starts, so a synchronous error never leaves half of a selection running.
   * `markDeletion` settles `{ ok: true, key, rows: [undefined] }` (`key` of
   * the target) locally, without the transport, only when the row is
   * confirmed, already has the requested mark and the key has no own
   * mutation; otherwise it sends a `run` as the method does. Throws synchronously, before the transport, only for a
   * caller error, as a `DataError` with a stable code: an object
   * outside the catalog (`data.unknown-object`), a name that is not a
   * standard action (`data.perform-unknown-action`; custom actions arrive
   * with #816), a standard action the writer does not perform
   * (`data.perform-not-performable`), `delete` until #208
   * (`data.perform-delete-pending`), an action given a target of the wrong
   * form (`data.perform-target-mismatch`), `markDeletion` without a boolean
   * `mark` (`data.perform-mark-required`), a payload that is neither an
   * object nor `undefined` (`data.perform-payload-invalid`), and `tabularSections` in
   * `update` or `create` until #806 (`data.perform-tabular-sections-pending`).
   * A field of `values` or `creatorMember` that has no full copy is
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
   * Adds one line to a tabular section of the owner row: `line` is the new
   * line's id (the client gives it, `crypto.randomUUID`), `values` its
   * attributes. A line delta is a mutation of the owner key: it waits in the
   * owner's key queue like `update`, with the same write admission, states
   * and actions. At its start the core reads the section and applies the
   * delta to the full set of its lines whose version equals the confirmed
   * version of the owner; the whole array goes with that version, so a
   * concurrent change of other lines or fields is kept. `settled` resolves
   * `{ ok: true }` (with the owner row) only from the server's answer to its
   * own `run`, after the section is re-read. It settles `conflict` without
   * the transport when the section is not confirmed in time (reason
   * `section-unconfirmed`), the owner is removed or purged
   * (`owner-removed`), or the line already exists (`line-present`); a
   * version refusal is a `conflict` without a retry. Throws synchronously,
   * before the transport, only for a caller error, as a `DataError`:
   * `data.unknown-object` for a name outside the catalog,
   * `data.unknown-section` for a section the object does not declare,
   * `data.field-not-writable` for `values` that name the line id, owner or
   * number, or for a field the line does not take (an attribute without
   * `insert`: on the wire a line is its key and its insert attributes),
   * `data.unknown-attribute` for a field the section does not declare,
   * `data.value-not-copyable` for a field that has no full copy, as in
   * {@link update};
   * `data.tabular-incomplete` for an owner with neither the full
   * lines of the section in the store nor a held `section` view. An owner
   * that is `removed` settles `conflict` (`owner-removed`) instead.
   */
  addLine(
    object: ObjectName,
    owner: Key,
    section: string,
    line: Key,
    values: Values
  ): Mutation
  /**
   * Changes the given fields of one line, as {@link addLine}. `baseValues`
   * gives the value of each field of `values` when the edit began. The core
   * does not replace it with the value of an earlier delta: behind an own
   * delta of the same field that has not settled, the caller passes the value
   * of that delta, not the confirmed one. So of two quick edits sent with the
   * same base the second settles `conflict` (reason `fields`) once the first
   * is written. The bases are checked, after the earlier mutations of the
   * owner have settled, against the line in the confirmed section: a
   * difference settles `conflict` (reason `fields`), a line that
   * is gone `conflict` (`line-missing`), both without the transport. A base
   * of `undefined` counts as `null`; a base that has no full copy is
   * `data.value-not-copyable`, as in `values`.
   * `data.base-values-incomplete` also for `baseValues` that do not cover
   * every field, and `data.field-not-writable` for a field without `update`: stricter than the server on purpose, which
   * checks a line against the insert attributes only.
   */
  updateLine(
    object: ObjectName,
    owner: Key,
    section: string,
    line: Key,
    values: Values,
    options: UpdateLineOptions
  ): Mutation
  /**
   * Removes one line, as {@link addLine}; a line that is already gone
   * settles `conflict` (`line-missing`) without the transport.
   */
  removeLine(
    object: ObjectName,
    owner: Key,
    section: string,
    line: Key
  ): Mutation
  /**
   * The initial values of a new row of the object: the literals and `empty`
   * of its attributes' `defaultValue`, and the attributes that carry the
   * owning user, filled with the current user's id (none before the rights
   * snapshot arrives). Values the database computes (`now`, `today`,
   * `newUuid`) stay out. A fresh object every call; `data.unknown-object` for a
   * name outside the catalog.
   */
  defaults(object: ObjectName): Values
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const JSON_FIELD = { type: "Json" } as CatalogEntryAttribute

/** Поле чи елемент масиву, що є примітивом: його судить тип реквізиту. */
function primitiveCopy(value: unknown): unknown {
  if (typeof value === "symbol") throw new Error("no copy")
  return value
}

/** Копія чистого `Json` тим самим кодуванням, яке судить його на дроті. */
function jsonCopy(value: unknown): unknown {
  const encoded = encodeItemValue(JSON_FIELD, value, "", "attribute")
  if ("error" in encoded) throw new Error("no copy")
  return encoded.value
}

const plainCopy = (value: unknown): unknown =>
  Object(value) === value ? jsonCopy(value) : primitiveCopy(value)

/**
 * Повна копія значення поля; часткової немає — кидає. Масив іде за індексами:
 * його елементи-примітиви (`bigint`, `NaN`, `undefined`) судить тип реквізиту,
 * тож людина бачить відмову в полі, а не виняток на виклику.
 */
function fieldCopy(field: unknown): unknown {
  if (!Array.isArray(field)) return plainCopy(field)
  const out: unknown[] = []
  for (let i = 0; i < field.length; i++) {
    if (!(i in field)) throw new Error("no copy")
    out.push(plainCopy(field[i]))
  }
  return out
}

type ValueInput = "values" | "baseValues" | "creatorMember"
type Refuse = (input: ValueInput, field?: string) => DataError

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
      try {
        return [name, fieldCopy(values[name])]
      } catch {
        throw refuse(input, name)
      }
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

/** Знімок цілі чи `payload` дії `perform`: хибний вид лишається, його відхиляє ядро. */
const inputOf = <T>(input: T, name?: ValueInput, refuse?: Refuse): T =>
  isRecord(input) ? fieldsOf(input, name, refuse) : input

/**
 * Builds the writer of a core; `createDataRuntime` calls it once and keeps
 * the writer in the runtime handle. The input of the caller (`values`,
 * `baseValues`, `creatorMember`, `payload`, the targets of `perform`) is
 * copied once here, on the public boundary, each field in full: neither a getter
 * nor a later change by the caller, also inside a `Json` value, changes a
 * queued edit or its base. A field that has no full copy is
 * `data.value-not-copyable`, thrown before the core sees the call. `index` is
 * the client catalog: the error names only what it declares.
 */
export function createWriter(
  core: CoreSession,
  index: Pick<CatalogIndex, "byRef" | "byId">
): DataWriter {
  const perform = core.perform as (
    object: ObjectName,
    action: string,
    target: PerformTarget,
    payload?: PerformPayload
  ) => Mutation | readonly Mutation[]

  const refusing =
    (
      action: "update" | "create" | "perform" | "addLine" | "updateLine",
      object: ObjectName,
      section?: string
    ): Refuse =>
    (input, field) => {
      const entry = index.byRef.get(object)
      const lines = entry?.tabularSections.find((s) => s.name === section)
      const membership = entry?.creatorMembership
      const owner =
        input === "creatorMember"
          ? membership === undefined
            ? undefined
            : index.byId.get(membership)
          : section === undefined
            ? entry
            : lines
      const on =
        entry === undefined
          ? what`an object outside the catalog`
          : what`${ident(`${entry.kind}.${entry.name}`)}`
      const at = lines === undefined ? on : what`${on}.${ident(lines.name)}`
      return new DataError(
        "data.value-not-copyable",
        field === undefined
          ? what`${ident(action)} on ${at}: ${ident(input)} is not a plain object of fields`
          : what`${ident(action)} on ${at}: ${ident(input)} has no full copy of ${knownField(owner?.attributes ?? [], field)}`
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
      const targetOf = <T>(one: T) => inputOf(one, "creatorMember", refuse)
      return perform(
        object,
        action,
        Array.isArray(target)
          ? (target.map((one) => targetOf(one)) as PerformTarget)
          : targetOf(target),
        // Позначка полів не бере: зайве поле `payload` ігнорується, не судиться.
        action === "markDeletion"
          ? inputOf(payload)
          : inputOf(payload, "values", refuse)
      )
    }) as DataWriter["perform"],
    addLine: (object, owner, section, line, values) =>
      core.addLine(
        object,
        owner,
        section,
        line,
        valuesOf(values, "values", refusing("addLine", object, section))
      ),
    updateLine: (object, owner, section, line, values, options) => {
      const refuse = refusing("updateLine", object, section)
      return core.updateLine(
        object,
        owner,
        section,
        line,
        valuesOf(values, "values", refuse),
        fieldsOf(options, "baseValues", refuse)
      )
    },
    removeLine: (object, owner, section, line) =>
      core.removeLine(object, owner, section, line),
    defaults: (object) => core.defaults(object),
  } satisfies DataWriter)
}

/** The writer of a runtime made by `createDataRuntime`. */
export function writerOf(runtime: DataRuntime): DataWriter {
  // Writer живе в хендлі, а не в мапі цього модуля: хук `simetra/data/react`
  // бере той самий об'єкт через хендл, не тягнучи журнал у спільний чанк.
  return runtimeHandleOf(runtime).writer
}
