import type { Node } from "libpg-query"
import {
  reparsedPrint,
  folderCheckName,
  platformTriggers,
  unitIdentity,
  withoutLocations,
  type FolderContract,
  type RegisterKeyContract,
  type SqlParser,
  fillCalls,
} from "simetra/compiler"
import {
  KIND_REGISTRY,
  quoteIdent,
  isObjectOrigin,
  type CatalogCheck,
  type CatalogColumn,
  type CatalogModel,
  type CatalogTable,
  type MetadataKind,
  type PhysicalSnapshot,
} from "simetra/model"
import type { EngineAction, EngineDiagnostic, EngineObjectRef } from "../engine"
import { createdByPlan } from "./carrier-backfill"
import { applyDiagnostic } from "./diagnostic"
import { ApplyDbError, type ApplyTransaction } from "./port"
import { addsRegisterPeriod } from "./register-keys"
import { BACKFILL_SETTINGS, withLocalSettings } from "./settings"
import {
  backfillAction,
  folderCheckSql,
  folderFillWhere,
  notNullColumns,
  notNullViolation,
  nullDatum,
  folderStructureRows,
  type FolderCheck,
  type FolderColumn,
  type FolderFillCount,
  type FolderStructureCheck,
  type NotNullCheck,
  type NotNullColumn,
  type NotNullCount,
  type PlanAction,
  type PlanStep,
  type DataTable,
} from "./steps"
import { tableKey } from "./table-key"
import { stringsOf } from "./type-guard"
import {
  type WriteTable,
  error,
  type DataWriter,
  isCatalog,
  functionName,
} from "./write-facts"
import { planChange } from "./step-subject"
import { withoutRowOperandCasts } from "./group-rules-trigger"

/**
 * Що план рахує на цілі перед кроком, що робить колонку `NOT NULL`
 * (платформна спека §6.2 п. 4, §6.6), — `NotNullCount` — чи ставить правило
 * групи довідника. Імена — ті, в яких діють дії двигуна.
 */
export type BackfillTarget = NotNullCheck | FolderFillCount | FolderCheck

const isFolderCheck = (t: BackfillTarget): t is FolderCheck =>
  t.count === "folderValues" ||
  t.count === "itemEmpty" ||
  t.count === "itemParent" ||
  t.count === "folderLines"

const isFolderFill = (t: BackfillTarget): t is FolderFillCount =>
  t.count === "itemNulls" || t.count === "folders"

/** Що план знає до підрахунку. */
export interface BackfillInput {
  actions: readonly EngineAction[]
  parse: SqlParser
  /** Модель, від якої двигун будував дії, — вихідний стан плану. */
  source: CatalogModel
  /** Модель бажаного стану (витяг бажаної тіні): default, generated, identity. */
  desired: CatalogModel
  /** Знімок компілятора бажаного стану: походження таблиць, default видів, копії носіїв. */
  physical: PhysicalSnapshot
  /** Об'єкти моделі: вид таблиці — за `origin.objectId`. */
  objects: readonly { id: string; kind: MetadataKind }[]
  /** Довідники з групами бажаної моделі (`CompiledModel.folders`). */
  folders: readonly FolderContract[]
  /** Регістри з унікальним ключем запису: чия колонка — період. */
  registers?: readonly RegisterKeyContract[]
  /**
   * Промоція цього плану: `tables` — `tableKey` таблиць одиниці,
   * `dataColumns` — `columnKey` колонок, які пишуть її кроки даних.
   */
  promotion?: {
    tables: ReadonlySet<string>
    dataColumns: ReadonlySet<string>
    /**
     * Порожнє в обов'язкових колонках цих таблиць і порушення правил групи
     * довідника називає звірка рядків (спека промоції §8.2): відмова плану
     * спинила б його на першій ваді, і одного списку не було б. Заповнення для
     * них однаково немає.
     */
    rowsJudged?: true
  }
}

/** Структурний ключ колонки, за правилом `tableKey`. */
export const columnKey = (schema: string, table: string, column: string) =>
  JSON.stringify([schema, table, column])

const qualified = (t: { schema: string; name: string }): string =>
  `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`

function statements(action: EngineAction, parse: SqlParser): Node[] {
  const result = parse(action.sql)
  // Нерозібрану дію план уже відхилив (`plan.unparsable-step`) до цього кроку
  if (!result.ok)
    throw new Error(`engine action does not parse: ${result.message}`)
  return result.statements.map((s) => s.stmt)
}

/** Двигун кваліфікує все; голе ім'я шукається в усіх схемах, як у `steps.ts`. */
const findTable = (
  model: CatalogModel,
  schema: string | undefined,
  name: string
): CatalogTable | undefined =>
  model.tables.find(
    (t) => t.name === name && (schema === undefined || t.schema === schema)
  )

/** Колонка, що стає `NOT NULL`, на наявній таблиці вихідного стану. */
interface Site {
  /** Позиція дії з `NOT NULL` у списку двигуна. */
  index: number
  table: CatalogTable
  target: NotNullCheck
}

/**
 * Колонки, що стають `NOT NULL` на наявній таблиці. `SET NOT NULL` не
 * рахується для колонки, якої немає в моделі вихідного стану, яку план
 * перестворює, яка вже `NOT NULL` чи яку пише крок даних промоції — її `NULL`
 * заповнює сам крок даних. `ADD COLUMN … NOT NULL` рахується й тоді, коли
 * план перестворює колонку (`DROP` + `ADD`): нова колонка однаково
 * отримує значення для кожного наявного рядка. Без значення — рахуються
 * рядки; генерована — рядки, де її вираз дає `NULL`; default чи identity
 * значення дають, тож не рахуються. Таблиця, яку план створює чи
 * перестворює, не рахується.
 */
function notNullSites(p: BackfillInput): Site[] {
  const created = createdByPlan(p.actions)
  const seen = new Set<string>()
  const out: Site[] = []
  p.actions.forEach((action, index) => {
    for (const at of notNullColumns(statements(action, p.parse))) {
      const table = findTable(p.source, at.schema, at.table)
      if (table === undefined) continue
      if (created.tables.has(tableKey(table.schema, table.name))) continue
      const key = columnKey(table.schema, table.name, at.column)
      if (seen.has(key)) continue
      const live = table.columns.find((c) => c.name === at.column)
      let count: NotNullCount
      if (at.via === "setNotNull") {
        if (live === undefined || live.notNull) continue
        if (created.columns.has(key)) continue
        if (p.promotion?.dataColumns.has(key) === true) continue
        count = { count: "nulls" }
      } else if (at.generated) {
        const expression = generatedOf(p.desired, table, at.column)
        // Вираз над колонкою, якої на цілі ще немає (її додає той самий план),
        // план не обчислить: таку колонку рахує лише сторож перед кроком,
        // коли попередні кроки вже виконано
        const reads = expressionColumns(expression, p.parse)
        if (
          reads === undefined ||
          reads.some(
            (c) =>
              !table.columns.some((t) => t.name === c) ||
              created.columns.has(columnKey(table.schema, table.name, c))
          )
        )
          continue
        count = { count: "expression", expression }
      } else if (at.filled) continue
      else count = { count: "rows" }
      seen.add(key)
      out.push({
        index,
        table,
        target: {
          table: { schema: table.schema, name: table.name },
          column: at.column,
          ...count,
        },
      })
    }
  })
  return out
}

/**
 * Вираз генерованої колонки бажаного стану: двигун додає її з тим самим
 * виразом. Немає — дефект конвеєра, а не стан споживача.
 */
function generatedOf(
  desired: CatalogModel,
  table: { schema: string; name: string },
  column: string
): string {
  const expression = findTable(desired, table.schema, table.name)?.columns.find(
    (c) => c.name === column
  )?.generated?.expression
  if (expression === undefined)
    throw new Error(
      `no desired generated expression for ${qualified(table)}.${quoteIdent(column)}`
    )
  return expression
}

/** Що план має порахувати на цілі до `planBackfills`. */
export function backfillTargets(p: BackfillInput): BackfillTarget[] {
  return [
    ...notNullSites(p).map((s) => s.target),
    ...folderSites(p).flatMap((s) => [
      ...s.fills,
      ...s.clears,
      ...s.checks.map((c) => c.check),
    ]),
    ...folderStructureTargets(p),
  ]
}

/** Один `CHECK` власного реквізиту довідника з групами на наявній таблиці. */
interface FolderSite {
  table: CatalogTable
  /** Ім'я обмеження: за ним — дія, перед якою стоять кроки. */
  constraint: string
  /** Порожні обов'язкові в елементів, які заповнить default. */
  fills: FolderFillCount[]
  /** Групи, яким default щойно доданої колонки не належить. */
  clears: FolderFillCount[]
  /**
   * Ті самі колонки, коли ознаку групи дає крок даних промоції (на плані її ще
   * немає) чи таблицю судить звірка групи: групи не рахуються, а крок ставиться
   * завжди.
   */
  uncounted: string[]
  checks: { check: FolderCheck; detail: FolderDetail }[]
}

/** Чому порушення є: від цього залежать кроки, які називає відмова. */
type FolderDetail =
  "notNull" | "nullable" | "added" | "promotion" | "promotionNotNull"

const producesConstraint = (
  action: Pick<EngineAction, "produced">,
  table: { schema: string; name: string },
  name: string
): boolean =>
  action.produced.some(
    (r) =>
      r.kind === "constraint" &&
      r.schema === table.schema &&
      r.table === table.name &&
      r.name === name
  )

/** Чи дія додає колонку разом зі значенням для наявних рядків. */
const addsFilled = (
  stmts: readonly Node[],
  table: { schema: string; name: string },
  column: string
): boolean =>
  stmts.some((stmt) =>
    (alterOf(stmt, table) ?? []).some((node) => {
      if (!("AlterTableCmd" in node)) return false
      const { subtype, def } = node.AlterTableCmd
      return (
        subtype === "AT_AddColumn" &&
        def !== undefined &&
        "ColumnDef" in def &&
        def.ColumnDef.colname === column &&
        (def.ColumnDef.raw_default !== undefined ||
          (def.ColumnDef.constraints ?? []).some(
            (c) =>
              "Constraint" in c && c.Constraint.contype === "CONSTR_DEFAULT"
          ))
      )
    })
  )

