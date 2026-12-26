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
  /** A value the client catalog does not know (`isUnknownValue`). */
  | { readonly type: "unknown" }
  | { readonly type: "missing"; readonly reason: MissingReason }

export interface ResultColumn {
  /** Stays with the column; not an attribute. */
  readonly id: string
  readonly title: string
  /** `end` is for numbers. */
  readonly align: "start" | "end"
}

export interface ResultTableRow {
  /**
   * Its own for every row of a result, and the same for the same row of the next
   * one: collapsing is remembered by it. A repeated key throws.
   */
  readonly key: string
  /**
   * The chain of groups from the root: `groups[i]` stands in `groupColumns[i]`,
   * and its length is the level of the row. Empty while there are group
   * columns — the grand total.
   */
  readonly groups: readonly ResultCell[]
  /** `cells[i]` belongs to `columns[i]`. */
  readonly cells: readonly ResultCell[]
}

/** Rows that came with the state stay on the screen in each of them. */
export type ResultTableState =
  /** The rows are valid. Only here no rows mean «nothing found». */
  | { readonly type: "ready" }
  | { readonly type: "reading" }
  /** The rows are old, and nobody reads new ones. */
  | { readonly type: "previous" }
  | {
      readonly type: "failed"
      readonly message: string
      /** Without it there is no button. */
      readonly retry?: () => void
    }

/** Only a source with pages has it. */
export interface ResultPaging {
  readonly hasPrevious: boolean
  readonly hasNext: boolean
  /** There are more rows, but no page to show them: the table says so. */
  readonly atLimit: boolean
  onPrevious(): void
  onNext(): void
}

export interface ResultTableProps {
  /** The accessible name of the table. */
  readonly label: string
  /** Group columns, pinned at the start; `[]` — flat rows without levels. */
  readonly groupColumns: readonly ResultColumn[]
  readonly columns: readonly ResultColumn[]
  /**
   * In a narrow container a flat row has two lines instead of scrolling: the
   * columns `lead` and `value` by their ids, the rest under them without titles.
   */
  readonly narrow?:
    { readonly lead: string; readonly value: string } | undefined
  /** A tree laid flat: a parent before its children, the grand total first. */
  readonly rows: readonly ResultTableRow[]
  readonly state: ResultTableState
  /** Said when the rows are valid and there are none; «Nothing found» without it. */
  readonly emptyText?: string
  /**
   * How many levels of groups show at first; all without it. The grand total
   * does not count: 1 shows the groups of the first level.
   */
  readonly openLevels?: number
  readonly paging?: ResultPaging
  /** The most visible height of the rows with the header, px; few rows take less. */
  readonly height: number
}
