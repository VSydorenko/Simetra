import {
  REPORT_ROWS_MAX,
  measureClosure,
  type CatalogReportFormula,
  type CommandError,
  type MetadataRef,
  type ReportCell,
  type ReportKeyPart,
  type ReportKeyValue,
  type ReportResult,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeReport,
} from "simetra/model"
import { refOf } from "./errors"
import {
  executeLevels,
  prepareRegisterLevels,
  type GroupValues,
  type LevelGroup,
  type ReadStatementRunner,
} from "./read"
import {
  reportSource,
  type ReportAccess,
  type ReportMoments,
} from "./report-access"
import { componentsOf, reportRef, type ResolvedReport } from "./report"

/**
 * Числа звіту (спека звітів §5.4 «Один оператор», §5.5): один оператор плану
 * груп рахує всі рівні, похідні показники й масштаби. T3 чисел не рахує, не
 * порівнює й не форматує: він лише знає, на якому рівні показник має зміст.
 */

/**
 * What the numbers give to the result: rows without order, a reference of a
 * key with no presentation yet.
 */
export type ReportNumbers = Pick<ReportResult, "columns" | "rows">

type Measure = RuntimeReport["measures"][number]
type Aggregate = Extract<Measure, { column: string }>
type SourceColumn = ResolvedReport["table"]["columns"][number]

const measureOf = ({ measures }: ResolvedReport, id: string): Measure =>
  measures.find((measure) => measure.id === id)!

/** Реквізит функції джерела з підсумком агрегата. */
const attributeOf = ({ table }: ResolvedReport, { column }: Aggregate) =>
  table.columns.find((c) => c.column === column)!.name

const resourceOf = ({ register }: ResolvedReport, { resource }: Aggregate) =>
  register.fields.find((field) => field.id === resource)!

const greatest = (scales: readonly (number | undefined)[]) =>
  scales.reduce<number | undefined>(
    (max, scale) =>
      max === undefined || scale === undefined
        ? undefined
        : Math.max(max, scale),
    0
  )

/**
 * Масштаб показника; `undefined` — ресурс його не оголосив, і число лишається
 * таким, як порахувала база. Похідний без свого `scale` бере найбільший
 * масштаб складників і чисел формули (спека §5.2).
 */
function scaleOf(resolved: ResolvedReport, id: string): number | undefined {
  const measure = measureOf(resolved, id)
  if (!("formula" in measure)) {
    const { type, precision, scale } = resourceOf(resolved, measure)
    // `numeric(p)` без масштабу для Postgres — `numeric(p, 0)`.
    return type === "Numeric" && precision === undefined
      ? undefined
      : (scale ?? 0)
  }
  const scaleIn = (node: CatalogReportFormula): number | undefined => {
    switch (node.type) {
      case "number":
        return node.value.split(".")[1]?.length ?? 0
      case "name":
        return scaleOf(resolved, node.elementId)
      case "unary":
        return scaleIn(node.operand)
      case "binary":
        return greatest([scaleIn(node.left), scaleIn(node.right)])
    }
  }
  return measure.scale ?? scaleIn(measure.formula)
}

/** Знаки частки понад масштаб показника: база інакше лишає їх близько 16. */
const QUOTIENT_GUARD = 20

/**
 * Дріб: чисельник і знаменник, якого без ділення немає. Частка в Postgres —
 * уже округлена, тож ділення формули складають один дріб і ділять раз,
 * наприкінці: `(a / b) / (c / b)` на межі округлення інакше дав би не те
 * число (спека §5.2: проміжного округлення немає).
 */
interface Fraction {
  over: string
  under?: string
}

const times = (left: string, right: string | undefined) =>
  right === undefined ? left : `(${left} * ${right})`
const under = (left: string | undefined, right: string | undefined) => {
  const value = left === undefined ? right : times(left, right)
  return value === undefined ? {} : { under: value }
}

/**
 * Показник над агрегатами рядка, без округлення. Нуль у дільнику робить дріб
 * `NULL`, хоч де він стоїть: кожен дільник лишається множником дробу.
 */
