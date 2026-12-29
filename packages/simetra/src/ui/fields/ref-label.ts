import { useCallback, useState } from "react"
import type { RowView, UseRowResult, UseRowsResult } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import { titleOf, useRefTitle, type RecordTitle } from "../record-title"

/**
 * The target of a reference as its host knows it: its row, `null` — the read of
 * the host brought none, or the title of the target, when the host reads its
 * targets itself. Under `null` the field reads the target itself, under a title
 * it never does.
 */
export type HostTarget = RowView | null | RecordTitle

/**
 * The title of a reference by what its host knows of the target, one rule for the
 * field, the read-only view and the list. The states are those of `titleOf`, so
 * the key of the target is in none of them.
 */
export function useTargetTitle(): (
  target: HostTarget,
  entry: CatalogEntry
) => RecordTitle {
  const title = useRefTitle()
  return useCallback(
    (target, entry) =>
      target !== null && !("key" in target)
        ? target
        : titleOf(
            { row: target ?? undefined, read: "read", isStale: false },
            entry,
            title
          ),
    [title]
  )
}

/**
 * What a `null` in the `refs` of the view means: `read` — there is no such row to
 * show, `reading` — not read yet, `failed` — the first read did not succeed. The
 * first read carries rows ahead of their targets; later re-reads do not count,
 * or the words of a missing target would blink on each of them. `read` names what
 * is read: a host that stays mounted passes another one for another read.
 */
export function useRefsRead(
  status: (UseRowResult | UseRowsResult)["status"],
  read = ""
): "reading" | "read" | "failed" {
  const [done, setDone] = useState<string>()
  if (status === "ready" && done !== read) setDone(read)
  if (done === read) return "read"
  if (status === "error") return "failed"
  return status === "loading" || status === "refreshing" ? "reading" : "read"
}

/** The target of `FieldView` and of the field from an entry of `refs`. */
export function includedTarget(
  known: RowView | null | undefined,
  reading: boolean
): HostTarget | undefined {
  return known === null && reading ? { state: "reading" } : known
}

/** What the host knows of the target of `key`; a row of another key is no answer. */
export function givenTarget(
  target: HostTarget | undefined,
  key: unknown
): Exclude<HostTarget, null> | undefined {
  if (target === null || target === undefined) return undefined
  return "key" in target && target.key !== key ? undefined : target
}
