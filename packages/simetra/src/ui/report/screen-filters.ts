import type { ReportChoice } from "simetra/data/react"
import {
  filterFields,
  isDateTime,
  momentToZonedTime,
  reportFilterSides,
  type CatalogEntryReport,
  type Filter,
  type FilterCondition,
  type ReportLook,
  type ReportNode,
  type ReportSettings,
  type ConditionKind,
} from "simetra/model"
import type { FieldColumn } from "../fields"
import {
  conditionKind,
  exceptOf,
  readListAddress,
  type ListCondition,
} from "../list/list-address"

/*
 * Відбори на екрані звіту: умова форми ↔ відбір налаштувань і що з них змінює
 * людина. Чисті функції без React. Умову в дерево перекладає й судить той самий
 * код, що й в адресі списку; тут лише зворотний бік.
 */

export type ReportFilter = NonNullable<ReportSettings["filters"]>[number]
type Variant = CatalogEntryReport["variants"][number]
type Fields = Pick<CatalogEntryReport, "measures">

/** A field that stands among the quick settings. */
export interface ScreenField {
  /** The field as a column of the form; its name is the `id` of the field. */
  readonly column: FieldColumn
  /** The kinds of condition the form can enter for it, never empty. */
  readonly kinds: readonly ConditionKind[]
}

