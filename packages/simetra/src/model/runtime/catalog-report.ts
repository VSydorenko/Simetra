import { z } from "zod"
import { elementIdSchema, standardElementId } from "../schemas/element-id"
import type { MetadataRef } from "../schemas/metadata-ref"
import { localizedStringSchema } from "../schemas/localized-string"
import { jsonScalarSchema } from "../schemas/value-type"
import {
  catalogEntryAttributeSchema,
  runtimeAttributeSchema,
  type CatalogEntryAttribute,
} from "./catalog-attribute"
import { CommandFailure } from "./errors"
import { compileFilter, filterCollator } from "./filter-evaluator"
import { attributeGroupable } from "./filter-operators"
import { reportCellAttribute } from "./report-cell"
import {
  FILTER_OPERATORS,
  VIRTUAL_TABLE_KINDS,
  conditionTreeSchema,
  type Filter,
} from "./read"
import { sameValue } from "./same-value"
import {
  REPORT_NAMING_BY_ID,
  REPORT_PATH_MAX,
  REPORT_QUICK_SETTINGS,
  REPORT_STANDARD_FIELDS,
  filterFields,
  reportBodyShape,
  reportLookShape,
  reportPathNames,
  reportRequestSettings,
  type ReportRequestSettings,
  type ReportSettings,
  type ReportStandardField,
} from "./report"

// Розділ `reports` каталогу (спека звітів §5.4): розв'язане оголошення, де
// кожне посилання — `id`. Двигун звіту рахує лише з нього й розділу
// `registers`; сирого файлу звіту він не бачить.

/** The tree of a derived measure: arithmetic over measures named by `id`. */
export type CatalogReportFormula =
  | { type: "number"; value: string }
  | { type: "name"; elementId: string }
  | { type: "unary"; op: "-"; operand: CatalogReportFormula }
  | {
      type: "binary"
      op: "+" | "-" | "*" | "/"
      left: CatalogReportFormula
      right: CatalogReportFormula
    }

const formulaSchema: z.ZodType<CatalogReportFormula> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("number"), value: z.string() }),
    z.strictObject({ type: z.literal("name"), elementId: z.guid() }),
    z.strictObject({
      type: z.literal("unary"),
      op: z.literal("-"),
      operand: formulaSchema,
    }),
    z.strictObject({
      type: z.literal("binary"),
      op: z.enum(["+", "-", "*", "/"]),
      left: formulaSchema,
      right: formulaSchema,
    }),
  ])
)

/** Показники, які формула називає; повтор імені — повтор у переліку. */
export function formulaMeasures(formula: CatalogReportFormula): string[] {
  switch (formula.type) {
    case "number":
      return []
    case "name":
      return [formula.elementId]
    case "unary":
      return formulaMeasures(formula.operand)
    case "binary":
      return [
        ...formulaMeasures(formula.left),
        ...formulaMeasures(formula.right),
      ]
  }
}

const elementShape = {
  id: z.guid(),
  name: z.string(),
  title: localizedStringSchema.optional(),
}

const sourceShape = {
  id: z.guid(),
  name: z.string(),
  /** The `id` of an entry of the `registers` section. */
  register: z.guid(),
}

/** Ids of the removed elements whose place this one takes. */
const replacesShape = { replaces: z.array(z.guid()).optional() }

const fieldShape = { ...elementShape, ...replacesShape }

const fromShape = {
  source: z.guid(),
  /** Logical name of the column of the source the field takes. */
  attribute: z.string(),
  /** The `id` of the dimension behind the column; the scope carrier has none. */
  dimension: z.guid().optional(),
}

/**
 * One more step of a path: an attribute of the object the step before it refers
 * to. The value of the field is the attribute of the last step.
 */
const throughShape = {
  /** The `id` of an entry of the `objects` section. */
  object: z.guid(),
  /** The `id` of the attribute. */
  attribute: elementIdSchema,
}

/**
 * A field whose value the code of the application gives for each object; the
 * code itself is the function of the same name in the module of the report.
 */
const computedShape = {
  /** The object: `<dimension id>/<attribute id>/…`, as the settings write a path. */
  of: REPORT_NAMING_BY_ID.field,
}

