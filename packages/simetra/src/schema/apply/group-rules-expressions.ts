import type { Node } from "libpg-query"
import type { SqlParser } from "simetra/compiler"
import type { CatalogColumn, CatalogTable } from "simetra/model"
import {
  columnFactKey,
  type ColumnTakers,
  type GroupTable,
  type LiveColumn,
} from "./group-move"
import type { ReplayOutcome } from "./group-rules-replay"
import type { RuleFindings, RuleJudgeInput, RuleLoss } from "./group-rules"
import type { EquivalenceObject } from "./promotion"
import {
  constraintNode,
  strings,
  type TriggerTarget,
} from "./promotion/replacements"

/**
 * Відповідність колонок і сенс виразу після переходу — спільне для суду кожного
 * виду правила (`group-rules.ts`).
 */

export type Fate =
  | { in: "replaced"; narrowed?: string[]; by?: "lineNumber" }
  | { in: "unclaimed" | "inactive" | "outsideKeys" }
  | { in: "silent"; why: RuleFindings["silent"][number]["why"] }
  | { in: "lost"; loss: RuleLoss }

export const REPLACED: Fate = { in: "replaced" }
export const UNCLAIMED: Fate = { in: "unclaimed" }
export const INACTIVE: Fate = { in: "inactive" }
export const lost = (loss: RuleLoss): Fate => ({ in: "lost", loss })
/** Чи тримає правило бажаний стан; `lineNumber` — номер рядка веде платформа. */
export type Held = boolean | "lineNumber"
/** Наслідок рахується лише для рядка переліку: вихід унікальності судить наново. */
export const fate = (held: Held, loss: () => RuleLoss): Fate =>
  held === "lineNumber"
    ? { in: "replaced", by: held }
    : held
      ? REPLACED
      : lost(loss())

/** Таблиця групи з обох боків переходу. */
export interface Sides {
  table: GroupTable
  old: CatalogTable
  now: CatalogTable
}

export interface Court extends RuleJudgeInput {
  sides: ReadonlyMap<string, Sides>
  outcomes: ReadonlyMap<string, readonly ReplayOutcome[]>
  enums: ReadonlySet<string>
  content: TriggerTarget["content"]
}

// Відповідність колонок

export function tableIn(
  tables: readonly CatalogTable[],
  schema: string,
  name: string
): CatalogTable {
  const found = tables.find((t) => t.schema === schema && t.name === name)
  // Обидва каталоги читав той самий план: відсутня таблиця — зламаний конвеєр
  if (found === undefined)
    throw new Error(`group rules: no table ${schema}.${name}`)
  return found
}

export function columnIn(table: CatalogTable, name: string): CatalogColumn {
  const found = table.columns.find((c) => c.name === name)
  if (found === undefined)
    throw new Error(`group rules: no column ${table.name}.${name}`)
  return found
}

export function liveColumn(c: Court, s: Sides, column: string): LiveColumn {
  const { schema, from } = s.table
  const fact = c.columns.get(columnFactKey(schema, from, column))
  if (fact === undefined)
    throw new Error(`group rules: no live column ${from}.${column}`)
  return fact
}

export const takersOf = (c: Court, s: Sides, column: string): ColumnTakers =>
  c.takers.get(columnFactKey(s.table.schema, s.table.from, column)) ?? {
    bare: [],
    only: [],
  }
export const bareOf = (c: Court, s: Sides, column: string): readonly string[] =>
  takersOf(c, s, column).bare

/**
 * Усі колонки — ті, яких ніхто не бере. Порожній перелік такого не каже:
 * `CHECK` без колонок діє на кожен рядок.
 */
export const unclaimed = (s: Sides, columns: readonly string[]): boolean =>
  columns.length > 0 &&
  columns.every(
    (name) => s.table.deferred.find((d) => d.from === name)?.use === "unused"
  )

/** Кожна колонка виразу має відповідну. */
const everyTaken = (c: Court, s: Sides, columns: readonly string[]): boolean =>
  columns.length > 0 && columns.every((name) => bareOf(c, s, name).length > 0)

/** Нова колонка, яку бере варіант `k` повтору (`RuleReplay.variants`). */
export function imageOf(
  c: Court,
  s: Sides,
  column: string,
  k: number
): string | undefined {
  const bare = bareOf(c, s, column)
  return bare[k] ?? bare[0]
}

