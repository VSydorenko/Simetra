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