const aggregateShape = {
  ...elementShape,
  ...replacesShape,
  source: z.guid(),
  resource: z.guid(),
  value: z.string(),
  onlyBy: z.array(z.guid()).optional(),
}

const derivedShape = {
  ...elementShape,
  ...replacesShape,
  formula: formulaSchema,
  scale: z.int().nonnegative().optional(),
}

// Значення листа відбору: скаляр, пара поліморфного поля чи перелік для `in`.
const filterScalarSchema = z.union([
  jsonScalarSchema,
  z.strictObject({ type: z.string(), id: z.string() }),
])

// Відбори каталогу — своя закрита схема: каталог бачить браузер, тож значення
// тут не `unknown`, а межі дерева вже перевірила компіляція.
const conditionSchema = z.strictObject({
  attribute: REPORT_NAMING_BY_ID.field,
  op: z.enum(FILTER_OPERATORS),
  value: z.union([filterScalarSchema, z.array(filterScalarSchema)]).optional(),
})
const filtersSchema = z.array(
  z.strictObject({ where: conditionTreeSchema(conditionSchema) })
)

const look = reportLookShape(REPORT_NAMING_BY_ID)
const rules = z.array(look.format.element.extend({ when: conditionSchema }))
const body = reportBodyShape(REPORT_NAMING_BY_ID, {
  filters: filtersSchema,
  own: {
    // Назва — усіма мовами: вона не їде в запит, мову обирає екран.
    part: {
      title: localizedStringSchema.optional(),
      format: rules.optional(),
    },
    node: { format: rules.optional() },
  },
})

// Вигляд каталог несе повний: типових значень екран не вигадує.
const variantShape = {
  ...elementShape,
  screen: look.screen,
  view: look.view,
  format: rules,
  period: body.period,
  parts: body.parts,
  measures: body.measures,
  filters: body.filters,
  order: body.order,
}

/**
 * The look a person gave a report: only what differs from the variant, the rest
 * is of the variant. It stays on the client, as the look of a variant does.
 */
export const reportLookSchema = z.strictObject({
  screen: variantShape.screen.optional(),
  // Лише у вигляді людини: оголошення такого поля не має. Немає — смуги є.
  view: variantShape.view
    .extend({ stripes: z.boolean().optional() })
    .optional(),
  format: variantShape.format.optional(),
})
export type ReportLook = z.infer<typeof reportLookSchema>

/** The whole look of a variant with what the person changed in it. */
export const reportLookOf = (
  { screen, view, format }: Required<ReportLook>,
  look: ReportLook = {}
): Required<ReportLook> => ({
  screen: look.screen ?? screen,
  view: look.view ?? view,
  format: look.format ?? format,
})

const reportShape = {
  id: z.guid(),
  name: z.string(),
  title: localizedStringSchema.optional(),
  /** Мітка виду: на ній тримаються гранти дії `use`. */
  kindLabel: z.string(),
  scopeKind: z.guid().optional(),
  /** Where the quick settings stand. */
  quickSettings: z.enum(REPORT_QUICK_SETTINGS),
  /** Hash of the shape of the result; names and titles are not in it. */
  readHash: z.string(),
}

/** A report of the shared part of the catalog: no SQL names. */
export const catalogEntryReportSchema = z.strictObject({
  ...reportShape,
  sources: z.array(z.strictObject(sourceShape)),
  fields: z.array(
    z.union([
      z.strictObject({
        ...fieldShape,
        from: z.array(
          z.strictObject({
            ...fromShape,
            through: z.array(z.strictObject(throughShape)).min(1).optional(),
          })
        ),
      }),
      z.strictObject({
        ...fieldShape,
        computed: z.strictObject({
          ...computedShape,
          attribute: catalogEntryAttributeSchema,
        }),
      }),
    ])
  ),
  measures: z.array(
    z.union([z.strictObject(aggregateShape), z.strictObject(derivedShape)])
  ),
  /** In the declared order: the first one is the default. */
  variants: z.array(z.strictObject(variantShape)),
})

