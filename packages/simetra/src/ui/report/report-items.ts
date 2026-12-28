import type { FilterOperator, PeriodSelection } from "simetra/model"

/** A group of a pressed cell, as the application reads it. */
export type ReportCellKey =
  | { readonly type: "value"; readonly value: string | boolean }
  | {
      /** `hiddenRef` — the person may not read the record: it has no card. */
      readonly type: "ref" | "hiddenRef"
      /** `"<Kind>.<Name>"`; none — an object out of the metadata. */
      readonly object: string | undefined
      readonly key: string
    }
  | { readonly type: "empty" }
  /** The value lies in a row the person may not read: no key and no card. */
  | { readonly type: "noAccess" }

/** The pressed cell of a report. */
export interface ReportCellInfo {
  /** The logical name of the report, `"Report.<name>"`. */
  readonly report: string
  /** The name of the measure; none — the name of a group was pressed. */
  readonly measure: string | undefined
  /** The number as the server gave it; none — the cell has no value. */
  readonly value: string | undefined
  /**
   * The groups of the cell by the name of their field; the document is
   * `recorder`. A group by a period stands in `period` instead.
   */
  readonly keys: Readonly<Partial<Record<string, ReportCellKey>>>
  /** The days the number covers; `null` — an open end. */
  readonly period: { readonly from: string | null; readonly to: string | null }
  /** The interface language, for the texts of the items. */
  readonly locale: string
}

/** An item the application adds to the menu of a cell. */
export interface ReportItem {
  readonly id: string
  readonly label: string
  /** Runs when the menu is closed. */
  readonly onSelect: (this: void) => void
}

/** The value of a filter: one, several of them, or `null` for an empty field. */
export type ReportFilterValue =
  | string
  | number
  | boolean
  | null
  | { readonly type: string; readonly id: string }
  | readonly (
      string | number | { readonly type: string; readonly id: string }
    )[]

/** What a report is opened with, by the names of the metadata. */
export interface OpenReportOptions {
  /** The name of the variant; the first one without it. */
  readonly variant?: string | undefined
  /** Instead of the period of the variant. */
  readonly period?: PeriodSelection | undefined
  /**
   * The values by the name of the field, each instead of the conditions the
   * variant has by it; those under an "or" or a "not" with other fields stay. A
   * document is `{ type: "Document.<Name>", id }`.
   */
  readonly filters?:
    Readonly<Partial<Record<string, ReportFilterValue>>> | undefined
  /** Forms the report at once. */
  readonly form?: boolean | undefined
}

export type OpenReport = (report: string, options?: OpenReportOptions) => void

/**
 * The items of one report: called when the menu of a cell opens, at once and
 * without waiting for anything; on a page without a clipboard, such as one
 * outside HTTPS, also when the pointer comes to a cell. An item that has no sense for the cell is not
 * returned. They stand first, so a double press on a number runs the first one.
 */
export type ReportItemsOf = (
  cell: ReportCellInfo,
  tools: { readonly openReport: OpenReport }
) => readonly ReportItem[]

/** The items by the name of the report, without `Report.`. */
export type ReportItems = Readonly<Partial<Record<string, ReportItemsOf>>>

/** Умова відбору за значенням, як його пише застосунок. */
export function conditionBy(value: ReportFilterValue): {
  op: FilterOperator
  value?: unknown
} {
  if (value === null) return { op: "isNull" }
  return Array.isArray(value) ? { op: "in", value } : { op: "eq", value }
}
