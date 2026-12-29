import { createElement, type ReactElement } from "react"
import type { CatalogEntry, CatalogEntryAttribute } from "simetra/model"
import { useCatalogIndex } from "../catalog"
import { useRecordTitle } from "../record-title"
import { useSingularTitles } from "../card/record-heading"
import { RefView, TargetView } from "./field"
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
 * A value of a filter in words. Unlike `RefView`, a record is called by its title,
 * as in its card, and one of several kinds starts with its kind.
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
  const singular = useSingularTitles()
  const { title } = useRefLabel(
    ...([entry, attribute, value, rowScope, undefined] as const),
    useRecordTitle()
  )
  return createElement(TargetView, {
    ...{ attribute, value, entry },
    row:
      title?.state === "named" && props.ofPair === true
        ? { ...title, text: `${singular(entry)} ${title.text}` }
        : (title ?? null),
  })
}
