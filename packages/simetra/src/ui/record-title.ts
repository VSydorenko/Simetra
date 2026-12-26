import { useRow, type RowView } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import { useCatalogIndex } from "./catalog"
import { cardFields, refInclude, refPresentation } from "./fields"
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
 * The title of the record whose card page is on the screen; `undefined` while it
 * is not read or may not be shown, and without a `key`. It reads the view of the
 * card page itself, so beside that page it sends no request.
 */
export function useCardTitle(
  object: string | undefined,
  key: string | undefined
): string | undefined {
  const catalog = useCatalogIndex()
  const { message } = useTexts()
  const entry = object === undefined ? undefined : catalog.byRef.get(object)
  // Той самий `include`, що в `cardQuery`: інший дав би другий вигляд картки.
  const include = entry && refInclude(cardFields(entry), catalog)
  const { row } = useRow({
    object: object ?? "",
    id: entry === undefined || key === undefined ? null : key,
    ...(include?.length ? { include } : {}),
  })
  return entry && recordTitle(row, entry, message("card.unnamed"))
}
