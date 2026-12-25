import { markDeletionAction, postAction } from "simetra/model"

/**
 * Where a document stands between «Post» and «Undo posting». The columns and
 * the direction come from the actions of the kind registry.
 */
export interface PostingFacts {
  /** `undefined` — not known: no row is shown, or it has no such column. */
  readonly posted: boolean | undefined
  /** The document is marked for deletion: the server does not post it. */
  readonly marked: boolean
}

export function postingFacts(
  values: Readonly<Record<string, unknown>> | undefined
): PostingFacts {
  const posted = values?.[postAction.transition!.column]
  return {
    posted: typeof posted === "boolean" ? posted : undefined,
    marked: values?.[markDeletionAction.transition!.column] === true,
  }
}
