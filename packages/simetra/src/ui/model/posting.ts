/**
 * Where the row of a document keeps the state of its posting: the names of the
 * attributes in this project, whose naming style changes them.
 */
export interface PostingColumns {
  /** The flag «posted». */
  readonly posted: string
  /** The deletion mark: a marked document is not posted. */
  readonly marked?: string | undefined
}

/** Where a document stands between «Post» and «Undo posting». */
export interface PostingFacts {
  /** `undefined` — not known: no row is shown, or it has no such value. */
  readonly posted: boolean | undefined
  readonly marked: boolean
}

export function postingFacts(
  values: Readonly<Record<string, unknown>> | undefined,
  columns: PostingColumns | undefined
): PostingFacts {
  const at = (name: string | undefined) =>
    name === undefined ? undefined : values?.[name]
  const posted = at(columns?.posted)
  return {
    posted: typeof posted === "boolean" ? posted : undefined,
    marked: at(columns?.marked) === true,
  }
}
