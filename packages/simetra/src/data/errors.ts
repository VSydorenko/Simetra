/*
 * Коди помилок T4 і їхній текст — одне джерело.
 * Файл без імпортів: він лежить у спільному чанку `handle`, який ділять
 * входи `simetra/data` і `simetra/data/react`.
 */

declare const identBrand: unique symbol
declare const countBrand: unique symbol
declare const whatBrand: unique symbol

/** A name of metadata (object, field, section, action, key of `values` as a field name) or a code. */
export type Ident = string & { readonly [identBrand]: true }
/** A limit, a counter or an index. */
export type Count = number & { readonly [countBrand]: true }
/** The text of `what`: the result of the {@link what} tag. */
export type What = string & { readonly [whatBrand]: true }

/**
 * Marks a name of metadata (an object, a field, a section, an action) or a
 * code as safe for {@link what}. The argument is a name taken from the
 * catalog or the call, never a value of the data.
 */
export const ident = (name: string): Ident => name as Ident

/** Marks a limit, a counter or an index as safe for {@link what}. */
export const count = (n: number): Count => n as Count

// Сирий `string` чи `number` не проходить за типом: значення даних (сума,
// ключ рядка, операнд фільтра) не повинно потрапити в `what`.
/**
 * The tag that builds the `what` of a {@link DataError}: ``what`…${ident(name)}…` ``.
 * Only {@link ident}, {@link count} and nested `what` parts are accepted.
 */
export function what(
  strings: TemplateStringsArray,
  ...parts: readonly (Ident | Count | What)[]
): What {
  let text = strings[0] ?? ""
  parts.forEach((part, i) => {
    text += `${part}${strings[i + 1] ?? ""}`
  })
  return text as What
}

/** How many names of a list {@link namesOf} shows before it cuts with "…". */
const NAMES_SHOWN = 20

/**
 * The admissible names of a catalog list (the attributes or the sections of an
 * object) for the `what` of a caller error: the unknown name of the caller is
 * never repeated, the names the catalog holds are listed instead. Cut with
 * "…" after {@link NAMES_SHOWN} names.
 */
export function namesOf(items: readonly { readonly name: string }[]): What {
  if (items.length === 0) return what`(none)`
  const shown = items
    .slice(0, NAMES_SHOWN)
    .map((item) => ident(item.name))
    .join(", ")
  return (
    items.length > NAMES_SHOWN
      ? what`${shown as What}, … (${count(items.length)} in all)`
      : shown
  ) as What
}

/**
 * The name of a field of the caller for `what`: only a name found in the
 * catalog list. A key, a version or an unknown name stays unnamed.
 */
export function knownField(
  fields: readonly { readonly name: string }[],
  name: string
): What {
  const field = fields.find((f) => f.name === name)
  return field === undefined
    ? what`a field outside the attributes`
    : what`${ident(field.name)}`
}

type Channel = "state" | "caller"

interface ErrorText {
  /** `state`: the code settles into `view.error` or `MutationStatus`; `caller`: it is thrown to the caller. */
  readonly channel: Channel
  readonly rule: string
  readonly fix: string
}

/**
 * The rule a code enforces and the exact fix, one line each, with the
 * channel of the code. The single source of the message text and of the code
 * set: `DataErrorCode` and its two subtypes derive from this table.
 */