/**
 * Кожна дія, що ставить `CHECK` групи на наявну таблицю: що заповнити, що
 * зняти й що порахувати. Рядок рахується таким, яким його побачить
 * обмеження: порожнє значення елемента — уже з default, нова колонка — зі
 * своїм. Чого вихідний стан не показує — значення, яке запише крок даних
 * промоції, рядок із самих пробілів у колонці, чий тип план змінює, — план не
 * рахує: це робить сторож перед кроком (`withNotNullChecks`).
 */
function folderSites(p: BackfillInput): FolderSite[] {
  const created = createdByPlan(p.actions)
  return p.folders.flatMap((contract) => {
    const { table: at, folder } = contract
    const source = findTable(p.source, at.schema, at.name)
    if (
      source === undefined ||
      created.tables.has(tableKey(at.schema, at.name))
    )
      return []
    const liveOf = (name: string) =>
      created.columns.has(columnKey(at.schema, at.name, name))
        ? undefined
        : source.columns.find((c) => c.name === name)
    const written = (name: string) =>
      p.promotion?.dataColumns.has(columnKey(at.schema, at.name, name)) === true
    const wanted = findTable(p.desired, at.schema, at.name)
    const promoted =
      p.promotion?.tables.has(tableKey(at.schema, at.name)) === true
    const liveFolder = liveOf(folder)?.name
    // Крок таблиці групи стоїть завжди: від кількості груп змінився б зміст
    // плану, до якого прив'язана згода (спека промоції §8.3)
    const blind =
      written(folder) ||
      (promoted && p.promotion?.rowsJudged === true && liveFolder !== undefined)
    return contract.attributes.flatMap((attribute): FolderSite[] => {
      const placed = (check: string | undefined): check is string =>
        check !== undefined &&
        p.actions.some((a) => producesConstraint(a, at, check))
      const { check: folderRule, requiredCheck } = attribute
      const columns = attribute.columns.map((name) => ({
        name,
        live: liveOf(name),
        desired: wanted?.columns.find((c) => c.name === name),
        // Нова колонка, чий default дістають і наявні рядки
        filled:
          liveOf(name) === undefined &&
          p.actions.some((a) => addsFilled(statements(a, p.parse), at, name)),
      }))
      const isNew = columns.every((c) => c.live === undefined)
      const countable =
        !written(folder) &&
        columns.every(({ name, live }) => live === undefined || !written(name))
      // Порожнє видно за будь-якого типу, а вираз обмеження — лише за бажаного
      const sameType = columns.every(
        ({ live, desired }) => live === undefined || live.type === desired?.type
      )
      const folderColumn: FolderColumn =
        liveFolder === undefined
          ? { name: folder, value: "false" }
          : { name: folder, from: liveFolder }
      const typed = (value: string, type: string | undefined) =>
        type === undefined ? value : `(${value})::${type}`
      const sites: FolderSite[] = []
      if (placed(folderRule)) {
        const uncounted = columns.flatMap(({ name, filled }) =>
          filled && blind ? [name] : []
        )
        const clears = columns.flatMap(({ name, filled }) =>
          filled && liveFolder !== undefined && !blind
            ? [
                {
                  table: at,
                  column: name,
                  count: "folders" as const,
                  folder: liveFolder,
                },
              ]
            : []
        )
        const checks: FolderSite["checks"] = []
        if (countable && liveFolder !== undefined && !isNew)
          checks.push({
            check: folderCheck("folderValues", contract, attribute, {
              columns: [
                folderColumn,
                ...columns.map(({ name, live, desired }): FolderColumn =>
                  live === undefined
                    ? // Default нової колонки групи втрачають до обмеження
                      { name, value: typed("NULL", desired?.type) }
                    : { name, from: name }
                ),
              ],
              expression: checkExpression(wanted, folderRule),
            }),
            detail: columns.some((c) => c.live?.notNull === true)
              ? promoted
                ? "promotionNotNull"
                : "notNull"
              : promoted
                ? "promotion"
                : "nullable",
          })
        sites.push({
          table: source,
          constraint: folderRule,
          fills: [],
          clears,
          uncounted,
          checks,
        })
      }
      if (placed(requiredCheck)) {
        // Прийняту таблицю звіряє доказ збереження, тож план її не заповнює
        const fills = columns.flatMap(({ name, live, desired }) =>
          !promoted && live !== undefined && fillable(desired)
            ? [
                {
                  table: at,
                  column: name,
                  count: "itemNulls" as const,
                  folder: liveFolder,
                },
              ]
            : []
        )
        const filledHere = (name: string) =>
          fills.some((f) => f.column === name)
        const judged = sameType
          ? columns
          : columns.filter((c) => !c.filled && !filledHere(c.name))
        const checks: FolderSite["checks"] = []
        if (countable && judged.length > 0)
          checks.push({
            check: folderCheck("itemEmpty", contract, attribute, {
              columns: [
                folderColumn,
                ...judged.map(
                  ({ name, live, desired, filled }): FolderColumn => {
                    if (live === undefined)
                      return {
                        name,
                        value: typed(
                          (filled ? desired?.default : undefined) ?? "NULL",
                          desired?.type
                        ),
                      }
                    return filledHere(name)
                      ? {
                          name,
                          from: name,
                          value: typed(desired!.default!, desired!.type),
                        }
                      : { name, from: name }
                  }
                ),
              ],
              expression: sameType
                ? checkExpression(wanted, requiredCheck)
                : judged
                    .map((c) => `${quoteIdent(c.name)} IS NOT NULL`)
                    .join(" AND "),
            }),
            detail: promoted ? "promotion" : isNew ? "added" : "nullable",
          })
        sites.push({
          table: source,
          constraint: requiredCheck,
          fills,
          clears: [],
          uncounted: [],
          checks,
        })
      }
      return sites
    })
  })
}

/**
 * Чи план знімає з колонки правило групи: довідник перестає мати групи. Доти
 * воно діє на базі, тож заповнити колонку в групах наперед не можна.
 */
const dropsFolderRule = (
  p: BackfillInput,
  table: CatalogTable,
  column: string
): boolean =>
  table.checks.some(
    (check) =>
      table.columns.some(
        (c) => folderCheckName(table.name, c.name) === check.name
      ) &&
      mentions(check.expression, column, p.parse) &&
      p.actions.some((a) =>
        a.destroyed.some(
          (r) =>
            r.kind === "constraint" &&
            r.schema === table.schema &&
            r.table === table.name &&
            r.name === check.name
        )
      )
  )

/** Чи колонка має default, яким план заповнює порожнє. */
const fillable = (
  column: CatalogColumn | undefined
): column is CatalogColumn & { default: string } =>
  column?.default !== undefined &&
  column.generated === undefined &&
  column.identity === undefined

/** Вираз обмеження бажаного стану; немає — дефект конвеєра. */
function checkExpression(
  table: CatalogTable | undefined,
  name: string
): string {
  const expression = table?.checks.find((c) => c.name === name)?.expression
  if (expression === undefined)
    throw new Error(`no desired expression for check ${name}`)
  return expression
}

/** Порушення `CHECK` реквізиту в груп чи в елементів. */
const folderCheck = (
  count: "folderValues" | "itemEmpty",
  contract: FolderContract,
  attribute: FolderContract["attributes"][number],
  row: { columns: FolderColumn[]; expression: string }
): FolderCheck => ({
  table: contract.table,
  column: attribute.columns.join(", "),
  key: contract.key,
  count,
  columns: row.columns,
  where: `${count === "itemEmpty" ? "NOT " : ""}${quoteIdent(contract.folder)} AND (${row.expression}) IS FALSE`,
})

/** Правило, яке тримає тригер, і порушення, яких він у наявних рядків не судить. */
interface FolderStructure {
  check: FolderStructureCheck
  /** Таблиця й імена запобіжника: за ними — крок, що його ставить. */
  table: { schema: string; name: string }
  guard: FolderContract["guard"]
}

/**
 * Правила, які тримають тригери: батько — елемент, рядок ТЧ належить групі.
 * `has` — чи є колонка в стані, над яким рахують: жива ціль до плану чи
 * бажаний каталог після кроку. Чого в ньому немає, те порушень не має; без
 * колонки «це група» кожен батько — елемент.
 */
export function folderStructure(
  contract: FolderContract,
  has: (table: { schema: string; name: string }, column: string) => boolean
): FolderStructure[] {
  const { table, key, parent, guard } = contract
  const folder = has(table, contract.folder) ? contract.folder : undefined
  const owner = { table, key, ...(folder === undefined ? {} : { folder }) }
  return [
    ...(has(table, parent)
      ? [
          {
            table,
            guard,
            check: {
              table,
              column: parent,
              key,
              count: "itemParent" as const,
              owner,
            },
          },
        ]
      : []),
    ...contract.sections
      .filter((s) => folder !== undefined && has(s.table, s.parent))
      .map((s) => ({
        table: s.table,
        guard: s.guard,
        check: {
          table: s.table,
          column: s.parent,
          // Відмова називає групи, а не рядки ТЧ
          key: s.parent,
          count: "folderLines" as const,
          owner,
        },
      })),
  ]
}

/** Чи дія ставить запобіжник: його функцію чи один із тригерів. */
const placesGuard = (
  action: Pick<EngineAction, "produced">,
  { table, guard }: Pick<FolderStructure, "table" | "guard">
): boolean =>
  action.produced.some(
    (r) =>
      (r.kind === "trigger" &&
        r.schema === table.schema &&
        r.table === table.name &&
        (r.name === guard.insert || r.name === guard.update)) ||
      (r.kind === "function" &&
        r.schema === guard.fn.schema &&
        r.name === guard.fn.name)
  )

