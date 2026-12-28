import { useCallback, useContext } from "react"
import { useDataRuntime } from "simetra/data/react"
import {
  FILTER_IN_MAX,
  NAMED_PERIODS,
  encodeFilterValue,
  filterFields,
  periodSelectionSchema,
  reportSettingsSchema,
  reportVariantSettings,
  standardElementId,
  type CatalogEntryAttribute,
  type CatalogEntryReport,
  type Filter,
  type ReportSettings,
} from "simetra/model"
import { ReportsContext, useCatalogIndex } from "../catalog"
import { useNavigation } from "../navigation"
import { actionColumns } from "./report-fields"
import {
  conditionBy,
  type OpenReport,
  type OpenReportOptions,
} from "./report-items"

function refuse(what: string, fix: string, code: string): never {
  throw new TypeError(
    `openReport: ${what}. A report is opened by the names of its metadata, so that a wrong one never shows the whole report instead. ${fix} (${code})`
  )
}

/** Налаштування за логічними іменами; хибне ім'я кидає. */
export function settingsBy(
  entry: CatalogEntryReport,
  columns: ReadonlyMap<string, CatalogEntryAttribute>,
  { variant: name, period, filters = {} }: OpenReportOptions
): ReportSettings {
  const names = (list: readonly { name: string }[]) =>
    list.map((one) => one.name).join(", ")
  const variant =
    name === undefined
      ? entry.variants[0]!
      : (entry.variants.find((one) => one.name === name) ??
        refuse(
          `the report "${entry.name}" has no variant "${name}"`,
          `Name one of: ${names(entry.variants)}.`,
          "ui.report-variant-unknown"
        ))
  const own = reportVariantSettings(variant)
  const invalid = (what: string, fix: string): never =>
    refuse(
      `${what} of the report "${entry.name}" is not valid`,
      fix,
      "ui.report-start-invalid"
    )
  const chosen = period === undefined ? own.period : period
  if (!periodSelectionSchema.safeParse(chosen).success)
    invalid(
      "the period",
      `Pass { "from", "to" } with dates YYYY-MM-DD, null for an open bound, or { "named" } with one of ${NAMED_PERIODS.join(", ")}.`
    )
  const given = Object.entries(filters).map(([field, value]) => {
    const id =
      entry.fields.find((one) => one.name === field)?.id ??
      (field === "recorder"
        ? standardElementId(entry.id, { logicalName: field })
        : refuse(
            `the report "${entry.name}" has no field "${field}"`,
            `Name one of: ${names([...entry.fields, { name: "recorder" }])}. A period is the option "period".`,
            "ui.report-field-unknown"
          ))
    const column = columns.get(id)
    const targets = column?.pair?.targets.map(
      ({ object }) => `${object.kind}.${object.name}`
    )
    const fits = (one: unknown) =>
      one !== null &&
      one !== undefined &&
      column !== undefined &&
      !("error" in encodeFilterValue(column, one, "value", "structural")) &&
      (targets === undefined ||
        targets.includes((one as { type: string }).type))
    const list: readonly unknown[] = Array.isArray(value) ? value : [value]
    if (
      value === undefined ||
      (value !== null &&
        (list.length === 0 || list.length > FILTER_IN_MAX || !list.every(fits)))
    )
      return invalid(
        `the filter by "${field}"`,
        `Pass a value of the type of the field${targets === undefined ? "" : `, { type, id } with the type ${targets.join(" or ")}`}, a list of 1 to ${FILTER_IN_MAX} of them, or null for an empty field; leave the field out to open the report without this filter.`
      )
    return { where: { attribute: id, ...conditionBy(value) } }
  })
  const replaced = new Set(given.map(({ where }) => where.attribute))
  const kept = (own.filters ?? []).flatMap((filter) => {
    const where = without(filter.where as Filter, replaced)
    return where === undefined ? [] : [{ ...filter, where }]
  })
  const all = [...kept, ...given]
  const settings = reportSettingsSchema.safeParse({
    ...own,
    period: chosen,
    filters: all.length === 0 ? undefined : all,
  })
  return settings.success
    ? settings.data
    : invalid(
        "the set of filters",
        "Together with those of the variant they exceed the limits of a filter: pass fewer of them, or open another variant."
      )
}

/** Дерево без умов за цими полями; під «або» й «не» з іншими воно лишається. */
function without(
  node: Filter,
  fields: ReadonlySet<string>
): Filter | undefined {
  if (filterFields(node).every((field) => fields.has(field))) return undefined
  if (!("and" in node)) return node
  const and = node.and.flatMap((one) => without(one, fields) ?? [])
  return and.length === 1 ? and[0] : { and }
}

/**
 * Opens a report from any place of the application as a page of its own: with a
 * variant, a period and filters by their names, and formed at once with `form`.
 * Throws a `TypeError` for a name the report has not, for a value its field does
 * not take, and for a report without a route.
 */
export function useOpenReport(): OpenReport {
  const { openReport } = useNavigation()
  const reports = useContext(ReportsContext)
  const catalog = useCatalogIndex()
  const subject = useDataRuntime()?.subject
  return useCallback(
    (report, options = {}) => {
      const entry = reports?.byName.get(report)
      const go = entry && openReport(report)
      if (entry === undefined || go === undefined)
        return refuse(
          `the application has no page of "${report}"`,
          'Pass the logical name "Report.<name>" of a report of the metadata that has a route made with reportRoute.',
          "ui.report-page-missing"
        )
      const settings = settingsBy(
        entry,
        actionColumns({ report: entry, catalog }),
        options
      )
      // Без сесії нема чиї налаштування нести: людина вже виходить.
      if (subject !== undefined)
        go({ subject, choice: { settings }, form: options.form ?? false })
    },
    [openReport, reports, catalog, subject]
  )
}