/** The filter of one screen field: in force, switched off or not chosen yet. */
export interface ScreenRow extends ScreenField {
  readonly isOn: boolean
  readonly chosen?: {
    readonly filter: ReportFilter
    readonly condition: ListCondition
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** The filter of a condition; `undefined` — the field does not take it. */
export function filterOf(
  { column }: Pick<ScreenField, "column">,
  condition: ListCondition,
  timezone: string
): ReportFilter | undefined {
  const { conditions, dropped } = readListAddress(
    [column],
    { filter: { [column.name]: condition } },
    { timezone }
  )
  const [first, ...rest] = conditions
  if (first === undefined || dropped.length > 0) return undefined
  return { where: rest.length === 0 ? first : { and: [first, ...rest] } }
}

const leavesOf = (node: Filter): readonly FilterCondition[] | undefined => {
  if ("attribute" in node) return [node]
  if (!("and" in node)) return undefined
  return node.and.every((one) => "attribute" in one) ? node.and : undefined
}

/** День, якому належить момент; `before` — мить перед ним. */
function dayOf(
  value: unknown,
  timezone: string,
  before: 0 | 1
): string | undefined {
  if (typeof value !== "string" || !isDateTime(value)) return undefined
  const moment = new Date(Date.parse(value) - before).toISOString()
  return momentToZonedTime(moment, timezone).local.slice(0, 10)
}

/** Умови, якими листи могли б бути; яка з них справжня, каже переклад назад. */
function candidates(
  leaves: readonly FilterCondition[],
  timezone: string
): ListCondition[] {
  const [first] = leaves
  const { op, value } = first!
  if (leaves.length === 1) {
    if (op === "isNull") return [{ empty: true }]
    if (op === "eq") return [{ eq: value }]
    if (op === "in") return [{ in: value as readonly unknown[] }]
    if (op === "contains") return [{ contains: value as string }]
    if (op === "startsWith") return [{ starts: value as string }]
  }
  const bound = (...ops: string[]) => leaves.find((one) => ops.includes(one.op))
  const from = bound("gte")
  const to = bound("lte", "lt")
  const range = (start: unknown, end: unknown): ListCondition => ({
    ...(from === undefined ? {} : { from: start }),
    ...(to === undefined ? {} : { to: end }),
  })
  return [
    range(from?.value, to?.value),
    // Межі дати з часом — дні: до першої миті наступного дня.
    range(dayOf(from?.value, timezone, 0), dayOf(to?.value, timezone, 1)),
  ]
}

/**
 * The condition a filter says; `undefined` — the form cannot say it, or the
 * filter names another field.
 */
export function conditionOf(
  { column, kinds }: ScreenField,
  { where }: ReportFilter,
  timezone: string
): ListCondition | undefined {
  const other = exceptOf(where as Filter)
  if (other !== undefined)
    return other.attribute === column.name && kinds.includes("except")
      ? { except: other.values }
      : undefined
  const leaves = leavesOf(where as Filter)?.map((leaf) =>
    // Для посилання форма знає лише перелік; рівність — перелік з одного.
    leaf.op === "eq" && !kinds.includes("eq")
      ? { ...leaf, op: "in" as const, value: [leaf.value] }
      : leaf
  )
  if (leaves === undefined || leaves.length === 0) return undefined
  if (leaves.some(({ attribute }) => attribute !== column.name))
    return undefined
  return candidates(leaves, timezone).find((condition) => {
    if (!kinds.includes(conditionKind(condition))) return false
    const back = filterOf({ column }, condition, timezone)
    return (
      back !== undefined && same(leavesOf(back.where as Filter), [...leaves])
    )
  })
}

/** Перелік без одного рівного `filter`. */
function without(
  filters: readonly ReportFilter[],
  filter: ReportFilter | undefined
): readonly ReportFilter[] {
  const at = filters.findIndex((one) => same(one, filter))
  return at < 0 ? filters : filters.filter((_, i) => i !== at)
}

/**
 * The settings without the filter that stands at the path: of the report, of a part
 * or of a field, `parts.0.rows.1.filters.0`.
 */
export function withoutFilter(
  settings: ReportSettings,
  at: readonly (string | number)[]
): ReportSettings {
  const from = (of: unknown, path: readonly (string | number)[]): unknown => {
    const [key, next, ...rest] = path
    if (Array.isArray(of))
      return of.map((one: unknown, i) =>
        i === key ? from(one, path.slice(1)) : one
      )
    const place = of as Record<string, unknown>
    if (rest.length > 0 || key !== "filters")
      return { ...place, [key!]: from(place[key!], path.slice(1)) }
    const filters = (place.filters as unknown[]).filter((_, i) => i !== next)
    const left: Record<string, unknown> = { ...place, filters }
    // Порожнього переліку не лишається: налаштування рівняють текстом.
    if (filters.length === 0) delete left.filters
    return left
  }
  return from(settings, at) as ReportSettings
}

/**
 * The variant with the filters the person keeps on the screen: they alone say
 * what stands there, once the person has chosen them.
 */
export const withScreen = (
  variant: Variant,
  { look }: ReportChoice
): Variant =>
  look?.screen === undefined ? variant : { ...variant, screen: look.screen }

/** Чи рядок екрана цього поля показує відбір варіанта, і який. */
const startOf = (field: ScreenField, variant: Variant, timezone: string) =>
  // Поле, якого варіант на екран не виніс, має лише додане людиною: відбір
  // самого варіанта діє завжди, і рядок не має ні показувати, ні знімати його.
  variant.screen.includes(field.column.name)
    ? variant.filters?.find(
        (one) => conditionOf(field, one, timezone) !== undefined
      )
    : undefined

/**
 * The fields of the filters that came with an action on a cell, not with the
 * variant: the person added them, so they can be taken off as those of the screen.
 */
function addedFields(
  { measures }: Fields,
  variant: Variant,
  { settings, off = [], look }: ReportChoice
): string[] {
  // Що стоїть на екрані, людина вже сказала сама.
  if (look?.screen !== undefined) return []
  const added = [...(settings.filters ?? []), ...off].filter(
    (filter) => !variant.filters?.some((own) => same(own, filter))
  )
  // Показник на екрані не стоїть: збережений серед полів, він потім звався б
  // зниклим.
  const { fields } = reportFilterSides(added, (id) =>
    measures.some((one) => one.id === id)
  )
  const named = fields.flatMap(({ where }) => {
    const own = [...new Set(filterFields(where))]
    return own.length === 1 ? own : []
  })
  return [...new Set(named)]
}

/** The fields whose filters stand on the screen now. */
export const screenOf = (
  report: Fields,
  variant: Variant,
  choice: ReportChoice
): string[] => [
  ...new Set([
    ...withScreen(variant, choice).screen,
    ...addedFields(report, variant, choice),
  ]),
]

/**
 * The rows the person sees: the fields of the screen, then those of the filters
 * an action on a cell added. A filter no condition of the form can say has no
 * row: «not selected» there would be false.
 */
export function shownRows(
  report: Fields,
  fieldOf: (id: string) => readonly ScreenField[],
  declared: Variant,
  choice: ReportChoice,
  timezone: string
): ScreenRow[] {
  const variant = withScreen(declared, choice)
  const fields = screenOf(report, declared, choice).flatMap((id) => fieldOf(id))
  return screenRows(fields, variant, choice, timezone).filter(
    (row) => !isSilent(row, declared, choice)
  )
}

/**
 * The row would say «not selected» while a filter of its field is in force that no
 * condition of the form can say. The developer who brings a field to the screen
 * beside such a filter of the variant means the row for one more.
 */
export const isSilent = (
  { chosen, column }: ScreenRow,
  declared: Variant,
  { settings }: ReportChoice
): boolean =>
  chosen === undefined &&
  (settings.filters ?? []).some(
    (filter) =>
      filterFields(filter.where as Filter).every(
        (field) => field === column.name
      ) &&
      !(
        declared.screen.includes(column.name) &&
        declared.filters?.some((own) => same(own, filter))
      )
  )

/**
 * The rows of the screen fields. A filter of the variant that no row starts
 * with stays in force and belongs to no row.
 */
export function screenRows(
  fields: readonly ScreenField[],
  variant: Variant,
  { settings, off = [] }: ReportChoice,
  timezone: string
): ScreenRow[] {
  const starts = fields.map((field) => startOf(field, variant, timezone))
  const fixed = (variant.filters ?? []).filter((one) => !starts.includes(one))
  const free = fixed.reduce(without, settings.filters ?? [])
  // Додане людиною рядок показує раніше за відбір варіанта того самого поля:
  // зняти вона хоче своє.
  const isOfVariant = (one: ReportFilter) =>
    variant.filters?.some((of) => same(of, one)) === true
  const own = [
    ...free.filter((one) => !isOfVariant(one)),
    ...free.filter(isOfVariant),
  ]
  return fields.map((field) => {
    const find = (filters: readonly ReportFilter[]) => {
      for (const filter of filters) {
        const condition = conditionOf(field, filter, timezone)
        if (condition !== undefined) return { filter, condition }
      }
      return undefined
    }
    const on = find(own)
    const chosen = on ?? find(off)
    return {
      ...field,
      isOn: on !== undefined,
      ...(chosen === undefined ? {} : { chosen }),
    }
  })
}

/**
 * The choice with another state of one row: `filter` in force or, without
 * `isOn`, switched off. The other filters stay as they are.
 */
export function withRow(
  rows: readonly ScreenRow[],
  variant: Variant,
  { settings, off = [], ...rest }: ReportChoice,
  timezone: string,
  field: string,
  { filter, isOn }: { readonly filter: ReportFilter; readonly isOn: boolean }
): ReportChoice {
  const row = rows.find(({ column }) => column.name === field)!
  const { filters: current = [], order, ...body } = settings
  const kept = row.isOn ? without(current, row.chosen!.filter) : current
  // Місце відбору — від його змісту: вимкнений і ввімкнений знову дає ті самі
  // налаштування, а не «змінені».
  const place = (one: ReportFilter) => {
    const declared = variant.filters?.findIndex((own) => same(own, one)) ?? -1
    if (declared >= 0) return declared
    const at = rows.findIndex(
      (of) => conditionOf(of, one, timezone) !== undefined
    )
    return (variant.filters?.length ?? 0) + (at < 0 ? rows.length : at)
  }
  const filters = (isOn ? [...kept, filter] : [...kept]).sort(
    (a, b) => place(a) - place(b)
  )
  return {
    // Порядок ключів — як у `reportStartSettings`: налаштування рівняють текстом.
    settings: {
      ...body,
      ...(filters.length === 0 ? {} : { filters }),
      ...(order === undefined ? {} : { order }),
    },
    off: [
      ...off.filter((one) => conditionOf(row, one, timezone) === undefined),
      ...(isOn ? [] : [filter]),
    ],
    // Вигляд і свій варіант людини відбір не зачіпає.
    ...rest,
  }
}

/** The filter to store for a condition entered in the form of `field`. */
export function enteredFilter(
  field: ScreenField,
  variant: Variant,
  condition: ListCondition,
  timezone: string
): ReportFilter | undefined {
  // Те саме, що в варіанта, — його ж відбір: інший запис був би «Змінений».
  const start = startOf(field, variant, timezone)
  return start !== undefined &&
    same(conditionOf(field, start, timezone), condition)
    ? start
    : filterOf(field, condition, timezone)
}

/** Текст без порядку ключів: збережене на пристрої могло його змінити. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, part: unknown) =>
    typeof part === "object" && part !== null && !Array.isArray(part)
      ? Object.fromEntries(
          Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1))
        )
      : part
  )

const LOOK_PARTS = ["screen", "view", "format"] as const

/**
 * What of the whole look the person has changed; `undefined` — nothing. A part
 * equal to what would stand without it is not kept: it would freeze the variant of
 * today. The screen without it has the fields of the added filters too.
 */
export function ownLook(
  report: Fields,
  variant: Variant,
  look: ReportLook,
  { settings, off }: Pick<ReportChoice, "settings" | "off">
): ReportLook | undefined {
  const usual = {
    ...variant,
    screen: screenOf(report, variant, { settings, off }),
  }
  const own = Object.fromEntries(
    LOOK_PARTS.filter(
      (part) =>
        look[part] !== undefined &&
        canonical(look[part]) !== canonical(usual[part])
    ).map((part) => [part, look[part]])
  ) as ReportLook
  return Object.keys(own).length === 0 ? undefined : own
}

/**
 * Whether the settings or the look are not those of the variant. A period of
 * one's own is not a change: every variant is formed for any period.
 */
export function isChanged(
  report: Fields,
  variant: Variant,
  { settings, off, look }: ReportChoice
): boolean {
  // Відбори з'єднує «і», тож їхній порядок нічого не міняє.
  const joined = (filters: readonly ReportFilter[] = []) =>
    filters.map(canonical).sort()
  const ofPlace = <T extends Pick<ReportNode, "filters" | "off">>(own: T) => ({
    ...{ ...own, filters: joined(own.filters) },
    // Вимкнене чисел не міняло, як і вимкнене всього звіту.
    off: undefined,
  })
  const fields = (nodes: readonly ReportNode[] = []): unknown[] =>
    nodes.map((node) => ({ ...ofPlace(node), rows: fields(node.rows) }))
  const said = ({ parts, measures, filters, order = [] }: ReportBody) =>
    canonical([
      parts.map(({ title, ...part }) => ({
        ...ofPlace(part),
        ...{ rows: fields(part.rows), cols: fields(part.cols) },
        // Назва розробника — не зміна людини: перейменовану згодом відкритий
        // звіт не назве «Зміненим».
        title: typeof title === "string" ? title : undefined,
      })),
      ...[measures, joined(filters), order],
    ])
  return (
    said(variant) !== said(settings) ||
    ownLook(report, variant, look ?? {}, { settings, off }) !== undefined
  )
}
type ReportBody = Pick<
  ReportSettings | Variant,
  "parts" | "measures" | "filters" | "order"
>
