import { useCallback, useContext } from "react"
import { useDataRuntime } from "simetra/data/react"
import {
  filterFields,
  reportSettingsFit,
  reportSettingsSchema,
  reportVariantSettings,
  standardElementId,
  type CatalogEntryReport,
  type Filter,
  type ReportSettings,
} from "simetra/model"
import { ReportsContext } from "../catalog"
import { useNavigation } from "../navigation"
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
  const given = Object.entries(filters).flatMap(([field, value]) => {
    if (value === undefined)
      return refuse(
        `the filter by "${field}" of the report "${entry.name}" is undefined`,
        "Pass the value, or null for an empty field; leave the field out to open the report without this filter.",
        "ui.report-start-invalid"
      )
    const id =
      entry.fields.find((one) => one.name === field)?.id ??
      (field === "recorder"
        ? standardElementId(entry.id, { logicalName: field })
        : refuse(
            `the report "${entry.name}" has no field "${field}"`,
            `Name one of: ${names([...entry.fields, { name: "recorder" }])}. A period is the option "period".`,
            "ui.report-field-unknown"
          ))
    return [{ where: { attribute: id, ...conditionBy(value) } }]
  })
  const replaced = new Set(given.map(({ where }) => where.attribute))
  const kept = (own.filters ?? []).filter(
    ({ where }) =>
      !filterFields(where as Filter).every((field) => replaced.has(field))
  )
  const settings = reportSettingsSchema.safeParse({
    ...own,
    ...(period === undefined ? {} : { period }),
    ...(kept.length + given.length === 0
      ? { filters: undefined }
      : { filters: [...kept, ...given] }),
  })
  if (!settings.success || !reportSettingsFit(entry, settings.data))
    return refuse(
      `the period or a filter of the report "${entry.name}" is not valid`,
      "Pass dates as YYYY-MM-DD or a named period, and a filter as a value, a list of values or null.",
      "ui.report-start-invalid"
    )
  return settings.data
}

/**
 * Opens a report from any place of the application as a page of its own: with a
 * variant, a period and filters by their names, and formed at once with `form`.
 * Throws a `TypeError` for a name the report has not, and for a report without a
 * route.
 */
export function useOpenReport(): OpenReport {
  const { openReport } = useNavigation()
  const reports = useContext(ReportsContext)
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
      const settings = settingsBy(entry, options)
      // Без сесії нема чиї налаштування нести: людина вже виходить.
      if (subject !== undefined)
        go({ subject, choice: { settings }, form: options.form ?? false })
    },
    [openReport, reports, subject]
  )
}