/**
 * Порушення, які план рахує на живій цілі для кожного запобіжника, що його він
 * ставить: сам тригер наявних рядків не судить. Значення, яке запише крок
 * даних промоції, план не бачить — його рахує сторож після кроку
 * (`withNotNullChecks`).
 */
function folderStructureTargets(p: BackfillInput): FolderCheck[] {
  const created = createdByPlan(p.actions)
  const known = (at: { schema: string; name: string }, column: string) =>
    !created.columns.has(columnKey(at.schema, at.name, column)) &&
    findTable(p.source, at.schema, at.name)?.columns.some(
      (c) => c.name === column
    ) === true
  const written = (at: { schema: string; name: string }, column: string) =>
    p.promotion?.dataColumns.has(columnKey(at.schema, at.name, column)) === true
  return p.folders
    .filter((f) => !created.tables.has(tableKey(f.table.schema, f.table.name)))
    .flatMap((f) => folderStructure(f, known).map((s) => ({ ...s, main: f })))
    .filter(
      (s) =>
        p.actions.some((a) => placesGuard(a, s)) &&
        !written(s.check.table, s.check.column) &&
        !written(s.main.table, s.main.folder)
    )
    .map((s) => s.check)
}

const FOLDER_CODES = {
  folderValues: "plan.folder-values",
  itemEmpty: "plan.folder-item-empty",
  itemParent: "plan.folder-item-parent",
  folderLines: "plan.folder-lines",
} as const satisfies Record<FolderCheck["count"], string>

/**
 * Відмова плану за порушенням правила групи: таблиця, реквізит, кількість,
 * ключі перших рядків і кроки по порядку. Імена — імена цілі, бо кроки
 * виконують на ній.
 */
function folderRefusal(
  check: FolderCheck,
  found: { rows: number; keys: readonly string[] },
  detail?: FolderDetail
): EngineDiagnostic {
  const structure = "owner" in check
  const folder = structure ? check.owner.folder : check.columns[0]?.from
  const columns = structure
    ? [check.column]
    : check.columns.slice(1).map((c) => c.from ?? c.name)
  return applyDiagnostic(FOLDER_CODES[check.count], "error", {
    table: qualified(check.table),
    column: columns.map(quoteIdent).join(", "),
    rows: found.rows,
    keys: found.keys.join(", "),
    ...(folder === undefined ? {} : { folder: quoteIdent(folder) }),
    ...(detail === undefined ? {} : { detail }),
    ...(structure ? { show: folderStructureRows(check) } : {}),
    ...(detail === "promotionNotNull"
      ? {
          expression: columns
            .map(
              (c) =>
                `CASE WHEN ${quoteIdent(folder!)} THEN NULL ELSE ${quoteIdent(c)} END`
            )
            .join("; "),
        }
      : {}),
    ...(check.count === "folderValues"
      ? {
          show: `SELECT ${[check.key, ...columns].map(quoteIdent).join(", ")} FROM ${qualified(check.table)} WHERE ${quoteIdent(folder!)}`,
          clear: `UPDATE ${qualified(check.table)} SET ${columns
            .map((c) => `${quoteIdent(c)} = NULL`)
            .join(", ")} WHERE ${quoteIdent(folder!)}`,
        }
      : {}),
  })
}

/** Чи оператор — `ALTER TABLE` цієї таблиці. */
function alterOf(
  stmt: Node,
  table: { schema: string; name: string }
): readonly Node[] | undefined {
  if (!("AlterTableStmt" in stmt)) return undefined
  const { relation, cmds, objtype } = stmt.AlterTableStmt
  if (objtype !== "OBJECT_TABLE" || relation?.relname !== table.name)
    return undefined
  if (relation.schemaname !== undefined && relation.schemaname !== table.schema)
    return undefined
  return cmds ?? []
}

/** Імена колонок, які додають оператори `ALTER TABLE … ADD COLUMN`. */
function addedColumns(stmts: readonly Node[]): string[] {
  return stmts.flatMap((stmt) =>
    "AlterTableStmt" in stmt
      ? (stmt.AlterTableStmt.cmds ?? []).flatMap((node) => {
          if (!("AlterTableCmd" in node)) return []
          const { subtype, def } = node.AlterTableCmd
          return subtype === "AT_AddColumn" &&
            def !== undefined &&
            "ColumnDef" in def &&
            def.ColumnDef.colname !== undefined
            ? [def.ColumnDef.colname]
            : []
        })
      : []
  )
}

/** Підкоманди `ALTER TABLE` дії над колонкою. */
function columnCmds(
  stmts: readonly Node[],
  table: { schema: string; name: string },
  column: string
): { subtype: string; set: boolean }[] {
  return stmts.flatMap((stmt) =>
    (alterOf(stmt, table) ?? []).flatMap((node) => {
      if (!("AlterTableCmd" in node)) return []
      const { subtype, name, def } = node.AlterTableCmd
      const added =
        subtype === "AT_AddColumn" &&
        def !== undefined &&
        "ColumnDef" in def &&
        def.ColumnDef.colname === column
      return name === column || added
        ? [{ subtype: subtype ?? "", set: def !== undefined }]
        : []
    })
  )
}

/** Чи дія змінює default колонки (`SET DEFAULT` чи `DROP DEFAULT`). */
const changesDefault = (cmds: readonly { subtype: string }[]): boolean =>
  cmds.some((c) => c.subtype === "AT_ColumnDefault")

/**
 * Чи дія чіпає колонку: підкоманда `ALTER TABLE` над нею чи структурна
 * ідентичність колонки серед створених, знятих чи вжитих об'єктів.
 */
function touches(
  action: EngineAction,
  stmts: readonly Node[],
  table: { schema: string; name: string },
  column: string
): boolean {
  if (columnCmds(stmts, table, column).length > 0) return true
  return [...action.produced, ...action.destroyed, ...action.consumed].some(
    (ref) =>
      ref.kind === "column" &&
      ref.schema === table.schema &&
      ref.table === table.name &&
      ref.name === column
  )
}

/** Колонка, яку план заповнює. */
interface Fill {
  table: { schema: string; name: string }
  column: string
  /** `CHECK` групи, перед яким стоїть заповнення; немає — `SET NOT NULL`. */
  constraint?: string
}

/** Чи дія робить колонку обов'язковою: перед нею й стоїть заповнення. */
const requires = (
  action: EngineAction,
  stmts: readonly Node[],
  fill: Fill
): boolean =>
  fill.constraint === undefined
    ? isSetNotNull(stmts, fill)
    : producesConstraint(action, fill.table, fill.constraint)

const isSetNotNull = (stmts: readonly Node[], fill: Fill): boolean =>
  notNullColumns(stmts).some(
    (n: NotNullColumn) =>
      n.via === "setNotNull" &&
      n.column === fill.column &&
      n.table === fill.table.name &&
      (n.schema === undefined || n.schema === fill.table.schema)
  )

/**
 * Перестановка пари дій однієї колонки (платформна спека §6.6): двигун
 * ставить `SET DEFAULT` після `SET NOT NULL`, а заповнення мусить бачити
 * бажаний default. Дія `SET DEFAULT` переходить безпосередньо перед
 * `SET NOT NULL`, лише коли вона нічого іншого не робить, сама дія
 * `NOT NULL` іншого над колонкою не робить, між ними немає жодної дії над
 * колонкою (насамперед зміни типу: default типізований) і жодна з них не
 * створює того, що вживає `SET DEFAULT`. Інакше порядок лишається, і
 * перевірка порядку відмовляє.
 */
export function defaultsBeforeNotNull(
  actions: readonly EngineAction[],
  fills: readonly Fill[],
  parse: SqlParser
): EngineAction[] {
  const out = [...actions]
  for (const fill of fills) {
    const parsed = out.map((a) => statements(a, parse))
    const n = parsed.findIndex((stmts, i) => requires(out[i]!, stmts, fill))
    if (n < 0) continue
    const d = parsed.findIndex(
      (stmts, i) =>
        i > n && changesDefault(columnCmds(stmts, fill.table, fill.column))
    )
    if (d < 0) continue
    const own = columnCmds(parsed[n]!, fill.table, fill.column)
    const moved = parsed[d]!
    const pure =
      moved.length > 0 &&
      moved.every((stmt) => {
        const cmds = alterOf(stmt, fill.table)
        return (
          cmds !== undefined &&
          cmds.length > 0 &&
          cmds.every(
            (node) =>
              "AlterTableCmd" in node &&
              node.AlterTableCmd.subtype === "AT_ColumnDefault" &&
              node.AlterTableCmd.name === fill.column &&
              node.AlterTableCmd.def !== undefined
          )
        )
      })
    const between = out.slice(n + 1, d)
    const needs = new Set(out[d]!.consumes)
    const clear =
      own.every((c) => c.subtype === "AT_SetNotNull") &&
      between.every(
        (a, i) =>
          !touches(a, parsed[n + 1 + i]!, fill.table, fill.column) &&
          !a.produces.some((id) => needs.has(id))
      )
    if (!pure || !clear) continue
    const [setDefault] = out.splice(d, 1)
    out.splice(n, 0, setDefault!)
  }
  return out
}

/** Один оператор дії — `CREATE TRIGGER`, інакше `undefined`. */
function createdTrigger(
  sql: string,
  parse: SqlParser
): { isconstraint?: boolean; replace?: boolean } | undefined {
  const result = parse(sql)
  if (!result.ok || result.statements.length !== 1) return undefined
  const stmt = result.statements[0]!.stmt
  return "CreateTrigStmt" in stmt ? stmt.CreateTrigStmt : undefined
}

/** Один оператор дії — `DROP TRIGGER` рівно одного тригера. */
function dropsOneTrigger(sql: string, parse: SqlParser): boolean {
  const result = parse(sql)
  if (!result.ok || result.statements.length !== 1) return false
  const stmt = result.statements[0]!.stmt
  return (
    "DropStmt" in stmt &&
    stmt.DropStmt.removeType === "OBJECT_TRIGGER" &&
    (stmt.DropStmt.objects ?? []).length === 1
  )
}