const description = localizedStringSchema.optional()

/**
 * The columns of one resource that the numbers of a report are computed from.
 * A register of balances: `balance` of the virtual table `balance`, `receipt`
 * and `expense` of `turnoversByPeriod`; a register of turnovers: `turnover` of
 * `turnovers` and `turnoversByPeriod` alike.
 */
const reportResourceSchema = z.union([
  z.strictObject({
    resource: z.guid(),
    balance: z.string(),
    receipt: z.string(),
    expense: z.string(),
  }),
  z.strictObject({ resource: z.guid(), turnover: z.string() }),
])

/**
 * A report of the server catalog: the shared part plus what only the engine
 * needs — SQL columns, the virtual table of a source and whether its register
 * is read publicly — and the descriptions.
 */
export const runtimeReportSchema = catalogEntryReportSchema.extend({
  description,
  sources: z.array(
    z.strictObject({
      ...sourceShape,
      virtualTable: z.enum(VIRTUAL_TABLE_KINDS),
      /** Column of the virtual table that carries the scope. */
      scopeColumn: z.string().optional(),
      /** Public read of the register opens the source to any signed-in user. */
      publicRead: z.literal(true).optional(),
      /** Every resource of the register, also one that no measure takes. */
      resources: z.array(reportResourceSchema),
    })
  ),
  fields: z.array(
    z.union([
      z.strictObject({
        ...fieldShape,
        description,
        from: z.array(
          z.strictObject({
            ...fromShape,
            column: z.string(),
            through: z
              .array(z.strictObject({ ...throughShape, column: z.string() }))
              .min(1)
              .optional(),
          })
        ),
      }),
      z.strictObject({
        ...fieldShape,
        description,
        computed: z.strictObject({
          ...computedShape,
          attribute: runtimeAttributeSchema,
        }),
      }),
    ])
  ),
  measures: z.array(
    z.union([
      z.strictObject({
        ...aggregateShape,
        description,
        /** Column of the function of the virtual table. */
        column: z.string(),
      }),
      z.strictObject({ ...derivedShape, description }),
    ])
  ),
  variants: z.array(z.strictObject({ ...variantShape, description })),
})

export type CatalogEntryReport = z.infer<typeof catalogEntryReportSchema>

/** The reference of a report, as an error names it. */
// Вид — літерал: розділ `reports` іншого не має, а реєстр видів потягнув би
// метамодель у клієнтську збірку. Рівність із реєстром тримає тест.
export const reportRef = ({ name }: { name: string }): MetadataRef => ({
  kind: "Report",
  name,
})

interface RegisterColumns<A> {
  id: string
  virtualTables: readonly { kind: string; columns: readonly A[] }[]
}

const periodColumnsOf = <A>({ virtualTables }: RegisterColumns<A>) =>
  virtualTables.find(({ kind }) => kind === "turnoversByPeriod")!.columns

/**
 * The columns of the standard fields of a report over the register: `period`
 * and `recorder` of its `turnoversByPeriod`.
 */
export function reportStandardColumns<A extends CatalogEntryAttribute>(
  register: RegisterColumns<A>
): Record<ReportStandardField, A> {
  // За `id`: ім'я колонки міняє стиль імен проєкту.
  const column = (logicalName: ReportStandardField) => {
    const id = standardElementId(register.id, { logicalName })
    return periodColumnsOf(register).find((c) => c.id === id)!
  }
  return { period: column("period"), recorder: column("recorder") }
}

/**
 * Реквізит цілі як колонка поля: зветься `id` поля, пара теж. Поля пошуку в
 * ній немає: нормалізована колонка лежить у таблиці цілі.
 */
function throughColumn<A extends CatalogEntryAttribute>(
  id: string,
  attribute: A
): A {
  const { pair } = attribute
  const column: A & { search?: unknown } = {
    ...attribute,
    name: id,
    column: id,
    ...(pair === undefined
      ? {}
      : { pair: { ...pair, typeColumn: `${id}_type` } }),
  }
  delete column.search
  // Порожнім поле буває завжди: порожнім буває посилання.
  delete column.notNull
  return column
}

