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
  /** The length of the chain of groups; `0` — the total of its block. */
  readonly level: number
  /** No groups of its block are deeper. */
  readonly isLeaf: boolean
  /** The first row of a block after another one: a gap stands before it. */
  readonly startsBlock: boolean
  readonly groups: readonly SheetCell[]
  /** `cells[i]` stands under `columns[i]`. */
  readonly cells: readonly SheetCell[]
}

/** One table of the sheet: a tree laid flat, a group before its children. */
export interface SheetPart {
  readonly key: string
  /** The only measure of a table with columns: its header does not name it. */
  readonly caption: string | undefined
  /** The header of each group column, line by line. */
  readonly corner: readonly (readonly string[])[]
  readonly head: readonly (readonly SheetHead[])[]
  readonly columns: readonly { readonly id: string }[]
  readonly rows: readonly SheetRow[]
  /** The most groups of a block. */
  readonly depth: number
  /** The declared groups have no rows. */
  readonly isEmpty: boolean
}
