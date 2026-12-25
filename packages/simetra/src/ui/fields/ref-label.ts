import { useState } from "react"
import type { RowView, UseRowResult, UseRowsResult } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import { refPresentation } from "./ref-presentation"

/**
 * The target of a reference as its host knows it: its row, `null` — the
 * read of the host brought none, `"reading"` — the host's own read of it is
 * still on the way, or `"absent"` — the host reads all its targets and has no
 * such row. Under `null` the field reads the target itself, under the last two
 * it never does.
 */
export type HostTarget = RowView | null | "reading" | "absent"

/**
 * The text of a filled reference, one rule for the field, the read-only view
 * and the list: the presentation of the target row, the key when the row is
 * missing, hidden or removed, and nothing while the target is being read.
 */
export function refLabel(
  key: string,
  target: HostTarget,
  entry: CatalogEntry
): string {
  if (target === "reading") return ""
  if (target === "absent") return key
  // Відсутній і видалений рядок представлення не мають; схований дає ключ сам.
  return refPresentation(target, entry) || key
}

/**
 * Whether a `null` in the `refs` of the view still means "not read yet". The
 * first read carries rows ahead of their targets; later re-reads do not count,
 * or the key of a missing target would blink on each of them. `read` names what
 * is read: a host that stays mounted passes another one for another read.
 */
export function useRefsReading(
  status: (UseRowResult | UseRowsResult)["status"],
  read = ""
): boolean {
  const [done, setDone] = useState<string>()
  if (status === "ready" && done !== read) setDone(read)
  return done !== read && (status === "loading" || status === "refreshing")
}

/** The target of `FieldView` and of the field from an entry of `refs`. */
export function includedTarget(
  known: RowView | null | undefined,
  reading: boolean
): HostTarget | undefined {
  return known === null && reading ? "reading" : known
}
