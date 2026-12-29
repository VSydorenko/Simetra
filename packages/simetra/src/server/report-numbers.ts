import {
  measureClosure,
  periodDates,
  reportCellAttribute,
  reportFieldFixed,
  reportGroupKey,
  reportHeldFields,
  reportRef,
  reportStandardFieldOf,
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
import type { LevelsFold } from "./read-balance"
import {
  momentOf,
  reportSource,
  type DocumentMoments,
  type ReportAccess,
  type ReportMoments,
} from "./report-access"
import {
  componentsOf,
  isWithin,
  recorderColumns,
  turnoversOf,
  type ReportChain,
  type ReportCrossing,
  type ReportPart,
  type ResolvedReport,
} from "./report"

/**
 * Числа звіту (спека звітів §5.4 «Один оператор», §5.5): на перетин ланцюга рядків
 * і ланцюга колонок — один оператор плану груп, він рахує всі рівні, похідні показники й масштаби. T3 чисел не рахує, не
 * порівнює й не форматує: він лише знає, на якому рівні показник має зміст.
 */

/**
 * A pair of a row and a column, not ordered yet: a reference of its keys has no
 * presentation, `raw` holds the decoded key values by the key of the group
 * (`reportGroupKey`). An empty key is the total.
 */
export interface NumbersPair {
  row: ReportKeyPart[]
  col: ReportKeyPart[]
  /** The nodes the row and the column stand on; `[]` is the total. */
  at: { row: readonly number[]; col: readonly number[] }
  raw: ReadonlyMap<string, unknown>
  /**
   * Where the document of the pair stands in time, by the rule the balance runs
   * by; texts of any chains compare, byte by byte.
   */
  place?: string
  /** What the database counted, by the `id` of a measure. */
  values: Readonly<Record<string, string | null>>
}

/**
 * The cell of a measure where a node of rows meets a node of columns; `[]` is
 * the total. Without `values` the data has no such pair.
 */
export type ReportCellOf = (
  row: readonly number[],
  col: readonly number[],
  id: string,
  values: NumbersPair["values"] | undefined
) => ReportCell

type Measure = RuntimeReport["measures"][number]
type Aggregate = Extract<Measure, { column: string }>
type Derived = Exclude<Measure, Aggregate>
type Resource = RuntimeReport["sources"][number]["resources"][number]
type Balance = Extract<Resource, { balance: string }>
type SourceColumn = ReportCrossing["table"]["columns"][number]

type Measured = Pick<ReportPart, "measures">

const measureOf = ({ measures }: Measured, id: string): Measure =>
  measures.find((measure) => measure.id === id)!

/** Реквізит таблиці оборотів за колонкою. */
const nameOf = (resolved: ReportCrossing, column: string): string =>
  turnoversOf(resolved).table.columns.find((c) => c.column === column)!.name

/** Колонки ресурсу агрегата. */
const columnsOf = (
  { source }: ReportCrossing,
  { resource }: Aggregate
): Resource => source.resources.find((r) => r.resource === resource)!

/** Чи є агрегат залишком. */
const isBalance = ({ value }: Aggregate): boolean =>
  value === "opening" || value === "closing"

/** Реквізит, підсумок якого — оборот агрегата. */
function attributeOf(resolved: ReportCrossing, measure: Aggregate): string {
  const columns = columnsOf(resolved, measure)
  return nameOf(
    resolved,
    "turnover" in columns
      ? columns.turnover
      : columns[measure.value as "receipt" | "expense"]
  )
}

/** Колонки, з яких складається залишок: їх має лише регістр залишків. */
const balanceOf = (resolved: ReportCrossing, measure: Aggregate): Balance =>
  columnsOf(resolved, measure) as Balance

const resourceOf = ({ register }: ReportCrossing, { resource }: Aggregate) =>
  register.fields.find((field) => field.id === resource)!

/** Масштаб ресурсу; `undefined` — не оголошено. */
function resourceScale(
  resolved: ReportCrossing,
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
function derivedScale(resolved: ReportCrossing, measure: Derived): number {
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
  resolved: ReportCrossing,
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
  const { value } = measure
  const sum =
    value === "opening" || value === "closing"
      ? sumOf(balanceOf(resolved, measure).balance, value)
      : sumOf(attributeOf(resolved, measure))
  // Складник — `numeric` до операції: ділення цілих відкинуло б дріб.
  return { over: `${sum}::numeric` }
}

/** Вираз клітинки: одне округлення, зовні. */
function cellSql(
  resolved: ReportCrossing,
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

/** Показники рядка: показані й ті, що лише впорядковують чи відбирають. */
const measuresOf = ({ shown, acting }: ReportCrossing): string[] => [
  ...new Set([...shown, ...acting]),
]

const valuesOf =
  (resolved: ReportCrossing): GroupValues =>
  (sumOf, bind) =>
    measuresOf(resolved).map((id) => ({
      attribute: reportCellAttribute(id),
      sql: cellSql(resolved, id, sumOf, bind),
    }))

/**
 * Групи кожного початку ланцюга, від усього до жодного поля. Ріже за вузлами:
 * рядок має всі поля свого вузла або жодного.
 */
const startsOf = ({ levels }: ReportChain) =>
  Array.from({ length: levels.length + 1 }, (_, i) =>
    levels
      .slice(0, levels.length - i)
      .flat()
      .map(groupName)
  )

/** Рівні перетину: кожен початок рядків із кожним початком колонок. */
function levelsOf({ chains }: ReportCrossing): string[][] {
  const cols = startsOf(chains.col)
  return startsOf(chains.row).flatMap((row) =>
    cols.map((col) => [...row, ...col])
  )
}

/** Агрегати, з яких складаються `ids`, зокрема через формули. */
const aggregatesOf = (
  resolved: Measured,
  ids: readonly string[]
): Aggregate[] =>
  [
    ...measureClosure(ids, (id) => componentsOf(measureOf(resolved, id))),
  ].flatMap((id) => {
    const measure = measureOf(resolved, id)
    return "formula" in measure ? [] : [measure]
  })

/** Реквізити, які сумує оператор, кожен раз. */
const sumsOf = (resolved: ReportCrossing): string[] => [
  ...new Set(
    aggregatesOf(resolved, measuresOf(resolved)).flatMap((measure) => {
      if (!isBalance(measure)) return [attributeOf(resolved, measure)]
      const { receipt, expense } = balanceOf(resolved, measure)
      return [nameOf(resolved, receipt), nameOf(resolved, expense)]
    })
  ),
]

/** Реквізити документа в рядках за документом. */
const recorderOf = (
  resolved: ReportCrossing
): Pick<RegisterLevelsQuery, "recorder"> =>
  resolved.time?.periodicity === "recorder"
    ? { recorder: recorderColumns(resolved) }
    : {}

/** Згортання рядків джерела: усі ресурси регістра, а не лише показані. */
function foldOf(
  catalog: RuntimeCatalog,
  resolved: ReportCrossing,
  access: ReportAccess,
  closing: ReturnType<typeof reportSource>["closing"],
  documents: DocumentMoments
): LevelsFold {
  const { document, settings } = resolved
  const { resources } = resolved.source
  const name = (column: string) => nameOf(resolved, column)
  return {
    measures: resources.flatMap((r) =>
      "turnover" in r ? [name(r.turnover)] : [name(r.receipt), name(r.expense)]
    ),
    ...(closing === undefined
      ? {}
      : {
          balance: {
            resources: resources.flatMap((r) =>
              "turnover" in r
                ? []
                : [
                    {
                      balance: r.balance,
                      receipt: name(r.receipt),
                      expense: name(r.expense),
                    },
                  ]
            ),
            source: closing,
            dates: periodDates(settings.period, catalog.timezone, access.now),
            ...(resolved.sharesPeriods ? { sharesPeriods: true } : {}),
            ...(document === undefined
              ? {}
              : {
                  document: {
                    label: document.label,
                    id: document.id,
                    moment: momentOf(documents, document),
                  },
                }),
          },
        }),
  }
}

/** Чи складається показник із залишку. */
const hasBalance = (resolved: Measured, id: string): boolean =>
  aggregatesOf(resolved, [id]).some(isBalance)

/** Поля, без яких показник не має змісту: свої й кожного складника. */
const onlyByOf = (resolved: Measured, id: string): string[] =>
  aggregatesOf(resolved, [id]).flatMap(({ onlyBy }) => onlyBy ?? [])

/** Чи дає колонка в ключі посилання ({@link keyValueOf}). */
export const isReferenceColumn = (
  { source }: Pick<ReportCrossing, "source">,
  column: SourceColumn
): boolean =>
  column.pair !== undefined ||
  column.ref !== undefined ||
  column.column === source.scopeColumn

/** Цілі посилань ключа: метадані, а для зовнішнього кореня скоупу — `null`. */
function keyValueOf(
  catalog: RuntimeCatalog,
  { source, register }: ReportCrossing,
  column: SourceColumn,
  value: unknown,
  isHidden: boolean
): ReportKeyValue {
  if (isHidden) return { type: "noAccess" }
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

function pairOf(
  catalog: RuntimeCatalog,
  resolved: ReportCrossing,
  { level, key, sum, place, hidden = [] }: LevelGroup
): NumbersPair {
  const { groups, rowGroups, chains } = resolved
  // Рівень — початок переліку вузлів кожного боку, тож вузол каже перша група.
  const nodeOf = ({ node, levels }: ReportChain) =>
    node.slice(
      0,
      levels.filter(([first]) => level.includes(groupName(first!))).length
    )
  const side = (of: ReportCrossing["groups"]) =>
    of
      .filter((group) => level.includes(groupName(group)))
      .map((group): ReportKeyPart => ({
        field: group.field,
        ...(group.step === undefined ? {} : { step: group.step }),
        value: keyValueOf(
          catalog,
          resolved,
          resolved.columns.get(group.field)!,
          key[groupName(group)],
          hidden.includes(groupName(group))
        ),
      }))
  return {
    row: side(groups.slice(0, rowGroups)),
    col: side(groups.slice(rowGroups)),
    at: { row: nodeOf(chains.row), col: nodeOf(chains.col) },
    raw: new Map(
      groups
        .filter((group) => level.includes(groupName(group)))
        .map((group) => [reportGroupKey(group), key[groupName(group)]])
    ),
    ...(place === undefined ? {} : { place }),
    values: sum!,
  }
}

/** Клітинка місця: число бази або причина, з якої його немає. */
export function reportCellsOf(
  part: ReportPart,
  columns: ResolvedReport["columns"],
  // Документа, за яким звужено залишок, у відрізку немає.
  isDocumentAbsent: boolean
): ReportCellOf {
  const none: ReportCell = { missing: "none" }
  const notApplicable: ReportCell = { missing: "notApplicable" }
  /** Що стоїть замість числа: завжди (`always`) і там, де пари немає. */
  const missingOf = (
    row: readonly number[],
    col: readonly number[],
    id: string
  ): { always: boolean; absent: ReportCell } => {
    const places = [
      ...part.rows.nodes.map((one) => ({ ...one, at: row })),
      ...part.cols.nodes.map((one) => ({ ...one, at: col })),
    ]
    const above = places.filter(({ node, at }) => isWithin(at, node))
    const key = above.flatMap(({ groups }) => groups)
    const held = reportHeldFields([
      ...part.filters,
      ...above.flatMap(({ filters }) => filters),
    ])
    // Усі нащадки місця, а не ланцюг, що дав число: інакше клітинка залежала б
    // від порядку сусідів.
    const under = places
      .filter(({ node, at }) => node.length > at.length && isWithin(node, at))
      .flatMap(({ groups }) => groups)
    const standard = ({ field }: { field: string }) =>
      reportStandardFieldOf(field)
    // Рівень поза `onlyBy` старший за ділення на нуль (спека §5.2). Закріплене
    // відбором потрібне так само мало, як те, що є в ключі: число те саме, що в
    // клітинці його групи, інакше розшифровка клітинки була б без числа.
    const fixed = [...held, ...key.map(({ field }) => field)]
    if (!onlyByOf(part, id).every((f) => reportFieldFixed(columns, f, fixed)))
      return { always: true, absent: notApplicable }
    if (!hasBalance(part, id)) return { always: false, absent: none }
    // Залишок стоїть лише там, де рядки й колонки під ним складаються в нього.
    // Під документом є лише виміри, яких він торкнувся; за відбору документа
    // так само і під періодом: решта його залишку — без руху, а сітки там
    // немає. Тож і відсутня пара там залишку нуль не означає.
    const cut = key.some((group) => {
      const field = standard(group)
      return (
        field === "recorder" ||
        (part.document !== undefined && field === "period")
      )
    })
    const partial = cut && under.some((group) => standard(group) === undefined)
    return {
      always: isDocumentAbsent || partial,
      absent: cut ? notApplicable : none,
    }
  }
  // Правило одне на місце, а клітинок у ньому — тисячі.
  const known = new Map<string, ReturnType<typeof missingOf>>()
  return (row, col, id, values) => {
    const at = `${row.join(".")}/${col.join(".")}/${id}`
    let missing = known.get(at)
    if (missing === undefined)
      known.set(at, (missing = missingOf(row, col, id)))
    if (missing.always) return notApplicable
    if (values === undefined) return missing.absent
    const value = values[id]!
    // Агрегати не порожні, тож `NULL` дає лише нуль у дільнику.
    return value === null ? { missing: "undefined" } : { value }
  }
}

/**
 * Runs the one statement of a crossing in the caller's transaction, after the
 * judgment and the moments of the period. More pairs than `max` are a
 * `command.invalid` `too-many-groups` naming the rows of the part. The pairs
 * come without order.
 */
export async function reportNumbers(
  catalog: RuntimeCatalog,
  resolved: ReportCrossing,
  access: ReportAccess,
  moments: ReportMoments,
  documents: DocumentMoments,
  run: ReadStatementRunner,
  /** The place of the part in the settings and the pairs the statement may give. */
  { part, max }: { part: number; max: number }
): Promise<NumbersPair[] | { error: CommandError }> {
  const { closing, ...source } = reportSource(resolved, access, moments)
  const prepared = prepareRegisterLevels(catalog, {
    ...source,
    groupBy: resolved.groups.map(({ attribute, step, where }) => ({
      attribute,
      ...(step === undefined ? {} : { step }),
      ...(where === undefined ? {} : { where }),
    })),
    rowGroups: resolved.rowGroups,
    sum: sumsOf(resolved),
    levels: levelsOf(resolved),
    max,
    values: valuesOf(resolved),
    ...recorderOf(resolved),
    through: resolved.through,
    fold: foldOf(catalog, resolved, access, closing, documents),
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
        path: `settings.parts.${part}.rows`,
        pathKind: "structural",
        object: reportRef(resolved.report),
      } as CommandError,
    }
  }
  return groups.map((group) => pairOf(catalog, resolved, group))
}
