import type { LucideIcon } from "lucide-react"
import type { ReportKeyPart, ReportSettings } from "simetra/model"
import type { ResultCell } from "../result/types"

/** How a rule of the format shows a cell. */
export type SheetStyle = "red" | "green" | "highlight"

/** A ready cell with the style of the last rule it meets. */
export type SheetCell = ResultCell & { readonly style?: SheetStyle }

/** Where the person left the sheet; the keys of the groups are keys of records. */
export interface SheetPlace {
  readonly closed: ReadonlySet<string>
  readonly top: number
  readonly left: number
}

/** How a sheet looks; not a part of what the report counts. */
export interface SheetView {
  readonly palette: "mixed" | "blue" | "green" | "warm" | "none"
  /** Groups as steps of one column, or each in a column of its own. */
  readonly layout: "steps" | "columns"
  readonly total: "bottom" | "top"
  /** `false` — no stripes; only a sheet without colour and groups has them. */
  readonly stripes?: boolean | undefined
}

/** A cell of the header over the measures. */
export interface SheetHead {
  readonly key: string
  readonly text: string
  readonly colSpan: number
  readonly rowSpan: number
  /** Stands right over one column of numbers. */
  readonly isLeaf: boolean
}

export interface SheetRow {
  /** Its own in the part, and the same for the same row of the next result. */
  readonly key: string
  /** The place of its field in the tree of rows; empty — the total of the part. */
  readonly node: readonly number[]
  /** How many fields stand one in another, its own the last; `0` — the total of the part. */
  readonly level: number
  /** No field stands inside its field. */
  readonly isLeaf: boolean
  /** The first row of a field beside the first ones: a gap stands before it. */
  readonly startsBlock: boolean
  /** `groups[i]` shows `path[i]`; a row of several fields has as many of them. */
  readonly groups: readonly SheetCell[]
  /** The places in `groups` that name the row itself, those worth showing. */
  readonly own: readonly number[]
  /**
   * What stands in each name column, by the place in `groups`; nothing — the row
   * does not reach the column, or a field beside it does not have this one.
   */
  readonly names: readonly (readonly number[])[]
  /** `cells[i]` stands under `columns[i]`. */
  readonly cells: readonly SheetCell[]
  /** The chain of groups from the outer one down, as the server gave it. */
  readonly path: readonly ReportKeyPart[]
  /** The number under `columns[i]` as the server gave it; none — no value. */
  valueAt(column: number): string | undefined
}

/** One table of the sheet: a tree laid flat, a group before its children. */
export interface SheetPart {
  /** The place of the part in the settings of the report. */
  readonly key: string
  /**
   * The name of the table for a reader, no two the same: its own title, else its
   * fields when the report has several parts. None — the name of the report.
   */
  readonly name: string | undefined
  /** The title someone gave the part: it stands over the table. */
  readonly title?: string | undefined
  /**
   * The only measure of a table with columns, whose header does not name it: it
   * stands over the table beside the title.
   */
  readonly onlyMeasure?: string | undefined
  /**
   * The filters of this part alone: its numbers differ from those of the others,
   * and only here a person sees why.
   */
  readonly filters: NonNullable<ReportSettings["filters"]>
  /**
   * The filters of its fields: each narrows the rows or the columns of its field
   * and all inside it, while the totals above keep their numbers.
   */
  readonly fields: readonly {
    readonly title: string
    readonly filters: NonNullable<ReportSettings["filters"]>
  }[]
  /**
   * The header of each name column, line by line: a line for a level when the
   * groups are steps of one column, else a column for every field of a level.
   */
  readonly corner: readonly (readonly string[])[]
  readonly head: readonly (readonly SheetHead[])[]
  readonly columns: readonly {
    readonly id: string
    /** The `id` of the measure. */
    readonly measure: string
    /** The title of the measure. */
    readonly title: string
    /**
     * The names of the header over the column, the total among them; empty in a
     * list.
     */
    readonly over: string
    /** The place of its field in the tree of columns; empty in a list and in a total. */
    readonly node: readonly number[]
    /** The chain of groups over the column; empty in a list and in a total. */
    readonly path: readonly ReportKeyPart[]
  }[]
  readonly rows: readonly SheetRow[]
  /** The numbers stand under groups of columns. */
  readonly isTable: boolean
  /** The most groups one inside another. */
  readonly depth: number
  /** The declared groups have no rows. */
  readonly isEmpty: boolean
  /** There is data, but a filter by a measure hid every row: only totals stand. */
  readonly isFiltered: boolean
}

/** The cell of a sheet the person pressed. */
export interface SheetPress {
  readonly part: SheetPart
  readonly row: SheetRow
  /** The number under `part.columns[column]`; none — the name of the group. */
  readonly column: number | undefined
  /** The groups of the row down to the pressed name, then those of the column. */
  readonly path: readonly ReportKeyPart[]
  /**
   * The places in `path` of the fields whose name is pressed: all of the row in the
   * steps of one column, one in a column of its own; none — a number or a total.
   */
  readonly fields: readonly number[]
  /** What the cell shows, the first of several names; none — the name of a total. */
  readonly cell: SheetCell | undefined
}

/** An action with a cell. */
export interface SheetAction {
  readonly id: string
  readonly label: string
  readonly icon?: LucideIcon | undefined
  /** A line stands over it: another group of actions starts. */
  readonly starts?: boolean | undefined
  /** The action cannot run; `note` under the label says why. */
  readonly disabled?: boolean
  readonly note?: string
  /** Runs when the menu is closed and the focus is back on the cell. */
  readonly onSelect: (this: void) => void
}

/** An action, or a name with actions of its own. */
export type SheetMenuItem =
  | SheetAction
  | (Omit<SheetAction, "onSelect"> & { readonly items: readonly SheetAction[] })