export const tableAt = <T extends { schema: string; name: string }>(
  tables: readonly T[],
  at: { schema: string; table: string }
): T | undefined =>
  tables.find((t) => t.schema === at.schema && t.name === at.table)

// Зміна типу

/** Точні числа від найвужчого. */
const EXACT_NUMBERS = ["smallint", "integer", "bigint", "numeric"]

/** Типовий клас операторів btree: з ним унікальність іде за рівністю типу. */
export const DEFAULT_OPCLASS: Readonly<Record<string, string>> = {
  smallint: "pg_catalog.int2_ops",
  integer: "pg_catalog.int4_ops",
  bigint: "pg_catalog.int8_ops",
  numeric: "pg_catalog.numeric_ops",
  text: "pg_catalog.text_ops",
  "character varying": "pg_catalog.text_ops",
}
/** Один тип за рівністю й порядком; `character` доповнює пробілами. */
const TEXTS: ReadonlySet<string> = new Set(["text", "character varying"])
export const ENUM_OPCLASS = "pg_catalog.enum_ops"

const MODIFIER = /\((-?\d+(?:,-?\d+)*)\)/

/** Тип без модифікатора й сам модифікатор; дужки в лапках — частина назви. */
export function typeParts(type: string): { base: string; size?: number[] } {
  const found = type.includes('"') ? null : MODIFIER.exec(type)
  return found === null
    ? { base: type }
    : {
        base: type.replace(MODIFIER, ""),
        size: found[1]!.split(",").map(Number),
      }
}

export interface TypeChange {
  /**
   * `same` — той самий базовий тип, зокрема `text` і `varchar`; `wider` і
   * `number` — точне число в ширше й у будь-яке інше; `label` — енам у `text` чи
   * `varchar`.
   */
  type: "same" | "wider" | "number" | "label" | "other"
  sameCollation: boolean
  from: string
  to: string
}

const collationName = (collation: CatalogColumn["collation"]): string =>
  collation === undefined
    ? ""
    : JSON.stringify([collation.schema ?? "pg_catalog", collation.name])

/** Як змінився тип старої колонки в новій. */
export function typeChange(
  c: Court,
  s: Sides,
  column: string,
  image: string
): TypeChange {
  const old = columnIn(s.old, column)
  const now = columnIn(s.now, image)
  const live = liveColumn(c, s, column)
  const from = typeParts(live.domainBase ?? old.type).base
  const to = typeParts(now.type).base
  // Той самий домен: власний порядок сортування обидва каталоги міряють від нього
  const sameDomain = old.type === now.type
  const sameCollation =
    collationName(sameDomain ? old.collation : live.collation) ===
    collationName(now.collation)
  const was = EXACT_NUMBERS.indexOf(from)
  const is = EXACT_NUMBERS.indexOf(to)
  const type =
    sameDomain || from === to || (TEXTS.has(from) && TEXTS.has(to))
      ? "same"
      : was >= 0 && is >= 0
        ? is > was
          ? "wider"
          : "number"
        : live.enumLabels !== undefined &&
            TEXTS.has(to) &&
            // Порядок сортування міг би вважати дві мітки рівними
            now.collation === undefined
          ? "label"
          : "other"
  return { type, sameCollation, from, to }
}

export const sameType = (t: TypeChange): boolean =>
  t.type === "same" && t.sameCollation

// Дерева виразів

/** Дерево виразу з `pg_get_expr` чи тексту `CHECK`. */
export const checkTree = (def: string, parse: SqlParser): Node | undefined =>
  constraintNode(def, parse)?.raw_expr
export const expressionTree = (expression: string, parse: SqlParser) =>
  checkTree(`CHECK (${expression})`, parse)

export const walkColumns = (
  node: unknown,
  visit: (fields: readonly Node[]) => void
): void => {
  if (typeof node !== "object" || node === null) return
  if ("ColumnRef" in node) {
    visit((node.ColumnRef as { fields?: Node[] }).fields ?? [])
    return
  }
  for (const value of Object.values(node)) walkColumns(value, visit)
}

/**
 * Колонки виразу; `undefined` — рядок цілим (`f(t.*)`): його текст той самий за
 * іншого набору колонок, тож рівний текст нічого не доводить.
 */
export function columnsOf(tree: unknown): readonly string[] | undefined {
  const out = new Set<string>()
  let whole = false
  walkColumns(tree, (fields) => {
    const name = columnField(fields)
    if (name === undefined) whole = true
    else out.add(name)
  })
  return whole ? undefined : [...out]
}

