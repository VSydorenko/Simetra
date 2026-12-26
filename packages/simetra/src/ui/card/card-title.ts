import { useRow } from "simetra/data/react"
import { useCatalogIndex } from "../catalog"
import { useTexts } from "../messages"
import { recordTitle } from "../record-title"
import { cardQuery } from "./card-host"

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
  // `include` картки: інший дав би другий вигляд. Рядків ТЧ назва не потребує.
  const include = entry && cardQuery(entry, catalog).include
  const { row } = useRow({
    object: object ?? "",
    id: entry === undefined || key === undefined ? null : key,
    ...(include === undefined ? {} : { include }),
  })
  return entry && recordTitle(row, entry, message("card.unnamed"))
}