function fractionOf(
  resolved: ResolvedReport,
  id: string,
  sumOf: Parameters<GroupValues>[0],
  bind: Parameters<GroupValues>[1]
): Fraction {
  const render = (node: CatalogReportFormula): Fraction => {
    switch (node.type) {
      case "number":
        return { over: bind(node.value, "numeric") }
      case "name":
        return fractionOf(resolved, node.elementId, sumOf, bind)
      case "unary": {
        const operand = render(node.operand)
        return { ...operand, over: `(- ${operand.over})` }
      }
      case "binary": {
        const left = render(node.left)
        const right = render(node.right)
        switch (node.op) {
          case "*":
            return {
              over: times(left.over, right.over),
              ...under(left.under, right.under),
            }
          case "/":
            return {
              over: times(left.over, right.under),
              ...under(left.under, `NULLIF(${right.over}, 0)`),
            }
          default:
            return {
              over: `(${times(left.over, right.under)} ${node.op} ${times(right.over, left.under)})`,
              ...under(left.under, right.under),
            }
        }
      }
    }
  }
  const measure = measureOf(resolved, id)
  // Складник — `numeric` до операції: ділення цілих відкинуло б дріб.
  return "formula" in measure
    ? render(measure.formula)
    : { over: `${sumOf(attributeOf(resolved, measure))}::numeric` }
}

/** Показник у відповіді бази: десятковий текст або `null`, за своїм `id`. */
const cellAttribute = (id: string): RuntimeAttribute => ({
  name: id,
  column: id,
  type: "Numeric",
  pgType: "numeric",
  castType: "numeric",
  required: false,
  insert: false,
  update: false,
})

/** Значення клітинок: одне округлення, зовні. */
const valuesOf =
  (resolved: ResolvedReport): GroupValues =>
  (sumOf, bind) =>
    resolved.settings.measures.map((id) => {
      const scale = scaleOf(resolved, id)
      const { over, under } = fractionOf(resolved, id, sumOf, bind)
      const digits = (scale ?? 0) + QUOTIENT_GUARD
      // Доданок-нуль лише подовжує дріб діленого: масштаб частки в Postgres
      // не менший за масштаб операндів.
      const value =
        under === undefined
          ? over
          : `(${over} + pg_catalog.round(0::numeric, ${digits})) / ${under}`
      return {
        attribute: cellAttribute(id),
        sql:
          scale === undefined ? value : `pg_catalog.round(${value}, ${scale})`,
      }
    })

/** Рівні блока рядків: початки переліку груп, від усіх до жодної. */
const levelsOf = (attributes: readonly string[]) =>
  Array.from({ length: attributes.length + 1 }, (_, i) =>
    attributes.slice(0, attributes.length - i)
  )

/** Агрегати показаних показників, кожен реквізит раз. */
function sumsOf(resolved: ResolvedReport): string[] {
  const needed = measureClosure(resolved.settings.measures, (id) =>
    componentsOf(measureOf(resolved, id))
  )
  return [
    ...new Set(
      [...needed].flatMap((id) => {
        const measure = measureOf(resolved, id)
        return "formula" in measure ? [] : [attributeOf(resolved, measure)]
      })
    ),
  ]
}

/** Поля, без яких показник не має змісту: свої й кожного складника. */
function onlyByOf(resolved: ResolvedReport, id: string): string[] {
  const closure = measureClosure([id], (of) =>
    componentsOf(measureOf(resolved, of))
  )
  return [...closure].flatMap((of) => {
    const measure = measureOf(resolved, of)
    return "formula" in measure ? [] : (measure.onlyBy ?? [])
  })
}

