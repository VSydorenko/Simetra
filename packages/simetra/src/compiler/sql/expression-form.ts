import type { FillProblem } from "../diagnostics"
import type { SqlParser } from "./parse"

/*
 * Форма тексту, який рендер вставляє в оператор дослівно: рівно один вираз.
 * Дозвільний перелік полів дерева, а не перелік заборон: нова частина
 * `SELECT`, якої суддя не знає, відмовляє, а не проходить.
 */

/** Поля `SelectStmt` форми `SELECT <вираз> [FROM …]`; решта — інша форма. */
const PLAIN_SELECT: Readonly<Record<string, string | undefined>> = {
  targetList: undefined,
  fromClause: undefined,
  op: "SETOP_NONE",
  limitOption: "LIMIT_OPTION_DEFAULT",
}

type SelectProblem = Extract<
  FillProblem,
  "syntax" | "subquery" | "multipleStatements" | "multipleTargets"
>

const isRecordNode = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Єдиний `SELECT` тексту без інших частин, крім елементів і `FROM`. */
export function plainSelect(
  sql: string,
  parse: SqlParser
):
  | { targets: unknown[] | undefined; from: unknown[] | undefined }
  | { reason: SelectProblem } {
  const parsed = parse(sql)
  if (!parsed.ok) return { reason: "syntax" }
  if (parsed.statements.length !== 1) return { reason: "multipleStatements" }
  const select = (parsed.statements[0]!.stmt as { SelectStmt?: unknown })
    .SelectStmt
  if (!isRecordNode(select)) return { reason: "syntax" }
  for (const [field, value] of Object.entries(select)) {
    if (!Object.hasOwn(PLAIN_SELECT, field)) {
      // Об'єднання й CTE несуть другий запит; решта — інша форма оператора.
      return {
        reason:
          field === "withClause" || field === "larg" ? "subquery" : "syntax",
      }
    }
    const expected = PLAIN_SELECT[field]
    if (expected !== undefined && value !== expected) {
      return { reason: field === "op" ? "subquery" : "syntax" }
    }
  }
  return {
    targets: select.targetList as unknown[] | undefined,
    from: select.fromClause as unknown[] | undefined,
  }
}

/** Вираз єдиного елемента `SELECT` без псевдоніма. */
export function singleTarget(
  targets: unknown[] | undefined
): { value: unknown } | { reason: SelectProblem } {
  if (targets?.length !== 1) return { reason: "multipleTargets" }
  const target = (targets[0] as { ResTarget?: Record<string, unknown> })
    .ResTarget
  if (target === undefined || target.name !== undefined) {
    return { reason: "syntax" }
  }
  return { value: target.val }
}

/** Вираз тексту `SELECT <один вираз>` без `FROM`; інша форма — `undefined`. */
function selectedValue(sql: string, parse: SqlParser): unknown {
  const select = plainSelect(sql, parse)
  if ("reason" in select || select.from !== undefined) return undefined
  const target = singleTarget(select.targets)
  return "reason" in target ? undefined : target.value
}

/**
 * Чи текст — рівно один вираз у кожній формі, у якій його вставляє рендер. Без
 * дужок розбір бачить кілька елементів і дужку, закриту зсередини; у дужках —
 * псевдонім, `FROM` і коментар `--` без кінця рядка, який з'їв би хвіст
 * оператора.
 */
export function isSingleExpression(text: string, parse: SqlParser): boolean {
  return (
    selectedValue(`SELECT ${text}`, parse) !== undefined &&
    selectedValue(`SELECT (${text})`, parse) !== undefined
  )
}

/** Поля `ColumnDef` колонки, у якої є лише ім'я, тип і обмеження. */
const PLAIN_COLUMN: ReadonlySet<string> = new Set([
  "colname",
  "typeName",
  "is_local",
  "constraints",
  "location",
])

/**
 * Чи вираз лишається цілим у `DEFAULT <вираз> NOT NULL`. Рендер ставить його без
 * дужок, а граматика колонки бере тут вужчий вираз, ніж `SELECT`: `COLLATE`
 * після значення вона віддає колонці, `IS NULL` чи `AND` не розбирає.
 */
export function isColumnDefault(text: string, parse: SqlParser): boolean {
  const parsed = parse(`CREATE TABLE t (c text DEFAULT ${text} NOT NULL)`)
  if (!parsed.ok || parsed.statements.length !== 1) return false
  const create = (
    parsed.statements[0]!.stmt as {
      CreateStmt?: { tableElts?: { ColumnDef?: Record<string, unknown> }[] }
    }
  ).CreateStmt
  const column = create?.tableElts?.[0]?.ColumnDef
  if (create?.tableElts?.length !== 1 || column === undefined) return false
  const constraints = column.constraints as
    { Constraint?: { contype?: string } }[] | undefined
  return (
    Object.keys(column).every((field) => PLAIN_COLUMN.has(field)) &&
    constraints?.length === 2 &&
    constraints[0]!.Constraint?.contype === "CONSTR_DEFAULT" &&
    constraints[1]!.Constraint?.contype === "CONSTR_NOTNULL"
  )
}

/** Поля `TypeName` назви типу з модифікатором і вимірами масиву. */
const PLAIN_TYPE: ReadonlySet<string> = new Set([
  "names",
  "typmods",
  "typemod",
  "arrayBounds",
  "location",
])

/**
 * Скорочення граматики колонки, а не типи: Postgres розгортає їх у цілий тип,
 * послідовність, `DEFAULT` і `NOT NULL`, яких немає в моделі. Порівнює він саме
 * ім'я без схеми, тож лапки цього не змінюють.
 */
const SERIAL: ReadonlySet<unknown> = new Set([
  "smallserial",
  "serial2",
  "serial",
  "serial4",
  "bigserial",
  "serial8",
])

function isSerial(names: unknown): boolean {
  if (!Array.isArray(names) || names.length !== 1) return false
  const [name] = names as { String?: { sval?: string } }[]
  return SERIAL.has(name?.String?.sval)
}

/** Чи `CAST` розібрано як приведення самої константи `NULL` до назви типу. */
function castsNullToType(value: unknown): boolean {
  const cast = isRecordNode(value) ? value.TypeCast : undefined
  if (!isRecordNode(cast)) return false
  const constant = isRecordNode(cast.arg) ? cast.arg.A_Const : undefined
  if (!isRecordNode(constant) || constant.isnull !== true) return false
  const type = cast.typeName
  if (!isRecordNode(type)) return false
  // Модифікатор — константа чи ім'я (`geometry(Point,4326)`), як вимагає
  // Postgres: виклик у ньому не побачив би жоден суддя викликів.
  const modifiers = (type.typmods as unknown[] | undefined) ?? []
  return (
    !isSerial(type.names) &&
    Object.keys(type).every((field) => PLAIN_TYPE.has(field)) &&
    modifiers.every(
      (m) => isRecordNode(m) && ("A_Const" in m || "ColumnRef" in m)
    )
  )
}

/**
 * Чи текст — рівно одна назва типу. Дві форми з тієї самої причини, що й у
 * виразі: `::` бачить дужку, закриту зсередини, `CAST` — коментар `--` без
 * кінця рядка.
 */
export function isSingleType(text: string, parse: SqlParser): boolean {
  return (
    castsNullToType(selectedValue(`SELECT NULL::${text}`, parse)) &&
    castsNullToType(selectedValue(`SELECT CAST(NULL AS ${text})`, parse))
  )
}
