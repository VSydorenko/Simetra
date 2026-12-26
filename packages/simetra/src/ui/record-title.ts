import { useMemo } from "react"
import {
  useCanEach,
  useTargetStates,
  type CanAnswer,
  type RowView,
  type TargetState,
  type UseTargetsInput,
} from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import { useCatalogIndex } from "./catalog"
import { refPresentation } from "./fields"
import { useTexts } from "./messages"

/**
 * The title of a record, one rule for the heading of its card, the bar and the
 * lists of records: its main presentation, or `unnamed` when it has none — a key
 * tells a person nothing. `undefined` — the row shows no values.
 */
export function recordTitle(
  row: RowView | undefined,
  entry: CatalogEntry,
  unnamed: string
): string | undefined {
  if (row === undefined || row.state === "hidden" || row.state === "removed")
    return undefined
  const text = refPresentation(row, entry)
  return text === row.key ? unnamed : text
}

/**
 * The title of a record out of its card: `named` with the text; `reading`;
 * `denied` — the user may not read the object; `unavailable` — the record is
 * deleted or no longer readable, which the server does not tell apart;
 * `unreadable` — the read failed, or this build is out of date.
 */
export type RecordTitle =
  | { readonly state: "named"; readonly text: string }
  | { readonly state: "reading" | "denied" | "unavailable" | "unreadable" }

/** Стан назви за рядком і читанням; право вже спитано. */
function titleOf(
  { row, read, isStale }: TargetState,
  entry: CatalogEntry,
  unnamed: string
): RecordTitle {
  const text = recordTitle(row, entry, unnamed)
  if (text !== undefined) return { state: "named", text }
  if (read === "failed" || isStale) return { state: "unreadable" }
  if (row?.state === "removed" || read === "closed")
    return { state: "unavailable" }
  // `hidden` — ядро ще перечитує рядок після зміни прав, а не «доступ забрано».
  if (row !== undefined || read === "reading") return { state: "reading" }
  return { state: "unavailable" }
}

/**
 * The titles of many records by their keys, for a list of open or recent
 * records: one view per object, however many keys there are, kept fresh by the
 * signals. An object the user may not read is not read. Name every record of the
 * screen in one call.
 */
export function useRecordTitles(
  input: readonly UseTargetsInput[]
): (object: string, key: string) => RecordTitle {
  const { byRef } = useCatalogIndex()
  const { message } = useTexts()
  const unnamed = message("card.unnamed")
  // Перелік міг пережити об'єкт, а ядро на невідоме ім'я кидає виняток.
  const known = input.filter(({ object }) => byRef.has(object))
  // Без скоупу: запис може бути з іншого, ніж вибраний, а рядок судить сервер.
  const rights = useCanEach("read", known)
  const stateOf = useTargetStates(
    known.filter((_, i) => rights[i] !== "denied" && !waits(rights[i]))
  )
  const objects = known.map(({ object }) => object).join(",")
  return useMemo(() => {
    const rightOf = new Map(
      objects.split(",").map((object, i) => [object, rights[i]])
    )
    return (object, key) => {
      const right = rightOf.get(object)
      if (right === "denied") return { state: "denied" }
      if (waits(right)) return { state: "reading" }
      const entry = byRef.get(object)
      const state = stateOf(object, key)
      return entry === undefined || state === undefined
        ? { state: "unavailable" }
        : titleOf(state, entry, unnamed)
    }
  }, [objects, rights, stateOf, byRef, unnamed])
}

const waits = (right: CanAnswer | undefined) => right === "awaiting-snapshot"
