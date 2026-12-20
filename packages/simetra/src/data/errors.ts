/**
 * Codes of a developer error in T4 (P4-B spec §6, §7): a misuse of the data
 * runtime, not a refusal of the server — those come as `CommandFailure`.
 */
export type DataErrorCode =
  | "data.unsupported-predicate"
  | "data.version-required"
  | "data.tabular-incomplete"
  | "data.full-too-large"
  | "data.views-limit"
  | "data.journal-full"
  | "data.mutation-erased"
  | "data.not-a-mutation"

/**
 * The rule a code enforces and the exact fix, one line each. The single
 * source of the message text: the compiler keeps the table complete.
 */
export const DATA_ERROR_TEXT: Readonly<
  Record<DataErrorCode, { readonly rule: string; readonly fix: string }>
> = {
  "data.unsupported-predicate": {
    rule: "A filter, order or selection holds only the nodes, operators and attributes the data runtime evaluates.",
    fix: "Build it from the Filter type of simetra/model: and, or, not, or { attribute, op } with a declared attribute and a listed operator.",
  },
  "data.version-required": {
    rule: "A write to an existing row names the version of the row it is based on.",
    fix: "Pass expectedVersion with the version of the row (a positive integer): in the options of update and markDeletion, and in the perform target ({ key, expectedVersion }, or in each element of a selection).",
  },
  "data.tabular-incomplete": {
    rule: "A line delta needs the full set of lines of its section, or it would delete the lines that are not loaded.",
    fix: "Hold a view of the section (useRow with the section, or a section view) until it is complete, then write the delta.",
  },
  "data.full-too-large": {
    rule: "A strict full form holds at most the full limit of rows.",
    fix: "Narrow the form with a filter, or read it as a window (drop strict).",
  },
  "data.views-limit": {
    rule: "The runtime holds a bounded number of forms at once.",
    fix: "Unsubscribe from the views that are no longer shown before you open a new one.",
  },
  "data.journal-full": {
    rule: "The journal of unsettled mutations is bounded.",
    fix: "Free it before you write more: await the settled result of the pending mutations, and resolve the refused ones the user holds (cancel, dismiss, or retry until it settles).",
  },
  "data.mutation-erased": {
    rule: "A mutation erased before it started keeps no values to send, so it is neither retried nor overwritten.",
    fix: "Write the values again with a new update, create or perform.",
  },
  "data.not-a-mutation": {
    rule: "mutationStatus and onMutationStatus take a mutation that the data writer returned.",
    fix: "Pass the value returned by update, create, markDeletion or perform.",
  },
}

/**
 * A developer error of the data runtime. `what` states what is wrong at the
 * call site and carries identifiers only (object, field, section, action
 * names, limits) — never values, keys or filter operands: the error settles
 * into `MutationResult` and the host shows and journals it. `message` is
 * `what`, the rule, the fix and `(code)`.
 */
export class DataError<C extends DataErrorCode = DataErrorCode> extends Error {
  readonly code: C

  constructor(code: C, what: string) {
    const { rule, fix } = DATA_ERROR_TEXT[code]
    super(`${what}. ${rule} ${fix} (${code})`)
    this.name = "DataError"
    this.code = code
  }
}
