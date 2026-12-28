import type { ReportCell } from "simetra/model"

/** The row a cell opens: `openCard(object, key)` of the navigation adapter. */
export interface ResultTarget {
  /** The logical name, `"<kind>.<name>"`. */
  readonly object: string
  readonly key: string
}

/** Why a measure has no number. */
export type MissingReason = Extract<
  ReportCell,
  { readonly missing: unknown }
>["missing"]

/**
 * A cell ready to show. The host makes the text: the table neither formats nor
 * rounds it and does not know the type of the attribute. The words for a cell
 * without a value are the table's own.
 */
export type ResultCell =
  /** A number, a date, a text. Zero is the text `"0"`. */
  | { readonly type: "text"; readonly text: string }
  /**
   * `label` — the presentation of the target, its `id` when there is none.
   * `target: null` — it does not open: no route or no such object.
   */
  | {
      readonly type: "ref"
      readonly label: string
      readonly target: ResultTarget | null
    }
  /** The reader may not see the target; `id` tells two such groups apart. */
  | { readonly type: "hiddenRef"; readonly id: string }
  /** The field is empty: a real value, another group than `hiddenRef`. */
  | { readonly type: "empty" }
  /** The value lies in a row the reader may not see: all of them are one group. */
  | { readonly type: "noAccess" }
  /** A value the client catalog does not know (`isUnknownValue`). */
  | { readonly type: "unknown" }
  | { readonly type: "missing"; readonly reason: MissingReason }
