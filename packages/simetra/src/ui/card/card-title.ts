import { useRow, type TargetState } from "simetra/data/react"
import { useCatalogIndex } from "../catalog"
import { titleOf, useRecordTitle, type RecordTitle } from "../record-title"
import { cardQuery } from "./card-host"

/**
 * The title of the record whose card page is on the screen, or why there is none;
 * `undefined` without a `key` or with an object out of the catalog. It reads the
 * view of the card page itself, so beside that page it sends no request.
 */
export function useCardTitle(
  object: string | undefined,
  key: string | undefined
): RecordTitle | undefined {
  const catalog = useCatalogIndex()
  const title = useRecordTitle()
  const entry = object === undefined ? undefined : catalog.byRef.get(object)
  // `include` картки: інший дав би другий вигляд. Рядків ТЧ назва не потребує.
  const include = entry && cardQuery(entry, catalog).include
  const { row, status, isStale } = useRow({
    object: object ?? "",
    id: entry === undefined || key === undefined ? null : key,
    ...(include === undefined ? {} : { include }),
  })
  return entry === undefined || key === undefined
    ? undefined
    : titleOf({ row, read: READS[status], isStale }, entry, title)
}

const READS = {
  loading: "reading",
  refreshing: "reading",
  ready: "read",
  error: "failed",
  purged: "closed",
} as const satisfies Record<string, TargetState["read"]>
