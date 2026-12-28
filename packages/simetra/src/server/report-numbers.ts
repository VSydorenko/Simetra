import {
  REPORT_ROWS_MAX,
  measureClosure,
  periodDates,
  reportCellAttribute,
  reportGroupKey,
  reportHeldFields,
  reportRef,
  reportStandardFieldOf,
  standardElementId,
  type CatalogReportFormula,
  type CommandError,
  type MetadataRef,
  type ReportCell,
  type ReportKeyPart,
  type ReportKeyValue,
  type RuntimeCatalog,
  type RuntimeReport,
} from "simetra/model"
import { refOf } from "./errors"
import {
  executeLevels,
  groupName,
  prepareRegisterLevels,
  type GroupValues,
  type LevelGroup,
  type RegisterLevelsQuery,
  type ReadStatementRunner,
} from "./read"
import type { LevelsResource } from "./read-balance"
import {
  reportSource,
  type ReportAccess,
  type ReportMoments,
} from "./report-access"
import { componentsOf, type ResolvedReport } from "./report"

/**
 * Числа звіту (спека звітів §5.4 «Один оператор», §5.5): один оператор плану
 * груп рахує всі рівні, похідні показники й масштаби. T3 чисел не рахує, не
 * порівнює й не форматує: він лише знає, на якому рівні показник має зміст.
 */

/**
 * One row of the numbers, not ordered yet: a reference of its key has no
 * presentation, `raw` holds the decoded key values by the key of the group
 * (`reportGroupKey`), and `measures` the cell of every measure the report shows
 * or is ordered by.
 */
export interface NumbersRow {
  key: ReportKeyPart[]
  raw: ReadonlyMap<string, unknown>
  /**
   * Where the document of the row stands in time, computed by the same window
   * as the balance: the order of the rows is never judged a second time.
   */
  place?: number
  measures: ReadonlyMap<string, ReportCell>
}

type Measure = RuntimeReport["measures"][number]
type Aggregate = Extract<Measure, { column: string }>
type Derived = Exclude<Measure, Aggregate>
type Balance = Extract<Aggregate["time"], { opening: string }>
type SourceColumn = ResolvedReport["table"]["columns"][number]

const measureOf = ({ measures }: ResolvedReport, id: string): Measure =>
  measures.find((measure) => measure.id === id)!

/** Реквізит функції джерела з підсумком агрегата; без залишку в часі. */
const attributeOf = (
  { table, time }: ResolvedReport,
  measure: Aggregate
): string => {
  const from = time === undefined ? table : time.table
  const column =
    time !== undefined && "turnover" in measure.time
      ? measure.time.turnover
      : measure.column
  return from.columns.find((c) => c.column === column)!.name
}

/** З чого складається залишок звіту, порізаного часом. */
const balanceOf = (
  { time }: ResolvedReport,
  measure: Aggregate
): Balance | undefined =>
  time !== undefined && "opening" in measure.time ? measure.time : undefined

const resourceOf = ({ register }: ResolvedReport, { resource }: Aggregate) =>
  register.fields.find((field) => field.id === resource)!

/** Масштаб ресурсу; `undefined` — не оголошено. */
function resourceScale(
  resolved: ResolvedReport,
  measure: Aggregate
): number | undefined {
  const { type, precision, scale } = resourceOf(resolved, measure)
  // `numeric(p)` без масштабу для Postgres — `numeric(p, 0)`.
  return type === "Numeric" && precision === undefined
    ? undefined
    : (scale ?? 0)
}

/**
 * Масштаб похідного: свій або найбільший серед складників і чисел формули
 * (спека §5.2). Складника без масштабу тут немає: таку формулу без `scale`
 * відхиляє компілятор (`report.formula-scale`).
 */
function derivedScale(resolved: ResolvedReport, measure: Derived): number {
  const scaleIn = (node: CatalogReportFormula): number => {
    switch (node.type) {
      case "number":
        return node.value.split(".")[1]?.length ?? 0
      case "name": {
        const component = measureOf(resolved, node.elementId)
        return "formula" in component
          ? derivedScale(resolved, component)
          : resourceScale(resolved, component)!
      }
      case "unary":
        return scaleIn(node.operand)
      case "binary":
        return Math.max(scaleIn(node.left), scaleIn(node.right))
    }
  }
  return measure.scale ?? scaleIn(measure.formula)
}

/** Знаки частки понад масштаб показника: база інакше лишає їх близько 16. */
const QUOTIENT_GUARD = 20

