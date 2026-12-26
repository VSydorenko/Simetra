/**
 * Where the row of a document keeps the state of its posting: the names of the
 * attributes in this project, whose naming style changes them.
 */
export interface PostingColumns {
  /** The flag «posted». */
  readonly posted: string
}

/** Where the row of an object keeps its deletion mark, by the same rule. */
export interface MarkingColumns {
  readonly marked: string
}

/**
 * What the actions of a record change. `undefined` — not known: the object has
 * no such action, no row is shown, or the row has no such value.
 */
export interface RecordFacts {
  readonly posted: boolean | undefined
  readonly marked: boolean | undefined
}

export function recordFacts(
  values: Readonly<Record<string, unknown>> | undefined,
  columns: {
    readonly posting?: PostingColumns | undefined
    readonly marking?: MarkingColumns | undefined
  }
): RecordFacts {
  const at = (name: string | undefined) => {
    const value = name === undefined ? undefined : values?.[name]
    return typeof value === "boolean" ? value : undefined
  }
  return {
    posted: at(columns.posting?.posted),
    marked: at(columns.marking?.marked),
  }
}