const sameTrigger = (a: EngineObjectRef, b: EngineObjectRef): boolean =>
  a.kind === "trigger" &&
  b.kind === "trigger" &&
  a.schema === b.schema &&
  a.table === b.table &&
  a.name === b.name

/**
 * Pairs of engine actions `DROP TRIGGER` + `CREATE TRIGGER` of the same
 * trigger (name and table) become one `CREATE OR REPLACE TRIGGER` action at
 * the place of the create: it produces the trigger and destroys nothing.
 *
 * Чому: pg-delta міняє визначення тригера лише заміною (`def: "replace"`), а
 * `DROP TRIGGER` вимагає власника таблиці. На чужій таблиці (таблиця
 * ідентичності профілю `postgres`) роль застосування має лише `TRIGGER`,
 * якого `CREATE OR REPLACE TRIGGER` досить. Пара лишається як є, коли
 * злиття могло б змінити наслідок: тригер обмеження (живий чи бажаний —
 * `OR REPLACE` для нього Postgres не приймає); межа коміту чи
 * нетранзакційна дія між ними (інша фаза); дія між ними щось знімає (старий
 * тригер міг його тримати) чи чіпає таблицю тригера (зміну колонки, яку
 * читає визначення, живий тригер заборонив би).
 */
export function triggerReplacements(
  actions: readonly EngineAction[],
  source: CatalogModel,
  parse: SqlParser
): EngineAction[] {
  const out = [...actions]
  for (let c = 0; c < out.length; c++) {
    const create = out[c]!
    const created = createdTrigger(create.sql, parse)
    const [ref] = create.produced
    if (
      created === undefined ||
      created.isconstraint === true ||
      created.replace === true ||
      create.produced.length !== 1 ||
      ref?.kind !== "trigger" ||
      ref.table === undefined ||
      create.destroys.length > 0
    )
      continue
    const d = out.findIndex(
      (a, i) =>
        i < c &&
        a.destroyed.length === 1 &&
        a.destroys.length === 1 &&
        a.produces.length === 0 &&
        sameTrigger(a.destroyed[0]!, ref) &&
        dropsOneTrigger(a.sql, parse)
    )
    if (d < 0) continue
    // Посилання двигуна — сирі імена каталогу, ідентичність одиниці — у мові
    // одиниць (ім'я, що потребує лапок, у лапках)
    const identity = triggerIdentity(
      { schema: ref.schema, name: ref.table },
      ref.name
    )
    const live = source.units.find(
      (u) => u.class === "trigger" && u.identity === identity
    )
    // Живого визначення немає — злиття не довести, пара лишається
    const liveTrigger =
      live === undefined ? undefined : createdTrigger(live.sql, parse)
    if (liveTrigger === undefined || liveTrigger.isconstraint === true) continue
    const span = out.slice(d, c + 1)
    const between = out.slice(d + 1, c)
    const onTable = (r: EngineObjectRef): boolean =>
      r.schema === ref.schema &&
      (r.table === ref.table || (r.kind === "table" && r.name === ref.table))
    const samePhase =
      span.every((a) => a.transactionality === "transactional") &&
      span.every((a) => !a.newSegmentBefore)
    const clear = between.every(
      (a) =>
        a.destroys.length === 0 &&
        ![...a.produced, ...a.destroyed, ...a.consumed].some(onTable) &&
        !a.lockedTables.some(
          (t) => t.schema === ref.schema && t.name === ref.table
        )
    )
    if (!samePhase || !clear) continue
    const sql = create.sql.replace(
      /^(\s*)CREATE\s+TRIGGER\b/i,
      "$1CREATE OR REPLACE TRIGGER"
    )
    if (createdTrigger(sql, parse)?.replace !== true)
      throw new Error(`internal: not a CREATE OR REPLACE TRIGGER: ${sql}`)
    out[c] = { ...create, sql, destroys: [], destroyed: [] }
    out.splice(d, 1)
    c--
  }
  return out
}

/**
 * Чи default бажаної колонки діє на момент кроку заповнення: кожна
 * зміна default колонки стоїть до дії `SET NOT NULL`, і остання з них його
 * ставить, а не знімає; без таких змін живий default дорівнює бажаному.
 */
function defaultInPlace(
  parsed: readonly Node[][],
  n: number,
  fill: Fill,
  live: CatalogColumn,
  desired: string
): boolean {
  const changes = parsed.flatMap((stmts, i) =>
    columnCmds(stmts, fill.table, fill.column)
      .filter((c) => c.subtype === "AT_ColumnDefault")
      .map((c) => ({ i, set: c.set }))
  )
  if (changes.some((c) => c.i >= n)) return false
  const last = changes.at(-1)
  return last === undefined ? live.default === desired : last.set
}

/** `gen_random_uuid()` — default `newUuid`: кожен рядок отримує своє значення. */
function isNewUuid(expression: string, parse: SqlParser): boolean {
  const result = parse(`SELECT ${expression}`)
  if (!result.ok) return false
  const stmt = result.statements[0]?.stmt
  if (stmt === undefined || !("SelectStmt" in stmt)) return false
  const targets = stmt.SelectStmt.targetList ?? []
  const value =
    targets.length === 1 && "ResTarget" in targets[0]!
      ? targets[0].ResTarget.val
      : undefined
  if (value === undefined || !("FuncCall" in value)) return false
  const names = (value.FuncCall.funcname ?? []).flatMap((n) =>
    "String" in n && n.String.sval !== undefined ? [n.String.sval] : []
  )
  return (
    (value.FuncCall.args ?? []).length === 0 &&
    names.at(-1) === "gen_random_uuid" &&
    (names.length === 1 || names[0] === "pg_catalog")
  )
}

/** Імена колонок усіх `ColumnRef` дерева: останнє поле посилання. */
function columnRefs(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) for (const n of node) columnRefs(n, out)
  else if (node !== null && typeof node === "object") {
    if ("ColumnRef" in node) {
      const name = stringsOf(
        (node as { ColumnRef: { fields?: Node[] } }).ColumnRef.fields
      ).at(-1)
      if (name !== undefined) out.push(name)
    }
    for (const v of Object.values(node)) columnRefs(v, out)
  }
  return out
}

/**
 * Колонки, які читає вираз (`undefined` — не розбирається): з дерева
 * розбору, а не з тексту.
 */
export function expressionColumns(
  expression: string,
  parse: SqlParser
): string[] | undefined {
  const result = parse(`SELECT ${expression}`)
  return result.ok ? columnRefs(result.statements) : undefined
}

/**
 * Чи вираз моделі (ключ чи предикат індексу) посилається на колонку — з
 * дерева розбору, а не з тексту. Нерозбірний вираз вважається таким, що
 * посилається: відмова плану краща за `23505` на кроці.
 */
function mentions(expression: string, column: string, parse: SqlParser) {
  const result = parse(`SELECT ${expression}`)
  return !result.ok || columnRefs(result.statements).includes(column)
}

/**
 * Чи колонку покриває унікальний ключ чи унікальний індекс таблиці: простий
 * ключ, вираз ключа над колонкою (`lower(c)`) чи предикат індексу, що на неї
 * посилається, — заповнення змінює і значення ключа, і те, які рядки
 * індекс охоплює.
 */
const isUnique = (
  table: CatalogTable | undefined,
  column: string,
  parse: SqlParser
): boolean =>
  table !== undefined &&
  // Первинний ключ — окреме поле каталогу, не елемент `uniques`
  (table.primaryKey?.columns.includes(column) === true ||
    table.uniques.some((u) => u.columns.includes(column)) ||
    table.indexes.some(
      (i) =>
        i.unique &&
        (i.keys.some((k) =>
          "column" in k
            ? k.column === column
            : mentions(k.expression, column, parse)
        ) ||
          (i.where !== undefined && mentions(i.where, column, parse)))
    ))

/**
 * Копія носія прав, що читає колонку (межа заповнення, спека промоції §4):
 * скопійована колонка-джерело чи колонка зв'язку `through`.
 */
function carrierReader(
  physical: PhysicalSnapshot,
  fill: Fill
): string | undefined {
  for (const t of physical.tables)
    for (const c of t.columns) {
      const copy = c.origin.copyOf
      if (copy === undefined) continue
      const source =
        copy.table.schema === fill.table.schema &&
        copy.table.name === fill.table.name &&
        copy.column === fill.column
      const through =
        t.schema === fill.table.schema &&
        t.name === fill.table.name &&
        copy.through === fill.column
      if (source || through) return `${qualified(t)}.${quoteIdent(c.name)}`
    }
  return undefined
}

/**
 * Default як дерево без приведень сталих і з одним записом значення сталої
 * (`undefined` — не розбирається). Знімок компілятора пише `''`, а каталог —
 * `''::text`; `-1` каталог друкує як `'-1'::integer`. Приведення сталої
 * знімається, бо обидва default належать одній колонці: тип сталої дає
 * тип колонки. Решта дерева — як є, тож інший вираз лишається іншим.
 */
function defaultTree(expression: string, parse: SqlParser): string | undefined {
  const result = parse(`SELECT ${expression}`)
  if (!result.ok || result.statements.length !== 1) return undefined
  const constant = (c: Record<string, unknown>): unknown => {
    if (c.isnull === true) return { null: true }
    const ival = c.ival as { ival?: number } | undefined
    if (ival !== undefined) return { value: String(ival.ival ?? 0) }
    const fval = c.fval as { fval?: string } | undefined
    if (fval !== undefined) return { value: fval.fval ?? "" }
    const sval = c.sval as { sval?: string } | undefined
    if (sval !== undefined) return { value: sval.sval ?? "" }
    const boolval = c.boolval as { boolval?: boolean } | undefined
    if (boolval !== undefined)
      return { value: String(boolval.boolval ?? false) }
    return c
  }
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip)
    if (node === null || typeof node !== "object") return node
    const n = node as Record<string, unknown>
    const cast = n.TypeCast as { arg?: Record<string, unknown> } | undefined
    if (cast?.arg !== undefined && "A_Const" in cast.arg) return strip(cast.arg)
    if ("A_Const" in n)
      return { A_Const: constant(n.A_Const as Record<string, unknown>) }
    return Object.fromEntries(Object.entries(n).map(([k, v]) => [k, strip(v)]))
  }
  return JSON.stringify(strip(withoutLocations(result.statements[0]!.stmt)))
}