/** One step of a path after its dimension. */
export interface ReportPathStep<A> {
  /** The `id` of the object the step before it refers to. */
  object: string
  /** The attribute of that object, as the catalog has it. */
  attribute: A
}

/** What a field of a report takes, step by step. */
export interface ReportPath<A> {
  /** The column of the register the path starts from. */
  root: A
  /** Empty for a field that takes the column itself. */
  steps: readonly ReportPathStep<A>[]
}

/** What a field computed by the code of the application belongs to. */
export interface ReportComputedPath<A> {
  /** The path to the object whose `id` the code gets; it ends with a reference. */
  of: ReportPath<A>
}

/**
 * Why a reference names no field:
 * - `length` — more names than {@link REPORT_PATH_MAX};
 * - `unknown` — the catalog has no such dimension, object or attribute;
 * - `root` — it starts from a column that is no dimension: `period`, `recorder`
 *   or a resource;
 * - `step` — a step before the last refers to no object or to several kinds;
 * - `type` — nothing can be grouped by the last attribute, or it refers to an
 *   object outside the catalog, which has neither rights nor a name to show.
 */
export type ReportPathRefusal = "length" | "unknown" | "root" | "step" | "type"

/** The fields of a report: every declared one and any path through references. */
export interface ReportFields<A> {
  /**
   * The declared fields that the source has a column for, by `id`, then `period`
   * and `recorder`. Paths are not in it: there is no end of them.
   */
  declared: ReadonlyMap<string, A>
  /**
   * The column of a declared field or of a path `<dimension id>/<attribute id>/…`;
   * `undefined` — the report has no such field.
   */
  get(ref: string): A | undefined
  has(ref: string): boolean
  /**
   * The steps behind the field, or why there is none. A field computed by code
   * takes no column: it has the path to its object instead, and no path goes on
   * after it.
   */
  path(
    ref: string
  ): ReportPath<A> | ReportComputedPath<A> | { refused: ReportPathRefusal }
}

/** What the settings, the judge and the sheet ask of the fields of a report. */
export type ReportColumns<A = CatalogEntryAttribute> = Pick<
  ReportFields<A>,
  "get" | "has"
>

type DeclaredField = CatalogEntryReport["fields"][number]
type TakenField = Extract<DeclaredField, { from: unknown }>
type DeclaredFrom = TakenField["from"][number]
type DeclaredFieldOf<A> =
  TakenField | { id: string; computed: { of: string; attribute: A } }

// Джерело одне до Р4б.
const fromOf = (
  report: Pick<CatalogEntryReport, "sources">,
  field: DeclaredField
): DeclaredFrom | undefined =>
  "from" in field
    ? field.from.find((f) => f.source === report.sources[0]!.id)
    : undefined

/**
 * How the settings name a field: the `id` of the declared one that takes the very
 * same steps, or the path itself. Two references are one field exactly when this
 * gives one text for both.
 */
export function reportFieldRef(
  report: Pick<CatalogEntryReport, "sources" | "fields">,
  path: string
): string {
  const names = reportPathNames(path)
  const same = report.fields.find((field) => {
    const { dimension, through = [] } = fromOf(report, field) ?? {}
    return (
      dimension !== undefined &&
      sameValue(
        [dimension, ...through.map(({ attribute }) => attribute)],
        names
      )
    )
  })
  return same?.id ?? path
}

/**
 * The fields a report may group, filter and order by. A declared field that names
 * a dimension takes a column of `turnoversByPeriod` of the source register, which
 * has every key column of the register. A field through references takes an
 * attribute of one of `objects`, and the reference to the field is its name and
 * its column: the name of the attribute may be the name of another dimension.
 */
