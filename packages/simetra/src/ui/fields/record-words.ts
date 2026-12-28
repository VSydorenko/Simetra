import { createElement, type ReactElement } from "react"
import type { CatalogEntry, CatalogEntryAttribute } from "simetra/model"
import { useCatalogIndex } from "../catalog"
import { useTexts } from "../messages"
import { Skeleton } from "../primitives/skeleton"
import { READS, titleOf, useRecordTitle } from "../record-title"
import { useSingularTitles } from "../card/record-heading"
import { FieldView, RefView } from "./field"
import { useRefLabel } from "./ref-field"
import type { RowScope } from "./ref-search"

export interface RecordWordsProps {
  attribute: CatalogEntryAttribute
  value: unknown
  rowScope: RowScope | null
  /** The field takes several kinds: the words start with the kind of the record. */
  ofPair?: boolean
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
  const recordTitle = useRecordTitle()
  const singular = useSingularTitles()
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
        : titleOf({ row, read: READS[status], isStale }, entry, recordTitle)
  if (title.state === "reading") return createElement(Skeleton, { lines: 1 })
  return createElement(FieldView, {
    attribute,
    value:
      title.state === "named"
        ? props.ofPair === true
          ? `${singular(entry)} ${title.text}`
          : title.text
        : message(
            title.state === "unreadable"
              ? "record.unreadable"
              : "value.missing.unavailable"
          ),
  })
}