/**
 * Чи default бажаної колонки — той самий вираз, що default знімка
 * компілятора: канонічна форма `defaultTree` з обох боків, бо витяг
 * друкує default у формі каталогу, а знімок — у формі компілятора.
 */
export function sameDefault(
  snapshot: string | undefined,
  desired: string,
  parse: SqlParser
): boolean {
  if (snapshot === undefined) return false
  const a = defaultTree(snapshot, parse)
  return a !== undefined && a === defaultTree(desired, parse)
}

/**
 * Чи заповнення потребує дозволу: прийнята таблиця — поза таблицями
 * знімка (SQL-модуль), невідомого походження чи виду з фактом реєстру
 * «дані споживача»; таблиця виду, чий бажаний default розходиться з default
 * знімка компілятора, — теж, бо такий default не з закритої граматики.
 */
function needsPermission(
  p: BackfillInput,
  fill: Fill,
  desired: string
): boolean {
  const table = p.physical.tables.find(
    (t) => t.schema === fill.table.schema && t.name === fill.table.name
  )
  if (table === undefined) return true
  const { origin } = table
  const kind = isObjectOrigin(origin)
    ? p.objects.find((o) => o.id === origin.objectId)?.kind
    : undefined
  if (kind === undefined || KIND_REGISTRY[kind].consumerData === true)
    return true
  return !sameDefault(
    table.columns.find((c) => c.name === fill.column)?.default,
    desired,
    p.parse
  )
}

const refusal = (
  code:
    | "plan.not-null-violation"
    | "plan.backfill-order"
    | "plan.backfill-unique"
    | "plan.backfill-carrier-source",
  params: Record<string, string | number>
): EngineDiagnostic => applyDiagnostic(code, "error", params)

/**
 * Кроки заповнення перед `NOT NULL` (платформна спека §6.6) — на рівні дій
 * двигуна, до `classifySteps`: id, сторожі й позиційні правила тоді
 * рахуються від остаточного списку. `rows` — кількість, яку план прочитав
 * для кожної цілі `backfillTargets`. `NULL` немає — дія лишається як є;
 * `NULL` є — відмова (без default, межі) або синтетична дія заповнення
 * безпосередньо перед дією `SET NOT NULL`, з парою `SET DEFAULT` /
 * `SET NOT NULL`, переставленою за потреби (`defaultsBeforeNotNull`).
 */
export function planBackfills(
  p: BackfillInput & {
    rows: (target: BackfillTarget) => number
    /** Колонка під живим обмеженням `EXCLUDE` (`readBackfillCounts`). */
    excluded?: (target: BackfillTarget) => boolean
    /** Ключі перших рядків, що порушують правило групи. */
    keys?: (target: BackfillTarget) => readonly string[]
    /** Та сама ціль в іменах бази: її називають кроки відмови. */
    onTarget?: (target: BackfillTarget) => BackfillTarget
  }
): {
  actions: PlanAction[]
  refusals: EngineDiagnostic[]
  probes: BackfillCheckProbe[]
} {
  const refusals: EngineDiagnostic[] = []
  const fills: (Fill & {
    folder?: string
    rows: number
    default: string
    type: string
    live: CatalogColumn
    source: CatalogTable
  })[] = []
  const rowsOf = (target: BackfillTarget): number => {
    const rows = p.rows(target)
    if (!Number.isInteger(rows) || rows < 0)
      throw new Error(`no row count for ${qualified(target.table)}`)
    return rows
  }
  const promoted = (t: { schema: string; name: string }): boolean =>
    p.promotion?.tables.has(tableKey(t.schema, t.name)) === true
  const judged = (t: { schema: string; name: string }): boolean =>
    promoted(t) && p.promotion?.rowsJudged === true
  for (const site of notNullSites(p)) {
    const { target } = site
    const rows = rowsOf(target)
    if (rows === 0) continue
    if (judged(target.table)) continue
    const params = {
      table: qualified(target.table),
      column: quoteIdent(target.column),
      rows,
    }
    if (target.count !== "nulls") {
      // Період не реквізит: типового значення йому не дати, тож вихід інший
      const period = addsRegisterPeriod(
        p.registers ?? [],
        target.table,
        target.column
      )
      refusals.push(
        refusal("plan.not-null-violation", {
          ...params,
          detail:
            target.count !== "rows"
              ? "generated"
              : period === undefined
                ? "addColumn"
                : period.subordinate
                  ? "registerPeriodSubordinate"
                  : "registerPeriod",
        })
      )
      continue
    }
    // Таблицю одиниці звіряє доказ збереження: заповнення дало б
    // `apply.preservation-failed`, тож це межа
    if (promoted(target.table)) {
      refusals.push(
        refusal("plan.not-null-violation", { ...params, detail: "promotion" })
      )
      continue
    }
    if (!fillable(desiredColumn(p, target))) {
      refusals.push(
        refusal("plan.not-null-violation", {
          ...params,
          ...(dropsFolderRule(p, site.table, target.column)
            ? { detail: "formerFolders" }
            : {}),
        })
      )
      continue
    }
    fill(target, rows, site.table)
  }
  const clears: {
    table: { schema: string; name: string }
    column: string
    constraint: string
    folder: string
    rows: number | undefined
  }[] = []
  for (const site of folderSites(p)) {
    const { constraint } = site
    for (const target of site.fills) {
      const rows = rowsOf(target)
      // Крок стоїть після `ADD COLUMN` «це група», тож читає бажану колонку
      if (rows > 0)
        fill(target, rows, site.table, {
          constraint,
          folder: folderColumn(p, target.table),
        })
    }
    for (const target of site.clears) {
      const rows = rowsOf(target)
      if (rows > 0)
        clears.push({
          table: target.table,
          column: target.column,
          constraint,
          folder: target.folder!,
          rows,
        })
    }
    for (const column of site.uncounted)
      clears.push({
        table: { schema: site.table.schema, name: site.table.name },
        column,
        constraint,
        folder: folderColumn(p, site.table),
        rows: undefined,
      })
    for (const { check, detail } of site.checks) refuse(check, detail)
  }
  for (const check of folderStructureTargets(p)) refuse(check)

  function refuse(check: FolderCheck, detail?: FolderDetail): void {
    const rows = rowsOf(check)
    if (rows === 0 || judged(check.table)) return
    const named = p.onTarget?.(check) ?? check
    refusals.push(
      folderRefusal(
        isFolderCheck(named) ? named : check,
        { rows, keys: p.keys?.(check) ?? [] },
        detail
      )
    )
  }

  /** Межі заповнення — одні для `NOT NULL` і для `CHECK` елемента. */
  function fill(
    target: NotNullCheck | FolderFillCount,
    rows: number,
    source: CatalogTable,
    held?: { constraint: string; folder: string }
  ): void {
    const params = {
      table: qualified(target.table),
      column: quoteIdent(target.column),
      rows,
    }
    const desired = desiredColumn(p, target)
    if (!fillable(desired))
      throw new Error(`no default to fill ${params.table}.${params.column}`)
    const copy = carrierReader(p.physical, target)
    if (copy !== undefined) {
      refusals.push(
        refusal("plan.backfill-carrier-source", {
          table: params.table,
          column: params.column,
          copy,
        })
      )
      return
    }
    if (
      rows > 1 &&
      (isUnique(source, target.column, p.parse) ||
        isUnique(
          findTable(p.desired, target.table.schema, target.table.name),
          target.column,
          p.parse
        ) ||
        p.excluded?.(target) === true) &&
      !isNewUuid(desired.default, p.parse)
    ) {
      refusals.push(refusal("plan.backfill-unique", params))
      return
    }
    const live = source.columns.find((c) => c.name === target.column)!
    fills.push({
      table: target.table,
      column: target.column,
      ...held,
      rows,
      default: desired.default,
      type: desired.type,
      live,
      source,
    })
  }

  const ordered = defaultsBeforeNotNull(p.actions, fills, p.parse)
  const parsed = ordered.map((a) => statements(a, p.parse))
  const before = new Map<number, PlanAction[]>()
  const probes: BackfillCheckProbe[] = []
  for (const fill of fills) {
    const n = parsed.findIndex((stmts, i) => requires(ordered[i]!, stmts, fill))
    if (n < 0 || !defaultInPlace(parsed, n, fill, fill.live, fill.default)) {
      refusals.push(
        refusal("plan.backfill-order", {
          table: qualified(fill.table),
          column: quoteIdent(fill.column),
        })
      )
      continue
    }
    before.set(n, [
      ...(before.get(n) ?? []),
      backfillAction({
        table: fill.table,
        column: fill.column,
        rowsAtPlan: fill.rows,
        permission: needsPermission(p, fill, fill.default),
        default: fill.default,
        // Показаний перелік рахує `withShownTriggers` за остаточним списком
        // кроків: йому потрібні живі тригери й кроки до заповнення
        triggers: [],
        ...(fill.folder === undefined
          ? {}
          : { folder: { column: fill.folder, rows: "items" as const } }),
      }),
    ])
    const checks = checksAt(p, ordered.slice(0, n), fill.source).filter((c) =>
      mentions(c.expression, fill.column, p.parse)
    )
    if (checks.length > 0)
      probes.push({
        table: fill.table,
        column: fill.column,
        default: fill.default,
        type: fill.type,
        columns: fill.source.columns.map((c) => c.name),
        checks,
        ...(fill.folder !== undefined &&
        fill.source.columns.some((c) => c.name === fill.folder)
          ? { folder: fill.folder }
          : {}),
      })
  }
  for (const clear of clears) {
    const n = ordered.findIndex((a) =>
      producesConstraint(a, clear.table, clear.constraint)
    )
    before.set(n, [
      ...(before.get(n) ?? []),
      backfillAction({
        table: clear.table,
        column: clear.column,
        rowsAtPlan: clear.rows ?? 0,
        // Значення дав default цього самого плану, а не людина
        permission: false,
        default: "NULL",
        triggers: [],
        folder: {
          column: clear.folder,
          rows: "folders",
          ...(clear.rows === undefined ? { uncounted: true as const } : {}),
        },
      }),
    ])
  }
  return {
    actions: ordered.flatMap((a, i) => [...(before.get(i) ?? []), a]),
    refusals,
    probes,
  }
}