// Каталог загальний: серверний і клієнтський мають тут ту саму форму.
export function reportFields<A extends CatalogEntryAttribute>(
  report: Pick<CatalogEntryReport, "id" | "sources"> & {
    fields: readonly DeclaredFieldOf<A>[]
  },
  register: RegisterColumns<A> & {
    fields: readonly { id?: string | undefined; role: string }[]
  },
  objects: readonly (MetadataRef & {
    id: string
    attributes: readonly A[]
  })[]
): ReportFields<A> {
  type Walked = ReportPath<A> | { refused: ReportPathRefusal }
  type Found = Walked | ReportComputedPath<A>
  const columns = periodColumnsOf(register)
  /** Далі йде лише посилання з одним видом цілі на об'єкт каталогу. */
  const walk = (root: A, names: readonly string[]): Walked => {
    const steps: ReportPathStep<A>[] = []
    let from = root
    for (const name of names) {
      if (from.ref === undefined) return { refused: "step" }
      const { object } = from.ref
      const attribute = objects
        .find(({ id }) => id === object)
        ?.attributes.find(({ id }) => id === name)
      if (attribute === undefined) return { refused: "unknown" }
      steps.push({ object, attribute })
      from = attribute
    }
    return { root, steps }
  }
  const declaredPath = (field: TakenField): Walked => {
    const { attribute, through = [] } = fromOf(report, field) ?? {}
    const root = columns.find(({ name }) => name === attribute)
    return root === undefined
      ? { refused: "unknown" }
      : walk(
          root,
          through.map((step) => step.attribute)
        )
  }
  /** Вимір і кроки за ним; чи можна групувати за останнім, судить викликач. */
  const fromDimension = (ref: string): Walked => {
    const [dimension, ...names] = reportPathNames(ref)
    if (names.length >= REPORT_PATH_MAX) return { refused: "length" }
    const root = columns.find(({ id }) => id === dimension)
    if (root === undefined) return { refused: "unknown" }
    const isDimension = register.fields.some(
      ({ id, role }) => id === dimension && role === "dimension"
    )
    if (!isDimension) return { refused: "root" }
    return walk(root, names)
  }
  const freePath = (ref: string): Walked => {
    const found = fromDimension(ref)
    if ("refused" in found) return found
    const last = lastOf(found)
    return attributeGroupable(last) && isTargetKnown(last)
      ? found
      : { refused: "type" }
  }
  const isTargetKnown = ({ ref, pair }: A) =>
    (ref === undefined || objects.some(({ id }) => id === ref.object)) &&
    (pair?.targets ?? []).every(({ object }) =>
      objects.some((o) => o.kind === object.kind && o.name === object.name)
    )
  const lastOf = ({ root, steps }: ReportPath<A>) =>
    steps.at(-1)?.attribute ?? root
  const columnOf = (ref: string, found: Walked): A | undefined =>
    "refused" in found
      ? undefined
      : found.steps.length === 0
        ? found.root
        : throughColumn(ref, lastOf(found))

  // Аркуш питає поле на кожну клітинку, тож кожне розв'язується раз.
  const known = new Map<string, { path: Found; column: A | undefined }>()
  const keepAs = (ref: string, one: { path: Found; column: A | undefined }) => {
    known.set(ref, one)
    return one
  }
  const keep = (ref: string, path: Walked) =>
    keepAs(ref, { path, column: columnOf(ref, path) })
  const declared = new Map<string, A>()
  const declare = (
    id: string,
    { column }: { path: Found; column: A | undefined }
  ) => {
    if (column !== undefined) declared.set(id, column)
  }
  for (const field of report.fields) {
    const { id } = field
    if ("from" in field) {
      declare(id, keep(id, declaredPath(field)))
      continue
    }
    const { of, attribute } = field.computed
    const path = fromDimension(of)
    if ("refused" in path) keep(id, path)
    // Без об'єкта питати нема про кого.
    else if (lastOf(path).ref === undefined) keep(id, { refused: "step" })
    else
      declare(
        id,
        keepAs(id, {
          path: { of: path },
          column: throughColumn(id, attribute),
        })
      )
  }
  const standard = reportStandardColumns(register)
  for (const logicalName of REPORT_STANDARD_FIELDS) {
    const id = standardElementId(report.id, { logicalName })
    declare(id, keep(id, { root: standard[logicalName], steps: [] }))
  }
  const of = (ref: string) => known.get(ref) ?? keep(ref, freePath(ref))
  return {
    declared,
    get: (ref) => of(ref).column,
    has: (ref) => of(ref).column !== undefined,
    path: (ref) => of(ref).path,
  }
}

