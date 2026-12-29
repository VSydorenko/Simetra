import {
  reportFieldRef,
  type CatalogEntryReport,
  type ReportLook,
} from "./catalog-report"
import type { Filter } from "./read"
import type { ReportNode, ReportRule, ReportSettings } from "./report"

/*
 * Одне поле має в налаштуваннях одне ім'я. Оголошене поле й вільний шлях тими
 * самими кроками — одне поле, тож канонічна форма ставиться раз, на вході, а далі
 * всюди досить рівності рядків: повтор, `onlyBy`, закріплені поля, ключі.
 */

type Filters = NonNullable<ReportSettings["filters"]>
type Order = NonNullable<ReportSettings["order"]>

/** Місця, які називають поля й показники, у звіті, у частині та в полі. */
interface Named {
  measures?: string[] | undefined
  filters?: Filters | undefined
  order?: Order | undefined
  off?: Filters | undefined
  format?: ReportRule[] | undefined
  rows?: ReportNode[] | undefined
  cols?: ReportNode[] | undefined
}

/** The settings of a report with what a person keeps beside them. */
export interface NamedReportChoice {
  readonly settings: ReportSettings
  readonly off?: Filters | undefined
  readonly look?: ReportLook | undefined
}

/** Міняє наявний ключ на його місці: налаштування рівняють текстом. */
const change = <T extends object, K extends keyof T>(
  of: T,
  key: K,
  by: (value: NonNullable<T[K]>) => T[K]
): T => {
  const value = of[key]
  return value === undefined || value === null
    ? of
    : { ...of, [key]: by(value) }
}

type NameOf = (ref: string) => string

const filterNamed = (node: Filter, nameOf: NameOf): Filter =>
  "and" in node
    ? { and: node.and.map((one) => filterNamed(one, nameOf)) }
    : "or" in node
      ? { or: node.or.map((one) => filterNamed(one, nameOf)) }
      : "not" in node
        ? { not: filterNamed(node.not, nameOf) }
        : { ...node, attribute: nameOf(node.attribute) }

const filtersNamed = (filters: Filters, nameOf: NameOf): Filters =>
  filters.map((one) => ({
    ...one,
    where: filterNamed(one.where as Filter, nameOf),
  })) as Filters

const rulesNamed = <R extends Pick<ReportRule, "when">>(
  rules: R[],
  nameOf: NameOf
): R[] =>
  rules.map((rule) => ({
    ...rule,
    when: { ...rule.when, attribute: nameOf(rule.when.attribute) },
  }))

const nodesNamed = (nodes: ReportNode[], nameOf: NameOf): ReportNode[] =>
  nodes.map((node) =>
    placeNamed(
      change({ ...node, field: nameOf(node.field) }, "with", (beside) =>
        beside.map((one) => ({ ...one, field: nameOf(one.field) }))
      ),
      nameOf
    )
  )

function placeNamed<T extends Named>(place: T, nameOf: NameOf): T {
  let next: Named = place
  next = change(next, "rows", (rows) => nodesNamed(rows, nameOf))
  next = change(next, "cols", (cols) => nodesNamed(cols, nameOf))
  next = change(next, "measures", (list) => list.map(nameOf))
  next = change(next, "filters", (list) => filtersNamed(list, nameOf))
  next = change(next, "off", (list) => filtersNamed(list, nameOf))
  next = change(next, "order", (list) =>
    list.map((one) => ({ ...one, by: nameOf(one.by) }))
  )
  next = change(next, "format", (rules) => rulesNamed(rules, nameOf))
  return next as T
}

/** Every field and measure of the settings named by `nameOf`, whatever else they hold. */
export const settingsNamed = <
  T extends Omit<Named, "rows" | "cols"> & { parts: Named[] },
>(
  settings: T,
  nameOf: NameOf
): T => ({
  ...placeNamed(settings, nameOf),
  parts: settings.parts.map((part) => placeNamed(part, nameOf)),
})

/** Every reference the settings name: fields, paths and measures, each once. */
export function reportNamedRefs(
  settings: Parameters<typeof settingsNamed>[0]
): ReadonlySet<string> {
  const refs = new Set<string>()
  settingsNamed(settings, (ref) => {
    refs.add(ref)
    return ref
  })
  return refs
}

/** The same over the choice of a person: the settings, what is off, the look. */
export function choiceNamed<T extends NamedReportChoice>(
  choice: T,
  nameOf: NameOf
): T {
  let next: NamedReportChoice = {
    ...choice,
    settings: settingsNamed(choice.settings, nameOf),
  }
  next = change(next, "off", (off) => filtersNamed(off, nameOf))
  next = change(next, "look", (look) =>
    change(
      change(look, "screen", (screen) => screen.map(nameOf)),
      "format",
      (format) => rulesNamed(format, nameOf)
    )
  )
  return next as T
}

type Declared = Pick<CatalogEntryReport, "sources" | "fields">

/**
 * The settings in the one form: a field is named by the `id` of the declared one
 * where there is such, by its path where there is not. It may bring a repeat to
 * light, so the settings are judged by their schema after it.
 */
export const canonicalReportSettings = <
  T extends Parameters<typeof settingsNamed>[0],
>(
  report: Declared,
  settings: T
): T => settingsNamed(settings, (ref) => reportFieldRef(report, ref))

/** {@link canonicalReportSettings} of the choice of a person, the look too. */
export const canonicalReportChoice = <T extends NamedReportChoice>(
  report: Declared,
  choice: T
): T => choiceNamed(choice, (ref) => reportFieldRef(report, ref))