// Нуль — того самого типу, що й складники: точного оператора `numeric` з цілим
// `pg_catalog` не має, тож узявся б підкладений у `public`.
const ZERO = "0::pg_catalog.numeric"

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
              ...under(left.under, `NULLIF(${right.over}, ${ZERO})`),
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
  if ("formula" in measure) return render(measure.formula)
  const balance = balanceOf(resolved, measure)
  const sum =
    balance === undefined
      ? sumOf(attributeOf(resolved, measure))
      : sumOf(balance.opening, measure.value as "opening" | "closing")
  // Складник — `numeric` до операції: ділення цілих відкинуло б дріб.
  return { over: `${sum}::numeric` }
}

/** Вираз клітинки: одне округлення, зовні. */
function cellSql(
  resolved: ResolvedReport,
  id: string,
  ...[sumOf, bind]: Parameters<GroupValues>
): string {
  const measure = measureOf(resolved, id)
  const { over, under } = fractionOf(resolved, id, sumOf, bind)
  if (!("formula" in measure)) {
    // Ресурс без оголошеного масштабу — число, як порахувала база.
    const scale = resourceScale(resolved, measure)
    return scale === undefined ? over : `pg_catalog.round(${over}, ${scale})`
  }
  const scale = derivedScale(resolved, measure)
  if (under === undefined) return `pg_catalog.round(${over}, ${scale})`
  // Доданок-нуль лише подовжує дріб діленого: масштаб частки в Postgres не
  // менший за масштаб операндів. Частка все ж округлена двічі — на цих знаках
  // і до `scale`: остання цифра хибна, коли точне значення ближче до половини,
  // ніж запас (відоме обмеження, спека звітів).
  const zero = `pg_catalog.round(${ZERO}, ${scale + QUOTIENT_GUARD})`
  return `pg_catalog.round((${over} + ${zero}) / ${under}, ${scale})`
}

/** Показники рядка: показані й ті, що лише впорядковують. */
function measuresOf({ settings, shown, measures }: ResolvedReport): string[] {
  const ordering = (settings.order ?? [])
    .map(({ by }) => by)
    .filter((by) => measures.some((measure) => measure.id === by))
  return [...new Set([...shown, ...ordering])]
}

const valuesOf =
  (resolved: ResolvedReport): GroupValues =>
  (sumOf, bind) =>
    measuresOf(resolved).map((id) => ({
      attribute: reportCellAttribute(id),
      sql: cellSql(resolved, id, sumOf, bind),
    }))

/** Рівні блока рядків: початки переліку груп, від усіх до жодної. */
const levelsOf = (attributes: readonly string[]) =>
  Array.from({ length: attributes.length + 1 }, (_, i) =>
    attributes.slice(0, attributes.length - i)
  )

/** Агрегати, з яких складаються `ids`, зокрема через формули. */
const aggregatesOf = (
  resolved: ResolvedReport,
  ids: readonly string[]
): Aggregate[] =>
  [
    ...measureClosure(ids, (id) => componentsOf(measureOf(resolved, id))),
  ].flatMap((id) => {
    const measure = measureOf(resolved, id)
    return "formula" in measure ? [] : [measure]
  })

/** Реквізити, які сумує оператор, кожен раз, і залишки, що наростають. */
function sumsOf(resolved: ResolvedReport): {
  sum: string[]
  resources: LevelsResource[]
} {
  const resources = new Map<string, LevelsResource>()
  const nameOf = (column: string) =>
    resolved.time!.table.columns.find((c) => c.column === column)!.name
  const sum = aggregatesOf(resolved, measuresOf(resolved)).flatMap(
    (measure) => {
      const balance = balanceOf(resolved, measure)
      if (balance === undefined) return [attributeOf(resolved, measure)]
      const { opening } = balance
      const receipt = nameOf(balance.receipt)
      const expense = nameOf(balance.expense)
      resources.set(opening, { opening, receipt, expense })
      return [receipt, expense]
    }
  )
  return { sum: [...new Set(sum)], resources: [...resources.values()] }
}

/** Чим звіт, порізаний часом, доповнює план груп. */
function timeOf(
  catalog: RuntimeCatalog,
  resolved: ResolvedReport,
  access: ReportAccess,
  resources: readonly LevelsResource[],
  opening: ReturnType<typeof reportSource>["opening"]
): Pick<RegisterLevelsQuery, "recorder" | "balance"> {
  const { time, balance, document, register, settings } = resolved
  if (time === undefined) return {}
  // За `id`: ім'я колонки міняє стиль імен проєкту.
  const column = (logicalName: string) => {
    const id = standardElementId(register.id, { logicalName })
    return time.table.columns.find((c) => c.id === id)!
  }
  return {
    ...(time.periodicity === "recorder"
      ? {
          recorder: {
            attribute: column("recorder").name,
            moment: column("recorderMoment").column,
          },
        }
      : {}),
    ...(balance
      ? {
          balance: {
            resources,
            ...(opening === undefined ? {} : { source: opening }),
            dates: periodDates(settings.period, catalog.timezone, access.now),
            ...(document === undefined
              ? {}
              : { document: { label: document.label, id: document.id } }),
          },
        }
      : {}),
  }
}