/** What {@link reportFieldBases} asks of `reportFields`. */
export type ReportFieldPaths<A = CatalogEntryAttribute> = Pick<
  ReportFields<A>,
  "path"
>

/** Імена кроків поля; значення з коду — ще один крок за своїм об'єктом. */
function stepsOf<A extends CatalogEntryAttribute>(
  { path }: ReportFieldPaths<A>,
  field: string
): (string | undefined)[] | undefined {
  const found = path(field)
  if ("refused" in found) return undefined
  const { root, steps } = "of" in found ? found.of : found
  return [
    root.id ?? root.name,
    ...steps.map(({ attribute }) => attribute.id),
    ...("of" in found ? [field] : []),
  ]
}

/**
 * The fields among `beside` whose value already says the value of `field`: its path
 * goes on from theirs, as "Product → Unit" from "Product". A field with such a one
 * in its own row is dependent: a condition by it narrows nothing more, and its empty
 * value says nothing. Empty — the field is independent.
 */
export function reportFieldBases<A extends CatalogEntryAttribute>(
  columns: ReportFieldPaths<A>,
  field: string,
  beside: readonly string[]
): string[] {
  const own = stepsOf(columns, field)
  if (own === undefined) return []
  return beside.filter((other) => {
    const base = stepsOf(columns, other)
    return (
      base !== undefined &&
      base.length < own.length &&
      base.every((name, i) => name === own[i])
    )
  })
}

/**
 * Whether one value of `field` is fixed where the fields `present` are: it is one of
 * them, or its path goes on from one, as the unit is fixed by its product. Never the
 * other way: a unit fixes no product. `onlyBy` of a measure is judged by this alone.
 */
export const reportFieldFixed = <A extends CatalogEntryAttribute>(
  columns: ReportFieldPaths<A>,
  field: string,
  present: readonly string[]
): boolean =>
  present.includes(field) ||
  reportFieldBases(columns, field, present).length > 0

/** The fields without the one: `recorder` where {@link reportRecorderAvailable} says no. */
export function reportFieldsWithout<A>(
  { declared, get, has, path }: ReportFields<A>,
  id: string
): ReportFields<A> {
  return {
    declared: new Map([...declared].filter(([ref]) => ref !== id)),
    get: (ref) => (ref === id ? undefined : get(ref)),
    has: (ref) => ref !== id && has(ref),
    path: (ref) => (ref === id ? { refused: "unknown" } : path(ref)),
  }
}

/**
 * Whether a report may name `recorder`: every document kind that writes the
 * register is an entry of the catalog. The name and the reference of a
 * document outside it cannot be given.
 */
export function reportRecorderAvailable(
  column: Pick<CatalogEntryAttribute, "pair">,
  inCatalog: (ref: MetadataRef) => boolean
): boolean {
  const targets = column.pair?.targets ?? []
  return targets.length > 0 && targets.every(({ object }) => inCatalog(object))
}

/**
 * {@link reportRecorderAvailable} for a report over the register of a runtime
 * catalog: one answer for a request and for what an agent is told.
 */
export const reportRecorderInCatalog = <A extends CatalogEntryAttribute>(
  { objects }: { objects: readonly MetadataRef[] },
  register: RegisterColumns<A>
): boolean =>
  reportRecorderAvailable(
    reportStandardColumns(register).recorder,
    ({ kind, name }) => objects.some((o) => o.kind === kind && o.name === name)
  )

/** The logical name of a report, `"Report.<name>"`: rights and routes use it. */
export const reportName = (report: { name: string }): string =>
  `${reportRef(report).kind}.${report.name}`

/**
 * The settings a person starts from: those of a declared variant without its name
 * and look; each part keeps the title and the rules of look the developer gave it, a
 * field its rules.
 */
export function reportStartSettings({
  id,
  period,
  parts,
  measures,
  filters,
  order,
}: CatalogEntryReport["variants"][number]): ReportSettings {
  return {
    variant: id,
    period,
    parts,
    measures,
    ...(filters === undefined ? {} : { filters }),
    ...(order === undefined ? {} : { order }),
  }
}

