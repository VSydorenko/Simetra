import type { CommandError, FillCause, FillSource } from "simetra/model"
import type { DataError, DataStateCode } from "./errors"
import type { SectionLines, Values } from "./store/types"

/** What a fill request is about: a record not written yet, or an existing row. */
export type FillTarget =
  | {
      readonly new: true
      /** The scope of the new record; none for an object without one. */
      readonly scope?: string
    }
  | { readonly id: string }

/**
 * A request to the server for the values that depend on it: a price, the terms
 * of a contract. It writes nothing and checks no version.
 */
export interface FillRequest {
  /** The object, named as in the other calls of `DataWriter`. */
  readonly object: string
  readonly target: FillTarget
  readonly cause: FillCause
  readonly source?: FillSource
  /**
   * The working values of the form: every one a person may write and the form
   * knows, not only the edited. `null` is a cleared value. A section is its
   * whole array of lines, each with its key.
   */
  readonly content: {
    readonly values: Values
    readonly tabularSections?: SectionLines
  }
}

/** The answer to a {@link FillRequest}. */
export type FillOutcome =
  | {
      /**
       * The changes; none when the application changed nothing. An absent
       * attribute stays as it is, `null` clears it, a section is its new whole
       * array and each line has a key.
       */
      readonly status: "filled"
      readonly values?: Values
      readonly tabularSections?: SectionLines
    }
  /**
   * The rights or the state of the row or the source changed while the answer
   * travelled. The answer is dropped, so ask again; it is not «no changes».
   */
  | { readonly status: "stale" }
  | {
      readonly status: "refused"
      readonly error: CommandError | DataError<DataStateCode>
    }

export interface FillOptions {
  /** Aborted: the promise rejects with the reason of the signal. */
  readonly signal?: AbortSignal
}