const desiredColumn = (
  p: BackfillInput,
  t: { table: { schema: string; name: string }; column: string }
): CatalogColumn | undefined =>
  findTable(p.desired, t.table.schema, t.table.name)?.columns.find(
    (c) => c.name === t.column
  )

/** Колонка «це група» бажаного стану таблиці. */
function folderColumn(
  p: BackfillInput,
  table: { schema: string; name: string }
): string {
  const contract = p.folders.find(
    (f) => f.table.schema === table.schema && f.table.name === table.name
  )
  if (contract === undefined)
    throw new Error(`no folder contract for ${qualified(table)}`)
  return contract.folder
}

/**
 * Обмеження `CHECK` таблиці, що діють на момент кроку заповнення, — дії
 * `prior` стоять перед ним: живі, яких ці дії не зняли, і бажані, які вони
 * створили. Ідентичність — ім'я обмеження таблиці, як у `produced` і
 * `destroyed` двигуна.
 */
function checksAt(
  p: BackfillInput,
  prior: readonly EngineAction[],
  table: CatalogTable
): CatalogCheck[] {
  const refs = (pick: (a: EngineAction) => readonly EngineObjectRef[]) =>
    new Set(
      prior.flatMap((a) =>
        pick(a)
          .filter(
            (r) =>
              r.kind === "constraint" &&
              r.schema === table.schema &&
              r.table === table.name
          )
          .map((r) => r.name)
      )
    )
  const dropped = refs((a) => a.destroyed)
  const created = refs((a) => a.produced)
  const desired = findTable(p.desired, table.schema, table.name)
  return [
    ...table.checks.filter((c) => !dropped.has(c.name) && !created.has(c.name)),
    ...(desired?.checks ?? []).filter((c) => created.has(c.name)),
  ]
}

/**
 * Проба `CHECK` для кроку заповнення (платформна спека §6.6): крок пише
 * default у кожен рядок з `NULL`, і обмеження колонки, яке відхиляє це
 * значення, дало б сирий збій кроку на застосуванні. План обчислює
 * обмеження над рядками з default на місці колонки. Імена — дій двигуна.
 */
export interface BackfillCheckProbe {
  table: { schema: string; name: string }
  column: string
  /** Бажаний default і тип колонки. */
  default: string
  type: string
  /** Колонки таблиці на плані: їх читають вирази обмежень. */
  columns: readonly string[]
  checks: readonly CatalogCheck[]
  /** «Це група»: default дістають лише елементи. */
  folder?: string
}

/**
 * Відмови проб `CHECK` (`plan.backfill-check`) у rollback-транзакції
 * читача під `BACKFILL_SETTINGS`. Рядок, на якому вираз обмеження хибний
 * (`IS FALSE`: `NULL` обмеження пропускає), — порушення. Кожна проба — під
 * точкою збереження: проба, якої база не обчислює (default з `nextval` у
 * транзакції лише для читання, обмеження над колонкою, яку план додає
 * раніше), відмови не дає, і крок лишається під сирим збоєм, як без проби.
 * `names` — імена цілі для таблиці й колонок; вирази обмежень читають
 * імена дій, тож колонки отримують псевдоніми дій.
 */
export async function readBackfillCheckRefusals(
  tx: ApplyTransaction,
  probes: readonly BackfillCheckProbe[],
  names: {
    table: (t: { schema: string; name: string }) => {
      schema: string
      name: string
    }
    column: (t: { schema: string; name: string }, column: string) => string
  }
): Promise<EngineDiagnostic[]> {
  const refusals: EngineDiagnostic[] = []
  await withLocalSettings(tx, BACKFILL_SETTINGS, async () => {
    for (const probe of probes) {
      const on = (c: string) =>
        `${quoteIdent(names.column(probe.table, c))} AS ${quoteIdent(c)}`
      const select = [
        ...probe.columns.filter((c) => c !== probe.column).map(on),
        `(${probe.default})::${probe.type} AS ${quoteIdent(probe.column)}`,
      ].join(", ")
      const source = `SELECT ${select} FROM ${qualified(names.table(probe.table))} WHERE ${probe.folder === undefined ? "" : `NOT ${quoteIdent(names.column(probe.table, probe.folder))} AND `}${nullDatum(quoteIdent(names.column(probe.table, probe.column)))}`
      for (const check of probe.checks) {
        await tx.query("SAVEPOINT simetra_backfill_check")
        let rows: number | undefined
        try {
          const [row] = await tx.query<{ n: string | number }>(
            `SELECT pg_catalog.count(*) AS n FROM (${source}) AS ${quoteIdent(probe.table.name)} WHERE (${check.expression}) IS FALSE`
          )
          rows = row === undefined ? undefined : Number(row.n)
        } catch (error) {
          if (!(error instanceof ApplyDbError)) throw error
        }
        await tx.query("ROLLBACK TO SAVEPOINT simetra_backfill_check")
        if (rows !== undefined && rows > 0)
          refusals.push(
            applyDiagnostic("plan.backfill-check", "error", {
              table: qualified(probe.table),
              column: quoteIdent(probe.column),
              check: check.name,
              rows,
            })
          )
      }
    }
  })
  return refusals
}

/**
 * Тригери, які знімає `DROP TRIGGER` кроку, — за деревом оператора, як
 * класи кроків у `steps.ts`: `[схема?, таблиця, тригер]`.
 */
function droppedTriggers(
  step: PlanStep,
  parse: SqlParser
): { schema?: string; table: string; name: string }[] {
  const result = parse(step.sql)
  if (!result.ok)
    throw new Error(`plan step ${step.id} does not parse: ${result.message}`)
  return result.statements.flatMap(({ stmt }) => {
    if (!("DropStmt" in stmt)) return []
    const { removeType, objects } = stmt.DropStmt
    if (removeType !== "OBJECT_TRIGGER") return []
    return (objects ?? []).flatMap((object) => {
      const names = "List" in object ? stringsOf(object.List.items) : []
      const [name, table, schema] = [names.at(-1), names.at(-2), names.at(-3)]
      return name === undefined || table === undefined
        ? []
        : [{ schema, table, name }]
    })
  })
}

/**
 * Запобіжник прав, який знімає крок до заповнення (платформна спека §6.6,
 * спека промоції §7.2): ці тригери не лише перевіряють запис, а й ведуть
 * версію прав. Заповнення без тригера лишило б знімок прав клієнтів
 * старим, коли колонка входить в обчислення прав, і цього не було б
 * видно. Родина — з реєстру `platformTriggers()`, не з імені.
 */
function rightsGuardRefusals(
  steps: readonly PlanStep[],
  parse: SqlParser
): EngineDiagnostic[] {
  return steps.flatMap((step, index) => {
    if (step.backfill === undefined) return []
    const { table, column } = step.backfill
    const guards = new Set(
      platformTriggers(table)
        .filter((t) => t.family === "rightsGuards")
        .map((t) => t.trigger)
    )
    return steps.slice(0, index).flatMap((by) =>
      droppedTriggers(by, parse)
        .filter(
          (d) =>
            d.table === table.name &&
            (d.schema === undefined || d.schema === table.schema) &&
            guards.has(d.name)
        )
        .map((d) =>
          applyDiagnostic("plan.backfill-rights-guard", "error", {
            table: qualified(table),
            column: quoteIdent(column),
            step: step.id,
            by: by.id,
            trigger: quoteIdent(d.name),
          })
        )
    )
  })
}

/**
 * Відмови кроків заповнення за кроками плану: default, що кличе
 * функцію моделі, яку змінює крок плану, — заповнення порахувало б інше
 * тіло; запобіжник прав таблиці, який знімає крок до заповнення. Тип
 * запису не перевіряється: тимчасової таблиці немає.
 */
export function backfillStepRefusals(
  steps: readonly PlanStep[],
  parse: SqlParser
): EngineDiagnostic[] {
  return [
    ...steps.flatMap((s) =>
      s.backfill === undefined
        ? []
        : functionChangeRefusals(
            s.id,
            s.backfill.default,
            steps,
            parse,
            "backfill"
          )
    ),
    ...rightsGuardRefusals(steps, parse),
  ]
}

/**
 * Кроки заповнення як таблиці запису для спільних фактів: по таблиці
 * на крок, колонка відмови й колонка вхідного FK — колонка кроку. Імена —
 * імена кроку; план із промоцією перекладає їх у вихідні до читання.
 */
export function backfillWriteTables(steps: readonly PlanStep[]): WriteTable[] {
  return steps.flatMap((s) =>
    s.backfill === undefined
      ? []
      : [
          {
            before: {
              schema: s.backfill.table.schema,
              table: s.backfill.table.name,
            },
            step: s.id,
            columns: [
              {
                step: s.id,
                column: s.backfill.column,
                source: s.backfill.column,
              },
            ],
          },
        ]
  )
}