/** The same settings as a request takes them: `reportRequestSettings`. */
export const reportVariantSettings = (
  variant: CatalogEntryReport["variants"][number]
): ReportRequestSettings => reportRequestSettings(reportStartSettings(variant))

/**
 * What a filter or a rule of look may name, by `id`: the column of a field or the
 * cell of a measure. `columns` — of `reportFields`.
 */
export const reportMemberType =
  (
    { measures }: Pick<CatalogEntryReport, "measures">,
    columns: ReportColumns
  ) =>
  (id: string): CatalogEntryAttribute | undefined =>
    measures.some((one) => one.id === id)
      ? reportCellAttribute(id)
      : columns.get(id)

// Мова не впливає на те, чи прийме умову обчислювач, — лише на його відповідь.
const JUDGE = filterCollator("en")

/** Whether the evaluator takes the filter; `typeOf` — the type of what it names. */
export function reportFilterHolds(
  where: Filter,
  typeOf: (id: string) => CatalogEntryAttribute | undefined
): boolean {
  const fields = new Map(
    filterFields(where).flatMap((id) => {
      const attribute = typeOf(id)
      return attribute === undefined
        ? []
        : [[id, { type: attribute.type, attribute }] as const]
    })
  )
  try {
    compileFilter(where, fields, JUDGE)
    return true
  } catch (error) {
    if (error instanceof CommandFailure) return false
    throw error
  }
}

/**
 * The look without what the report no longer has. A look kept on a device
 * outlives the declaration: a rule for a field of another type now would throw
 * while the sheet is drawn. `columns` — of `reportFields`.
 */
export function fittingReportLook(
  report: Pick<CatalogEntryReport, "measures">,
  columns: ReportColumns,
  { screen, view, format }: ReportLook
): ReportLook {
  const typeOf = reportMemberType(report, columns)
  const holds = ({ when }: NonNullable<ReportLook["format"]>[number]) =>
    reportFilterHolds(when as Filter, typeOf)
  return {
    ...(screen === undefined
      ? {}
      : { screen: screen.filter((id) => columns.has(id)) }),
    ...(view === undefined ? {} : { view }),
    ...(format === undefined ? {} : { format: format.filter(holds) }),
  }
}

export type RuntimeReport = z.infer<typeof runtimeReportSchema>

/**
 * Кожне джерело звіту називає запис розділу `registers` того самого каталогу, а
 * поле через посилання — запис розділу `objects` і його реквізит: з них двигун
 * бере функцію, колонки й таблицю цілі.
 */
export function reportIssues(
  reports: readonly Pick<CatalogEntryReport, "sources" | "fields">[],
  registers: readonly { id: string }[],
  objects: readonly {
    id: string
    attributes: readonly { id?: string | undefined }[]
  }[],
  ctx: z.RefinementCtx
): void {
  reports.forEach((report, r) => {
    report.sources.forEach((source, s) => {
      if (registers.some((register) => register.id === source.register)) return
      ctx.addIssue({
        code: "custom",
        path: ["reports", r, "sources", s, "register"],
        message: "register is not an entry of the registers section",
      })
    })
    report.fields.forEach((field, f) => {
      if ("computed" in field) {
        const [, ...names] = reportPathNames(field.computed.of)
        const isKnown = names.every((name) =>
          objects.some(({ attributes }) =>
            attributes.some(({ id }) => id === name)
          )
        )
        if (!isKnown)
          ctx.addIssue({
            code: "custom",
            path: ["reports", r, "fields", f, "computed", "of"],
            message: "of names no attribute of the objects section",
          })
        return
      }
      field.from.forEach(({ through = [] }, n) => {
        through.forEach(({ object, attribute }, step) => {
          if (
            objects
              .find(({ id }) => id === object)
              ?.attributes.some(({ id }) => id === attribute) === true
          )
            return
          ctx.addIssue({
            code: "custom",
            path: ["reports", r, "fields", f, "from", n, "through", step],
            message: "through names no attribute of the objects section",
          })
        })
      })
    })
  })
}