/** Цілі посилань ключа: метадані, а для зовнішнього кореня скоупу — `null`. */
function keyValueOf(
  catalog: RuntimeCatalog,
  { source, register }: ResolvedReport,
  column: SourceColumn,
  value: unknown
): ReportKeyValue {
  if (value === null) return { type: "empty" }
  const refTo = (ref: MetadataRef | null, id: unknown): ReportKeyValue => ({
    type: "ref",
    ref,
    id: String(id),
    presentation: null,
  })
  if (column.pair !== undefined) {
    const { type, id } = value as { type: string; id: string }
    const target = column.pair.targets.find(
      ({ object }) => `${object.kind}.${object.name}` === type
    )
    if (target === undefined)
      throw new Error("a pair target is not in the catalog")
    return refTo(target.object, id)
  }
  if (column.ref !== undefined) {
    const target = catalog.objects.find((o) => o.id === column.ref!.object)
    if (target === undefined)
      throw new Error("a reference target is not in the catalog")
    return refTo(refOf(target), value)
  }
  if (column.column === source.scopeColumn) {
    const root = catalog.objects.find(
      (o) =>
        o.scopeKindId === register.scopeKind && o.rights?.root !== undefined
    )
    return refTo(root === undefined ? null : refOf(root), value)
  }
  return {
    type: "value",
    // Ціле ключа — `number` чи `bigint`: текст, як і решта чисел результату.
    value: typeof value === "boolean" ? value : String(value),
  }
}

function rowOf(
  catalog: RuntimeCatalog,
  resolved: ResolvedReport,
  onlyBy: readonly (readonly string[])[],
  { level, key, sum }: LevelGroup
): ReportResult["rows"][number] {
  const groups = resolved.groups.filter((g) => level.includes(g.attribute))
  return {
    level: groups.length,
    key: groups.map(({ field, attribute }): ReportKeyPart => ({
      field,
      value: keyValueOf(
        catalog,
        resolved,
        resolved.table.columns.find((c) => c.name === attribute)!,
        key[attribute]
      ),
    })),
    cells: resolved.settings.measures.map((id, i): ReportCell => {
      // Рівень поза `onlyBy` старший за ділення на нуль (спека §5.2).
      if (!onlyBy[i]!.every((f) => groups.some((g) => g.field === f)))
        return { missing: "notApplicable" }
      const value = sum![id]!
      // Агрегати не порожні, тож `NULL` дає лише нуль у дільнику.
      return value === null ? { missing: "undefined" } : { value }
    }),
  }
}

/**
 * Runs the one statement of the report numbers in the caller's transaction,
 * after the judgment and the moments of the period. More rows than
 * `REPORT_ROWS_MAX` are a `command.invalid` `too-many-groups` naming the
 * report. The rows come without order.
 */
export async function reportNumbers(
  catalog: RuntimeCatalog,
  resolved: ResolvedReport,
  access: ReportAccess,
  moments: ReportMoments,
  run: ReadStatementRunner
): Promise<ReportNumbers | { error: CommandError }> {
  const attributes = resolved.groups.map((group) => group.attribute)
  const prepared = prepareRegisterLevels(catalog, {
    ...reportSource(resolved, access, moments),
    groupBy: attributes.map((attribute) => ({ attribute })),
    sum: sumsOf(resolved),
    levels: levelsOf(attributes),
    max: REPORT_ROWS_MAX,
    values: valuesOf(resolved),
  })
  // Поля, показники й відбори вже звірено з каталогом до бази.
  if ("error" in prepared) {
    throw new Error("the plan of the report numbers was refused")
  }
  const groups = await executeLevels(prepared.object, prepared.plan, run)
  if ("error" in groups) {
    // План груп називає регістр і `groupBy`, а людина складала звіт і його
    // рядки.
    return {
      error: {
        ...groups.error,
        path: "settings.rows",
        pathKind: "structural",
        object: reportRef(resolved.report),
      } as CommandError,
    }
  }
  const measures = resolved.settings.measures
  const onlyBy = measures.map((id) => onlyByOf(resolved, id))
  return {
    columns: measures.map((id) => ({ id, measure: id, path: [] })),
    rows: groups.map((group) => rowOf(catalog, resolved, onlyBy, group)),
  }
}