/** Чи складається показник із залишку. */
const hasBalance = (resolved: ResolvedReport, id: string): boolean =>
  aggregatesOf(resolved, [id]).some(
    ({ value }) => value === "opening" || value === "closing"
  )

/**
 * Поля, без яких показник не має змісту: свої й кожного складника. Поле,
 * закріплене відбором, не потрібне й у групі: число те саме, що в клітинці
 * його групи, інакше розшифровка клітинки була б без числа.
 */
function onlyByOf(
  resolved: ResolvedReport,
  id: string,
  held: ReadonlySet<string>
): string[] {
  return aggregatesOf(resolved, [id])
    .flatMap(({ onlyBy }) => onlyBy ?? [])
    .filter((field) => !held.has(field))
}

/** Чи дає колонка в ключі посилання ({@link keyValueOf}). */
export const isReferenceColumn = (
  { source }: ResolvedReport,
  column: SourceColumn
): boolean =>
  column.pair !== undefined ||
  column.ref !== undefined ||
  column.column === source.scopeColumn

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

/** Що рядок показує замість числа, хоч би що порахувала база. */
interface Missing {
  onlyBy: readonly string[]
  /** Показник складається із залишку. */
  balance: boolean
}

function rowOf(
  catalog: RuntimeCatalog,
  resolved: ResolvedReport,
  measures: ReadonlyMap<string, Missing>,
  // Документа, за яким звужено залишок, у відрізку немає.
  absent: boolean,
  { level, key, sum, place }: LevelGroup
): NumbersRow {
  // Рівень — початок переліку груп.
  const groups = resolved.groups.slice(0, level.length)
  const under = resolved.groups.slice(level.length)
  const standard = ({ field }: { field: string }) =>
    reportStandardFieldOf(field)
  // Залишок стоїть лише там, де рядки під ним складаються в нього. Під
  // документом є лише виміри, яких він торкнувся; за відбору документа так само
  // і під періодом: решта його залишку — рядки без руху, а сітки там немає.
  const held = resolved.document !== undefined
  const cut = groups.some((group) => {
    const field = standard(group)
    return field === "recorder" || (held && field === "period")
  })
  const partial = cut && under.some((group) => standard(group) === undefined)
  return {
    raw: new Map(groups.map((g) => [reportGroupKey(g), key[groupName(g)]])),
    key: groups.map((group): ReportKeyPart => ({
      field: group.field,
      ...(group.step === undefined ? {} : { step: group.step }),
      value: keyValueOf(
        catalog,
        resolved,
        resolved.columns.get(group.field)!,
        key[groupName(group)]
      ),
    })),
    ...(place === undefined ? {} : { place }),
    measures: new Map(
      [...measures].map(([id, { onlyBy, balance }]): [string, ReportCell] => {
        // Рівень поза `onlyBy` старший за ділення на нуль (спека §5.2).
        if (
          !onlyBy.every((f) => groups.some((g) => g.field === f)) ||
          (balance && (absent || partial))
        )
          return [id, { missing: "notApplicable" }]
        const value = sum![id]!
        // Агрегати не порожні, тож `NULL` дає лише нуль у дільнику.
        return [id, value === null ? { missing: "undefined" } : { value }]
      })
    ),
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
): Promise<NumbersRow[] | { error: CommandError }> {
  const { opening, ...source } = reportSource(resolved, access, moments)
  const { sum, resources } = sumsOf(resolved)
  const prepared = prepareRegisterLevels(catalog, {
    ...source,
    groupBy: resolved.groups.map(({ attribute, step }) => ({
      attribute,
      ...(step === undefined ? {} : { step }),
    })),
    sum,
    levels: levelsOf(resolved.groups.map(groupName)),
    max: REPORT_ROWS_MAX,
    values: valuesOf(resolved),
    ...timeOf(catalog, resolved, access, resources, opening),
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
        path: "settings.parts.0.rows",
        pathKind: "structural",
        object: reportRef(resolved.report),
      } as CommandError,
    }
  }
  const held = reportHeldFields(resolved.settings.filters)
  const measures = new Map(
    measuresOf(resolved).map((id) => [
      id,
      {
        onlyBy: onlyByOf(resolved, id, held),
        balance: hasBalance(resolved, id),
      },
    ])
  )
  const absent =
    resolved.balance &&
    resolved.document !== undefined &&
    groups.some(({ level, count }) => level.length === 0 && count === 0)
  return groups.map((group) =>
    rowOf(catalog, resolved, measures, absent, group)
  )
}
