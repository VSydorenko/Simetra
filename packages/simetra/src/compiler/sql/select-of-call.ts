// Єдина форма С9: підзапит над викликом без аргументів. Три судді (`links`,
// `isActor`, `setAtom`) читають лише цей предикат, щоб форма не розходилася.

import { qualifiedName } from "./identity"

type Fields = readonly { String?: { sval?: string } }[] | undefined

// Дозвільні переліки ключів: решта (`FROM`, `WHERE`, `HAVING`, `LIMIT`,
// `DISTINCT`, `ORDER BY`, блокування, аргументи, модифікатори…) — інша форма.
const SELECT_KEYS: ReadonlySet<string> = new Set([
  "targetList",
  "limitOption",
  "op",
])
// `name` — псевдонім: `pg_get_expr` друкує `( SELECT f() AS f)`, а значення
// скалярного підзапиту від нього не залежить. `indirection` сюди не входить.
const TARGET_KEYS: ReadonlySet<string> = new Set(["val", "location", "name"])
const CALL_KEYS: ReadonlySet<string> = new Set([
  "funcname",
  "funcformat",
  "location",
])

const names = (fields: Fields): (string | undefined)[] =>
  (fields ?? []).map((f) => f.String?.sval)

/**
 * Кваліфікований виклик без аргументів і модифікаторів: `qualifiedName`
 * схеми й імені. Склеєні без лапок частини злили б `public."x.f"` з
 * `"public.x".f`, і атом однієї функції зарахувався б іншій.
 */
export function nullaryCall(value: unknown): string | undefined {
  const call = (value as { FuncCall?: Record<string, unknown> } | null)
    ?.FuncCall
  if (call === undefined) return undefined
  const parts = names(call.funcname as Fields)
  if (
    Object.keys(call).some((k) => !CALL_KEYS.has(k)) ||
    parts.length !== 2 ||
    parts.includes(undefined)
  ) {
    return undefined
  }
  return qualifiedName(...(parts as string[]))
}

/**
 * `SELECT <схема>.<ім'я>() [AS <псевдонім>]` і нічого більше: некорельований
 * `InitPlan` над функцією без аргументів. Повертає `qualifiedName` функції чи
 * `undefined`. Тип підзапиту (`EXPR_SUBLINK`, `ANY_SUBLINK`…) перевіряє
 * викликач.
 */
export function selectOfCall(select: unknown): string | undefined {
  if (typeof select !== "object" || select === null) return undefined
  const node = select as Record<string, unknown>
  if (
    Object.keys(node).some((k) => !SELECT_KEYS.has(k)) ||
    (node.op ?? "SETOP_NONE") !== "SETOP_NONE" ||
    (node.limitOption ?? "LIMIT_OPTION_DEFAULT") !== "LIMIT_OPTION_DEFAULT"
  ) {
    return undefined
  }
  const list = node.targetList
  if (!Array.isArray(list) || list.length !== 1) return undefined
  const target = (list[0] as { ResTarget?: Record<string, unknown> }).ResTarget
  if (
    target === undefined ||
    Object.keys(target).some((k) => !TARGET_KEYS.has(k))
  ) {
    return undefined
  }
  return nullaryCall(target.val)
}