const columnField = (fields: readonly Node[]): string | undefined => {
  const [only] = fields
  return fields.length === 1 && only !== undefined && "String" in only
    ? only.String.sval
    : undefined
}

const COMPARISONS = new Set(["=", "<>", "<", "<=", ">", ">="])

/**
 * Чи вираз — лише порівняння колонки з літералом чи колонкою, `AND`, `OR`,
 * `NOT` та `IS [NOT] NULL`: тоді ширше точне число його сенсу не міняє. Перелік
 * дозволеного: `n / 2` над цілим і над `numeric` — різні числа.
 */
function comparesOnly(node: Node | undefined): boolean {
  if (node === undefined) return false
  if ("BoolExpr" in node) return (node.BoolExpr.args ?? []).every(comparesOnly)
  if ("NullTest" in node) {
    const { arg } = node.NullTest
    return arg !== undefined && "ColumnRef" in arg
  }
  if (!("A_Expr" in node)) return false
  const { kind, name, lexpr, rexpr } = node.A_Expr
  const operator = strings(name)
  return (
    kind === "AEXPR_OP" &&
    operator.length === 1 &&
    COMPARISONS.has(operator[0]!) &&
    [lexpr, rexpr].every(
      (side) => side !== undefined && ("ColumnRef" in side || isLiteral(side))
    )
  )
}

/** Константа, можливо з приведенням: від типу колонки вона не залежить. */
const isLiteral = (node: Node): boolean =>
  "A_Const" in node ||
  ("TypeCast" in node &&
    node.TypeCast.arg !== undefined &&
    isLiteral(node.TypeCast.arg))

/**
 * Чи вираз над колонками варіанта `k` має той самий сенс після зміни їхніх
 * типів: рівний текст цього ще не каже (`citext` у `text`). `columns` —
 * відповідь `columnsOf`.
 */
export function sameMeaning(
  c: Court,
  s: Sides,
  columns: readonly string[] | undefined,
  k: number,
  tree: Node | undefined
): boolean {
  if (columns === undefined || !everyTaken(c, s, columns)) return false
  const changed = columns
    .map((name) => typeChange(c, s, name, imageOf(c, s, name, k)!))
    .filter((t) => !sameType(t))
  return (
    changed.length === 0 ||
    (changed.every((t) => t.type === "wider") && comparesOnly(tree))
  )
}

export function renamedColumns(
  node: unknown,
  rename: (name: string) => string
): unknown {
  if (Array.isArray(node)) return node.map((n) => renamedColumns(n, rename))
  if (typeof node !== "object" || node === null) return node
  if ("ColumnRef" in node) {
    const name = columnField(
      (node.ColumnRef as { fields?: Node[] }).fields ?? []
    )
    return name === undefined
      ? node
      : { ColumnRef: { fields: [{ String: { sval: rename(name) } }] } }
  }
  return Object.fromEntries(
    Object.entries(node).map(([k, v]) => [k, renamedColumns(v, rename)])
  )
}

// Форма бажаного боку

export const desiredObjects = (
  c: Court,
  s: Sides,
  kind: "constraint" | "index"
): EquivalenceObject[] =>
  c.desiredRules.objects.filter(
    (o) =>
      o.kind === kind && o.schema === s.table.schema && o.table === s.table.to
  )

/** Тексти `CHECK` бажаної таблиці. */
export const desiredChecks = (c: Court, s: Sides): string[] =>
  desiredObjects(c, s, "constraint").flatMap((o) => {
    const [type, definition] = JSON.parse(o.key) as [string, string]
    return type === "c" ? [definition] : []
  })

/** Колонка обов'язкова в базі: сама чи правилом рядка `CHECK (… IS NOT NULL)`. */
export const required = (c: Court, s: Sides, column: string): boolean =>
  columnIn(s.now, column).notNull ||
  desiredChecks(c, s).some((definition) => {
    const tree = checkTree(definition, c.parse)
    if (tree === undefined || !("NullTest" in tree)) return false
    const { arg, nulltesttype } = tree.NullTest
    return (
      nulltesttype === "IS_NOT_NULL" &&
      arg !== undefined &&
      "ColumnRef" in arg &&
      columnField(arg.ColumnRef.fields ?? []) === column
    )
  })

/** Форма, у якій правило стало в повторі; `undefined` — не стало. */
export const keyOf = (o: ReplayOutcome | undefined): string | undefined =>
  o?.status === "object" ? o.object.key : undefined