export const DATA_ERROR_TEXT = {
  "data.version-required": {
    channel: "caller",
    rule: "A write to an existing row names the version of the row it is based on.",
    fix: "Pass expectedVersion with the version of the row (a positive integer): in the options of update and markDeletion, and in the perform target of any row action ({ key, expectedVersion }, or in each element of a selection). versionEpoch next to it is the epoch the same row (RowView, useRow) or write result (MutationResult) gave with that version, or absent.",
  },
  "data.full-too-large": {
    channel: "state",
    rule: "A strict full form holds at most the full limit of rows.",
    fix: "Narrow the form with a filter, or read it as a window (drop strict).",
  },
  "data.views-limit": {
    channel: "caller",
    rule: "The runtime holds a bounded number of forms at once.",
    fix: "Unsubscribe from the views that are no longer shown before you open a new one.",
  },
  "data.journal-full": {
    channel: "state",
    rule: "The journal of unsettled mutations is bounded.",
    fix: "Free it before you write more: await the settled result of the pending mutations, and resolve the refused ones the user holds (cancel, dismiss, or retry until it settles).",
  },
  "data.key-busy": {
    channel: "state",
    rule: "A post waits for no earlier mutation of its row: were that one refused, the row would be posted without what the user has just entered.",
    fix: "Await settled of the earlier mutation of the row, then post again with the version of its result; to save and post at once, give the values to the post itself.",
  },
  "data.mutation-erased": {
    channel: "state",
    rule: "A mutation erased before it started keeps no values to send, so it is neither retried nor overwritten.",
    fix: "Write the values again with a new update, create or perform.",
  },
  "data.not-a-mutation": {
    channel: "caller",
    rule: "mutationStatus and onMutationStatus take a mutation that the data writer returned.",
    fix: "Pass the value returned by update, create, markDeletion, perform or writeRecords.",
  },
  "data.unknown-object": {
    channel: "caller",
    rule: "An object name comes from the catalog of the runtime: the writer, a view, sources.override, residency and perform take only such a name.",
    fix: 'Pass an object name of the catalog, "<kind>.<name>" (see the catalog passed to createDataRuntime).',
  },
  "data.unknown-section": {
    channel: "caller",
    rule: "A tabular section is one of the sections of its object.",
    fix: "Pass the name of a section the object declares: in the ViewSpec of a section view, in tabularSections of useRow, or in tabularSections of the perform payload.",
  },
  "data.view-spec-invalid": {
    channel: "caller",
    rule: "A view takes a ViewSpec of one of the kinds keys, card, section, full or window.",
    fix: "Build the spec through the ViewSpec type of simetra/data, with one of those kinds.",
  },
  "data.page-size-invalid": {
    channel: "caller",
    rule: "pageSize is an integer from 1 to READ_LIMIT_MAX of simetra/model, and only a window view takes it.",
    fix: 'Give such an integer together with kind: "window" of a view spec or residency: "window" of useRows and useRowsEach, or leave pageSize out.',
  },
  "data.full-foreign-order": {
    channel: "caller",
    rule: "A list ordered by a field through references is read by pages: its rows cannot be placed by their own values, so only a window view has such an order.",
    fix: 'Open it with kind: "window"; residencyOf(object, orderBy) of the runtime, and useRows without residency, choose the kind by the order.',
  },
  "data.unknown-attribute": {
    channel: "caller",
    rule: "A field in values is an attribute the object declares; a line of tabularSections carries only its key and the attributes of its section that the write takes; filter, records and expected of writeRecords carry only the attributes of the register.",
    fix: "Name only the attributes the object declares in the values of update and create, and those of the register in writeRecords; drop every other field from a line, its number (the place in the array) and its owner included.",
  },
  "data.include-not-ref": {
    channel: "caller",
    rule: "An include names a single-target Ref to an object of the client catalog.",
    fix: "Put in include only fields whose target is in the client catalog: Ref fields with one target (ref, not allowedTypes).",
  },
  "data.field-not-writable": {
    channel: "caller",
    rule: "values names only the fields the action writes: never the key, the version or a field without a write grant.",
    fix: "Drop that field from values of update or create; read the writable fields from useRow (writable) before you build values.",
  },
  "data.base-values-incomplete": {
    channel: "caller",
    rule: "baseValues covers every field of values, and expected of writeRecords every field a record of the same key names: it is the state the user saw before the change.",
    fix: "Pass in baseValues the value of each field named in values of update, or omit baseValues; in expected of writeRecords pass the values of the shown row whole, as they were when the edit began.",
  },
  "data.value-not-copyable": {
    channel: "caller",
    rule: "The data writer keeps a full copy of values, baseValues, creatorMember, tabularSections and the filter, records and expected of writeRecords, taken at the call, so each of their fields is plain data.",
    fix: "Pass in the field primitives, arrays and plain objects of them (a Date as its ISO string); at no depth a class instance, a function, a symbol, a cycle, an array with holes or a getter that throws.",
  },
  "data.creator-member-not-taken": {
    channel: "caller",
    rule: "creatorMember is only for a root object with a creator member.",
    fix: "Drop creatorMember from the create options, or create the root object of the scope kind that takes it.",
  },
  "data.create-key-invalid": {
    channel: "caller",
    rule: "The key of a create is a lowercase UUID, and a scope kind root takes none: the server generates it.",
    fix: "Take the key once per new row from crypto.randomUUID() and pass the same one with every attempt, or drop key: for a scope kind root always, for another object the writer then generates it.",
  },
  "data.create-key-busy": {
    channel: "caller",
    rule: "One key has one create at a time: an attempt that has not settled, also a cancelled one, may still write the row.",
    fix: "Await settled of the earlier mutation of this key, then call create with the same key again.",
  },
  "data.residency-invalid": {
    channel: "caller",
    rule: 'The residency strategy of an object is "full" or "window".',
    fix: 'Pass residency { <object>: "full" } or { <object>: "window" } to createDataRuntime.',
  },
  "data.limit-invalid": {
    channel: "caller",
    rule: "A limit is a positive integer not above its maximum.",
    fix: "Pass a positive integer within the maximum in fullLimit or limits of createDataRuntime, or omit it to take the default.",
  },
  "data.limit-order": {
    channel: "caller",
    rule: "limits.resumeMinIntervalMs is not greater than limits.revalidateIntervalMs.",
    fix: "Lower limits.resumeMinIntervalMs or raise limits.revalidateIntervalMs in createDataRuntime.",
  },
  "data.snapshot-invalid": {
    channel: "caller",
    rule: "A snapshot has the form dehydrate gives: it is read back only from the output of dehydrate of the same version.",
    fix: "Pass to hydrate (or the hydrateFrom of the host) the value dehydrate returned, unchanged, from the same version of the platform.",
  },
  "data.snapshot-subject-mismatch": {
    channel: "caller",
    rule: "A snapshot is read back by the same subject (runtime) and the same user (rights snapshot) that made it.",
    fix: "Hydrate a runtime of the subject the snapshot was made for, with the rights of the same user; make a new snapshot for another subject.",
  },
  "data.hydrate-factory-invalid": {
    channel: "caller",
    rule: "The factory of hydrateFrom returns a new, open runtime of the same subject.",
    fix: "Return from the factory a runtime made by createDataRuntime for this call: not a held one, not a closed one, not one of another subject.",
  },
  "data.hydrate-not-fresh": {
    channel: "caller",
    rule: "A core is hydrated once, before it holds any view.",
    fix: "Call hydrate on a new runtime from createDataRuntime, before the first view or preload.",
  },
  "data.dehydrate-closed": {
    channel: "caller",
    rule: "dehydrate takes the snapshot of an open core only.",
    fix: "Call dehydrate before close, on the runtime that serves the request.",
  },
  "data.dehydrate-after-write": {
    channel: "caller",
    rule: "dehydrate takes a snapshot only while the journal of mutations is empty.",
    fix: "Call dehydrate on the server render, before any write; await the settled result of the pending mutations first.",
  },
  "data.provider-missing": {
    channel: "caller",
    rule: "A hook of simetra/data/react runs under DataRuntimeProvider.",
    fix: "Wrap the tree that calls the hook in <DataRuntimeProvider runtime={…}> with a runtime from createDataRuntime.",
  },
  "data.not-a-runtime": {
    channel: "caller",
    rule: "writerOf and createServerFunctionAdapter take a runtime made by createDataRuntime.",
    fix: "Pass the value returned by createDataRuntime (not a copy, not another object).",
  },
  "data.catalog-invalid": {
    channel: "caller",
    rule: "The client catalog passes clientCatalogSchema.",
    fix: "Regenerate client-catalog.json with the compiler command `simetra compile --out <dir>` and pass its content unchanged to createDataRuntime.",
  },
  "data.perform-unknown-action": {
    channel: "caller",
    rule: "perform takes an action of the standard vocabulary that the data writer performs.",
    fix: "Pass an action the writer performs: the writer performs only create, update, markDeletion, post, unpost. A custom action has no writer entry yet.",
  },
  "data.perform-delete-pending": {
    channel: "caller",
    rule: "The data writer does not perform delete yet.",
    fix: 'Mark the row for deletion with perform("markDeletion", target, { mark: true }) until the writer performs delete.',
  },
  "data.perform-not-performable": {
    channel: "caller",
    rule: "The data writer performs only the actions of its table, post and unpost only on an object that has them, and writeRecords only on a register that has the operation write.",
    fix: 'Pass an action the writer performs: the writer performs only create, update, markDeletion, post, unpost. Read rows through a view (core.view), not perform("read"); give post and unpost a document with posting, and writeRecords an independent information register (a register with a recorder is written by posting its document).',
  },
  "data.perform-target-mismatch": {
    channel: "caller",
    rule: "The target of perform fits its action: create takes { new: true }; post takes { new: true, key }, a row or a selection of rows; update, markDeletion and unpost take a row or a selection of rows.",
    fix: 'Pass { new: true } to "create", { new: true, key } with one crypto.randomUUID() per new row to "post", and { key, expectedVersion } (or an array of such rows) to "update", "markDeletion", "post" and "unpost".',
  },
  "data.perform-mark-required": {
    channel: "caller",
    rule: 'perform("markDeletion") needs the direction of the mark as a boolean.',
    fix: "Pass payload { mark: true } to mark the row or { mark: false } to unmark it.",
  },
  "data.perform-payload-invalid": {
    channel: "caller",
    rule: "The payload of perform is an object or undefined, with tabularSections, as in the content of fill, a plain object of arrays of lines; writeRecords takes a non-empty array of operations, merge and replace with expected and keepExisting without it; a record of expected has the values of filter in every attribute of filter it names.",
    fix: "Pass payload { values }, { values, tabularSections: { <section>: [{ <key>, <attribute> }] } } or { mark }, or omit it, not null, a string or an array; pass to writeRecords [{ mode, filter, records, expected }] with expected the records the user saw ([] for none): for merge those with the keys of records, for replace every one under filter; to change the key of a record, pass two operations: replace with the old key in filter, records [] and the record seen, then merge with the new key in filter, every field to keep in records and expected [].",
  },
  "data.perform-root-tabular-sections": {
    channel: "caller",
    rule: "A new scope kind root takes no lines: the server creates it from its values and creatorMember only.",
    fix: 'Drop tabularSections from the payload of this create; after it settles, pass them to perform("update") of the created row.',
  },
  "data.fill-request-invalid": {
    channel: "caller",
    rule: "A fill names one record and its working values: the target is { new: true }, with the scope key of an object that belongs to a scope, or { id }; content.values is an object of attributes.",
    fix: "Pass target { new: true, scope } for a record not saved yet, or { id } with the lowercase UUID of the row, and content { values, tabularSections? }.",
  },
  "data.line-key-invalid": {
    channel: "caller",
    rule: "Every line of tabularSections carries its key, a lowercase UUID that no other line of its section has, the same one in every attempt to save the line.",
    fix: "Take the key once per new line from crypto.randomUUID(), keep it with the line and pass it under the key name of the section.",
  },
} as const satisfies Readonly<Record<string, ErrorText>>