const EXCLUDED_SQL = `
select distinct x.i
from pg_catalog.json_to_recordset($1::pg_catalog.json)
  as x(i int, schema text, "table" text, "column" text)
join pg_catalog.pg_namespace n on n.nspname = x.schema
join pg_catalog.pg_class c on c.relnamespace = n.oid and c.relname = x."table"
join pg_catalog.pg_attribute a
  on a.attrelid = c.oid and a.attname = x."column" and not a.attisdropped
join pg_catalog.pg_constraint k on k.conrelid = c.oid and k.contype = 'x'
join pg_catalog.pg_depend d
  on d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
 and d.refobjid = c.oid and d.refobjsubid = a.attnum
 and ((d.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass and d.objid = k.oid)
   or (d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass and d.objid = k.conindid))
`

/** Що план прочитав на цілі для `planBackfills`; ключ — `columnKey` імен цілі. */
export interface BackfillCounts {
  rows: Map<string, number>
  /** Колонки під обмеженням `EXCLUDE`: модель каталогу його не несе. */
  excluded: Set<string>
  /** Ключі перших рядків, що порушують правило групи. */
  keys: Map<string, string[]>
}

/** Ключ цілі заповнення: колонка й вид підрахунку. */
export const backfillTargetKey = (t: BackfillTarget): string =>
  isFolderCheck(t) || isFolderFill(t)
    ? JSON.stringify(t)
    : JSON.stringify([
        t.table.schema,
        t.table.name,
        t.column,
        t.count,
        t.count === "expression" ? t.expression : null,
      ])

/**
 * Кількості цілей `backfillTargets` на цілі (платформна спека §6.2 п. 4):
 * `count(*)` рядків з `NULL` чи всіх рядків таблиці під
 * `BACKFILL_SETTINGS` — роль бачить усі рядки або дає гучне `42501`, а не
 * неправдивий нуль. Обмеження `EXCLUDE` на колонці — тією самою
 * транзакцією, структурно за залежностями `pg_depend` обмеження й його
 * індексу: модель каталогу його не несе (`engine.unrepresentable`). Цілі —
 * в іменах цілі; викликач відкриває транзакцію `READ ONLY` з відкатом.
 * Збій підрахунку — відмова `plan.backfill-count-failed` з SQLSTATE.
 */
export async function readBackfillCounts(
  tx: ApplyTransaction,
  targets: readonly BackfillTarget[]
): Promise<{ counts: BackfillCounts } | { refusal: EngineDiagnostic }> {
  // Заповнення пише колонку: лише йому потрібне `EXCLUDE`
  const nulls = targets.filter(
    (t) => t.count === "nulls" || t.count === "itemNulls"
  )
  const excluded = new Set(
    nulls.length === 0
      ? []
      : (
          await tx.query<{ i: number }>(EXCLUDED_SQL, [
            JSON.stringify(
              nulls.map((t, i) => ({
                i,
                schema: t.table.schema,
                table: t.table.name,
                column: t.column,
              }))
            ),
          ])
        ).map((r) => backfillTargetKey(nulls[r.i]!))
  )
  let current: BackfillTarget | undefined
  const keys = new Map<string, string[]>()
  try {
    const rows = await withLocalSettings(tx, BACKFILL_SETTINGS, async () => {
      const out = new Map<string, number>()
      for (const t of targets) {
        current = t
        if (isFolderCheck(t)) {
          const found = await countFolderCheck(tx, t)
          out.set(backfillTargetKey(t), found.rows)
          keys.set(backfillTargetKey(t), found.keys)
          continue
        }
        const where = isFolderFill(t)
          ? folderFillWhere(t)
          : notNullViolation(t, quoteIdent(t.column))
        const [row] = await tx.query<{ n: string | number }>(
          `SELECT pg_catalog.count(*) AS n FROM ${qualified(t.table)}${
            where === undefined ? "" : ` WHERE ${where}`
          }`
        )
        if (row === undefined) throw new Error("count(*) returned no row")
        out.set(backfillTargetKey(t), Number(row.n))
      }
      current = undefined
      return out
    })
    return { counts: { rows, excluded, keys } }
  } catch (error) {
    // Транзакцію після збою вже не продовжити, тож відмова — одна, за
    // ціллю, на якій впав підрахунок
    if (!(error instanceof ApplyDbError) || current === undefined) throw error
    return {
      refusal: applyDiagnostic("plan.backfill-count-failed", "error", {
        table: qualified(current.table),
        column: quoteIdent(current.column),
        sqlstate: error.sqlstate ?? "unknown",
        error: error.message,
      }),
    }
  }
}

/** Порушення правила групи під `BACKFILL_SETTINGS`, які ставить викликач. */
export async function countFolderCheck(
  tx: ApplyTransaction,
  check: FolderCheck
): Promise<{ rows: number; keys: string[] }> {
  const [row] = await tx.query<{ n: string | number; keys: string[] }>(
    folderCheckSql(check)
  )
  if (row === undefined) throw new Error("the folder count returned no row")
  return { rows: Number(row.n), keys: row.keys }
}

/** Дерево `CREATE TRIGGER` з тексту каталогу без позицій і `::text` умови. */
function triggerTree(sql: string, parse: SqlParser): Node | undefined {
  const result = parse(sql)
  if (!result.ok || result.statements.length !== 1) return undefined
  const stmt = withoutLocations(result.statements[0]!.stmt) as Node
  return "CreateTrigStmt" in stmt ? withoutRowTextCasts(stmt) : undefined
}

const triggerIdentity = (
  table: { schema: string; name: string },
  name: string
): string => unitIdentity("trigger", table.schema, table.name, name)

/**
 * Чи тригер таблиці — платформний за визначенням (платформна спека §6.6):
 * його ім'я є в реєстрі `platformTriggers()` таблиці, бажаний тригер з цим
 * іменем кличе функцію реєстру, а живе визначення (`pg_get_triggerdef`, з
 * моделі каталогу) дорівнює бажаному деревом. Тригер з платформним іменем,
 * але іншим визначенням чи функцією — тригер користувача. `live` немає —
 * тригер створює крок плану, тож визначення бажане за побудовою. `desired`
 * — модель бажаного стану в іменах `table`.
 */
export function isPlatformTrigger(p: {
  table: { schema: string; name: string }
  name: string
  live?: string
  desired: CatalogModel
  parse: SqlParser
}): boolean {
  const entry = platformTriggers(p.table).find((t) => t.trigger === p.name)
  if (entry === undefined) return false
  const unit = p.desired.units.find(
    (u) =>
      u.class === "trigger" && u.identity === triggerIdentity(p.table, p.name)
  )
  const wanted = unit === undefined ? undefined : triggerTree(unit.sql, p.parse)
  if (wanted === undefined || !("CreateTrigStmt" in wanted)) return false
  const fn = stringsOf(wanted.CreateTrigStmt.funcname)
  if (fn.length !== 2 || fn[0] !== entry.function.schema) return false
  if (fn[1] !== entry.function.name) return false
  if (p.live === undefined) return true
  const live = triggerTree(p.live, p.parse)
  return live !== undefined && JSON.stringify(live) === JSON.stringify(wanted)
}

const byCodeUnit = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0

/**
 * Показаний перелік тригерів кожного кроку заповнення (платформна спека
 * §6.6): тригери користувача таблиці в живій цілі на плані (`user` —
 * `readUserTriggers` за ім'ям цілі) разом із тими, що створюють кроки до
 * заповнення, без платформних за визначенням. Створений кроком тригер —
 * режиму `O`, як після `CREATE TRIGGER`. `liveName` — ім'я таблиці на
 * цілі, коли воно інше за ім'я кроку.
 */
export function withShownTriggers(
  steps: readonly PlanStep[],
  p: {
    user: (table: { schema: string; name: string }) => DataTable["triggers"]
    /** Модель живої цілі: визначення живих тригерів. */
    live: CatalogModel
    /** Модель бажаного стану в іменах кроків. */
    desired: CatalogModel
    parse: SqlParser
    liveName?: (t: { schema: string; name: string }) => {
      schema: string
      name: string
    }
  }
): PlanStep[] {
  const liveName = p.liveName ?? ((t) => t)
  return steps.map((step, index) => {
    if (step.backfill === undefined) return step
    const { table } = step.backfill
    const onTarget = liveName(table)
    const platform = (name: string, live?: string) =>
      isPlatformTrigger({
        table,
        name,
        live,
        desired: p.desired,
        parse: p.parse,
      })
    const shown = new Map<string, DataTable["triggers"][number]>()
    for (const t of p.user(onTarget)) {
      const def = p.live.units.find(
        (u) =>
          u.class === "trigger" &&
          u.identity === triggerIdentity(onTarget, t.name)
      )?.sql
      // Живий тригер без визначення в моделі — тригер користувача: вимкнути
      // показаний тригер безпечніше, ніж мовчки лишити чужий
      if (def === undefined || !platform(t.name, def)) shown.set(t.name, t)
    }
    for (const s of steps.slice(0, index))
      for (const r of s.produced)
        if (
          r.kind === "trigger" &&
          r.schema === table.schema &&
          r.table === table.name &&
          !shown.has(r.name) &&
          !platform(r.name)
        )
          shown.set(r.name, { name: r.name, enabled: "O" })
    return {
      ...step,
      backfill: {
        ...step.backfill,
        triggers: [...shown.values()].sort((a, b) =>
          byCodeUnit(a.name, b.name)
        ),
      },
    }
  })
}

/**
 * Поле `notNull` кроків двигуна, що роблять колонку `NOT NULL` (платформна
 * спека §6.6): `SET NOT NULL` без заповнення перед ним — `NULL` могли
 * з'явитися після плану, зокрема від `USING` зміни типу в тому самому плані;
 * `ADD COLUMN … NOT NULL` без значення — рядки могли з'явитися в порожній на
 * плані таблиці; генерована колонка — рядки, де її вираз дає `NULL`.
 * Колонка з кроком заповнення безпосередньо перед кроком перевірки не має:
 * заповнення в тій самій транзакції під `ACCESS EXCLUSIVE` закриває вікно.
 * Схему таблиці без кваліфікації дає `lockedTables` кроку; вираз
 * генерованої колонки — бажана модель (`desired`), в іменах кроків.
 *
 * Поле `folders` — те саме для `CHECK` групи довідника на наявній таблиці, і
 * завжди: заповнення перед кроком пише лише `NULL` елементів, а не порожній
 * рядок чи значення групи, яке записала команда після плану. Батька й рядки ТЧ
 * тримають тригери, тож їх рахує сторож після останнього кроку, що ставить
 * запобіжник: до нього інша сесія ще могла б записати порушення.
 */
