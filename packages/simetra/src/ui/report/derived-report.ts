import {
  reportName,
  reportNodes,
  type CatalogEntryReport,
  type Filter,
  type ReportSettings,
} from "simetra/model"
import { useCatalogIndex } from "../catalog"
import { useTexts } from "../messages"
import { filterAttribute } from "./record-names"
import { fieldTitle } from "./report-fields"

/** What tells one report opened from a cell from another. */
export interface DerivedReport {
  /** The titles of its groups. */
  readonly groups: string
  /** The record it is narrowed to by the last filter; its name is read elsewhere. */
  readonly record: { readonly object: string; readonly key: string } | undefined
}

/**
 * The words of a report opened from a cell of another one, for a list of open
 * pages: such reports are all of one variant and one period.
 */
export function useDerivedReport(): (
  entry: CatalogEntryReport,
  settings: ReportSettings
) => DerivedReport {
  const catalog = useCatalogIndex()
  const { title, message } = useTexts()
  return (report, { parts, filters = [] }) => {
    const words = {
      message,
      title: (one: CatalogEntryReport["fields"][number]) =>
        title(`catalog.${reportName(report)}.${one.name}`, one.title, one.name),
    }
    const recordOf = (where: Filter): DerivedReport["record"] => {
      if (!("attribute" in where) || where.op !== "eq") return undefined
      const { attribute: field, value } = where
      const attribute = filterAttribute({ report, catalog }, field)
      if (attribute?.pair !== undefined) {
        const { type, id } = value as { type: string; id: string }
        return catalog.byRef.has(type) ? { object: type, key: id } : undefined
      }
      const target = catalog.byId.get(attribute?.ref?.object ?? "")
      return target === undefined || typeof value !== "string"
        ? undefined
        : { object: `${target.kind}.${target.name}`, key: value }
    }
    return {
      groups: [
        ...new Set(
          parts
            .flatMap(({ rows }) => reportNodes(rows))
            .map(({ chain }) => fieldTitle(report, chain.at(-1)!, words))
        ),
      ].join(", "),
      record: filters
        .map(({ where }) => recordOf(where as Filter))
        .filter((one) => one !== undefined)
        .at(-1),
    }
  }
}