/** The closed set of the codes of T4: the keys of {@link DATA_ERROR_TEXT}. */
export type DataErrorCode = keyof typeof DATA_ERROR_TEXT

type CodesOf<K extends Channel> = {
  [C in DataErrorCode]: (typeof DATA_ERROR_TEXT)[C]["channel"] extends K
    ? C
    : never
}[DataErrorCode]

/**
 * A code that settles into `view.error`, `RefusedError`, `DroppedError` or
 * `MutationStatus`: a state the host shows.
 */
export type DataStateCode = CodesOf<"state">

/** A code thrown synchronously to the caller; it never settles into a state. */
export type DataCallerCode = CodesOf<"caller">

/** Tells a code of a caller error from a code of a state, by the channel of its row. */
export const isDataCallerCode = (code: DataErrorCode): code is DataCallerCode =>
  DATA_ERROR_TEXT[code].channel === "caller"

/**
 * A developer error of the data runtime. `what` states what is wrong at the
 * call site and carries identifiers only (object, field, section, action
 * names, limits) — never values, keys or filter operands: the error settles
 * into `MutationResult` and the host shows and journals it. Build it with
 * the {@link what} tag. `message` is `what`, the rule, the fix and `(code)`.
 */
export class DataError<C extends DataErrorCode = DataErrorCode> extends Error {
  readonly code: C

  constructor(code: C, what: What) {
    const { rule, fix } = DATA_ERROR_TEXT[code]
    super(`${what}. ${rule} ${fix} (${code})`)
    this.name = "DataError"
    this.code = code
  }
}