export function withNotNullChecks(
  steps: readonly PlanStep[],
  parse: SqlParser,
  desired: CatalogModel,
  folders: readonly FolderContract[]
): PlanStep[] {
  const created = createdByPlan(steps)
  // Таблиця, яку створює план, рядків не має
  const existing = folders.filter(
    (f) => !created.tables.has(tableKey(f.table.schema, f.table.name))
  )
  const after = new Map<number, FolderCheck[]>()
  for (const structure of existing.flatMap((f) =>
    folderStructure(
      f,
      (at, column) =>
        findTable(desired, at.schema, at.name)?.columns.some(
          (c) => c.name === column
        ) === true
    )
  )) {
    const last = steps.map((s) => placesGuard(s, structure)).lastIndexOf(true)
    if (last >= 0)
      after.set(last, [...(after.get(last) ?? []), structure.check])
  }
  const withFolders = (step: PlanStep, index: number): PlanStep => {
    const guards = [
      ...existing
        .flatMap((f) =>
          f.attributes.flatMap((a) =>
            (
              [
                ["folderValues", a.check],
                ["itemEmpty", a.requiredCheck],
              ] as const
            ).flatMap(([count, name]) =>
              name === undefined || !producesConstraint(step, f.table, name)
                ? []
                : [
                    folderCheck(count, f, a, {
                      columns: [f.folder, ...a.columns].map((column) => ({
                        name: column,
                        from: column,
                      })),
                      expression: checkExpression(
                        findTable(desired, f.table.schema, f.table.name),
                        name
                      ),
                    }),
                  ]
            )
          )
        )
        .map((check) => ({ when: "before" as const, check })),
      ...(after.get(index) ?? []).map((check) => ({
        when: "after" as const,
        check,
      })),
    ]
    return guards.length === 0 ? step : { ...step, folders: guards }
  }
  return steps.map((bare, index) => {
    if (bare.origin !== "engine") return bare
    const step = withFolders(bare, index)
    const result = parse(step.sql)
    if (!result.ok)
      throw new Error(`plan step ${step.id} does not parse: ${result.message}`)
    const filled: Fill[] = []
    for (let i = index - 1; i >= 0 && steps[i]!.backfill !== undefined; i--)
      filled.push(steps[i]!.backfill!)
    const stmts = result.statements.map((s) => s.stmt)
    // Колонки, які додає сам крок: до кроку їх ще немає, тож вираз над ними
    // сторож не обчислить, а крок однаково дасть їм значення
    const added = new Set(addedColumns(stmts))
    const columns = notNullColumns(stmts)
      .filter((c) => c.via === "setNotNull" || c.generated || !c.filled)
      .map((c): NotNullCheck | undefined => {
        const schema =
          c.schema ?? step.lockedTables.find((t) => t.name === c.table)?.schema
        if (schema === undefined)
          throw new Error(`plan step ${step.id}: no schema for ${c.table}`)
        const table = { schema, name: c.table }
        if (c.via === "setNotNull")
          return { table, column: c.column, count: "nulls" }
        if (!c.generated) return { table, column: c.column, count: "rows" }
        const expression = generatedOf(desired, table, c.column)
        const reads = expressionColumns(expression, parse)
        if (reads === undefined || reads.some((r) => added.has(r)))
          return undefined
        return { table, column: c.column, count: "expression", expression }
      })
      .filter((c): c is NotNullCheck => c !== undefined)
      .filter(
        (c) =>
          !filled.some(
            (f) =>
              f.column === c.column &&
              f.table.schema === c.table.schema &&
              f.table.name === c.table.name
          )
      )
    return columns.length === 0 ? step : { ...step, notNull: columns }
  })
}

/** Тригер таблиці на цілі перед кроком заповнення: внутрішні FK — поза ним. */
export interface LiveTrigger {
  name: string
  /** `tgenabled`: `O`, `A`, `R` чи `D`. */
  enabled: string
  /** `pg_get_triggerdef` під `search_path = pg_catalog`, як у витягу двигуна. */
  definition: string
}

const LIVE_TRIGGERS_SQL = `
select t.tgname::text as name, t.tgenabled::text as enabled,
  pg_catalog.pg_get_triggerdef(t.oid) as definition
from pg_catalog.pg_trigger t
join pg_catalog.pg_class c on c.oid = t.tgrelid
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where n.nspname = $1 and c.relname = $2 and not t.tgisinternal
`

/**
 * Не внутрішні тригери таблиці кроку заповнення (платформна спека §6.6) —
 * у транзакції застосування під уже взятим замком. Визначення — під
 * `search_path = pg_catalog`: двигун витягує їх так само, і лише тоді
 * функція тригера кваліфікована схемою, як у бажаній моделі, з якою
 * `isPlatformTrigger` порівнює дерево. Під шляхом сесії функція зі схеми
 * шляху друкувалася б без схеми, і платформний тригер став би тригером
 * користувача. Вираз — у формі бажаної моделі
 * (`reparsedPrint`): на цілі `WHEN` міг лишитися в першому друку.
 */
export async function readLiveTriggers(
  tx: ApplyTransaction,
  table: { schema: string; name: string }
): Promise<LiveTrigger[]> {
  const rows = await withLocalSettings(
    tx,
    [{ name: "search_path", value: "pg_catalog" }],
    () =>
      tx.query<{ name: string; enabled: string; definition: string }>(
        LIVE_TRIGGERS_SQL,
        [table.schema, table.name]
      )
  )
  return rows
    .map((r) => ({ ...r, definition: reparsedPrint(r.definition) }))
    .sort((a, b) => byCodeUnit(a.name, b.name))
}

const firing = (t: LiveTrigger): t is LiveTrigger & { enabled: "O" | "A" } =>
  t.enabled === "O" || t.enabled === "A"

/**
 * Тригери, які вимикає крок заповнення (платформна спека §6.6, спека
 * промоції §7.2): живі ввімкнені тригери таблиці без платформних за
 * визначенням. Відмова, коли серед них є тригер поза показаним переліком
 * кроку (`unshown`): мовчки не вимикається жоден тригер, якого не показали.
 * Відмова й тоді, коли платформний тригер бажаного реєстру не живий чи не
 * ввімкнений (`platform`): вимкнений тригер носіїв чи сторож прав пропустив
 * би заповнення. Тригер, який створює пізніший крок (`later`), не
 * перевіряється: на час заповнення його ще немає. `desired` — бажана модель
 * в іменах кроку.
 */
export function backfillTriggers(p: {
  step: PlanStep
  live: readonly LiveTrigger[]
  later: readonly PlanStep[]
  desired: CatalogModel
  parse: SqlParser
}):
  | { ok: true; disable: DataTable["triggers"] }
  | { ok: false; reason: "unshown" | "platform"; triggers: string[] } {
  const facts = p.step.backfill
  if (facts === undefined)
    throw new Error(`plan step ${p.step.id} is not a backfill step`)
  const { table } = facts
  const platform = (name: string, live?: string) =>
    isPlatformTrigger({ table, name, live, desired: p.desired, parse: p.parse })
  const disable = p.live
    .filter(firing)
    .filter((t) => !platform(t.name, t.definition))
    .map((t) => ({ name: t.name, enabled: t.enabled }))
  const shown = new Set(facts.triggers.map((t) => t.name))
  const unshown = disable.filter((t) => !shown.has(t.name)).map((t) => t.name)
  if (unshown.length > 0)
    return { ok: false, reason: "unshown", triggers: unshown }
  const later = new Set(
    p.later.flatMap((s) =>
      s.produced
        .filter(
          (r) =>
            r.kind === "trigger" &&
            r.schema === table.schema &&
            r.table === table.name
        )
        .map((r) => r.name)
    )
  )
  const missing = platformTriggers(table)
    .map((e) => e.trigger)
    .filter((name) => !later.has(name) && platform(name))
    .filter(
      (name) =>
        !p.live.some(
          (t) => t.name === name && firing(t) && platform(t.name, t.definition)
        )
    )
  if (missing.length > 0)
    return { ok: false, reason: "platform", triggers: missing }
  return { ok: true, disable }
}

/**
 * Функції моделі виразу запису, які змінює крок плану (спека промоції §4):
 * запис порахував би старе тіло. Спільне для кроку даних і заповнення.
 */
export function functionChangeRefusals(
  step: string,
  expression: string,
  steps: readonly PlanStep[],
  parse: SqlParser,
  writer: DataWriter
): EngineDiagnostic[] {
  return fillCalls(expression, parse).flatMap((f) => {
    if (f.schema === undefined || isCatalog(f.schema)) return []
    const change = planChange(
      steps,
      { kind: "routine", schema: f.schema, name: f.name },
      parse
    )
    return change === undefined
      ? []
      : [
          error("plan.data-step-function-changed", {
            step,
            function: functionName(f),
            detail: change.verdict,
            by: change.step,
            ...(writer === "backfill" ? { write: "backfill" } : {}),
          }),
        ]
  })
}

/**
 * Дерево оператора тригера без `::text` над `old.c`/`new.c` в умові `WHEN`:
 * так `pg_get_triggerdef` друкує умову над `varchar`, а генератор — без
 * приведення. Решта дерева — як є.
 */
export function withoutRowTextCasts(stmt: Node): Node {
  if (
    !("CreateTrigStmt" in stmt) ||
    stmt.CreateTrigStmt.whenClause === undefined
  )
    return stmt
  return {
    CreateTrigStmt: {
      ...stmt.CreateTrigStmt,
      whenClause: withoutRowOperandCasts(stmt.CreateTrigStmt.whenClause),
    },
  }
}
