import { createElement, type ReactElement } from "react"
import type { CatalogEntry, CatalogEntryAttribute } from "simetra/model"
import { useCatalogIndex } from "../catalog"
import { useTexts } from "../messages"
import { Skeleton } from "../primitives/skeleton"
import { READS, titleOf } from "../record-title"
import { FieldView, RefView } from "./field"
import { useRefLabel } from "./ref-field"
import { refPresentation } from "./ref-presentation"
import type { RowScope } from "./ref-search"

export interface RecordWordsProps {
  attribute: CatalogEntryAttribute
  value: unknown
  rowScope: RowScope | null
}

/**
 * A value of a filter in words. Unlike `RefView`, a record without a name to show
 * is never its key: the words say whether it is closed, unread or unnamed.
 */
export function RecordWords(props: RecordWordsProps): ReactElement {
  const { attribute, value } = props
  const catalog = useCatalogIndex()
  const entry = catalog.byId.get(attribute.ref?.object ?? "")
  return entry?.presentation === undefined ||
    typeof value !== "string" ||
    value === ""
    ? createElement(RefView, props)
    : createElement(RecordName, { ...props, entry })
}

function RecordName(
  props: RecordWordsProps & { entry: CatalogEntry }
): ReactElement {
  const { attribute, value, rowScope, entry } = props
  const { message } = useTexts()
  const { right, card } = useRefLabel(
    ...([entry, attribute, value, rowScope, undefined] as const)
  )
  const { row, status, isStale } = card
  // Без права картки не читають, тож і стану читання немає.
  const title =
    right === "denied"
      ? ({ state: "denied" } as const)
      : right === "awaiting-snapshot"
        ? ({ state: "reading" } as const)
        : titleOf({ row, read: READS[status], isStale }, entry, (of) => {
            if (of === undefined || of.state === "hidden") return undefined
            if (of.state === "removed") return undefined
            const text = refPresentation(of, entry)
            return text === of.key ? message("card.unnamed") : text
          })
  if (title.state === "reading") return createElement(Skeleton, { lines: 1 })
  return createElement(FieldView, {
    attribute,
    value:
      title.state === "named"
        ? title.text
        : message(
            title.state === "unreadable"
              ? "record.unreadable"
              : "value.missing.unavailable"
          ),
  })
}
