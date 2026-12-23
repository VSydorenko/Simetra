import type { CreateFunctionStmt } from "libpg-query"
import { requiredArguments, inputArgumentTypes, type SqlUnit } from "./units"

/**
 * Імена записів `x.f` і `(x).f`: Postgres читає їх і як колонку, і як виклик
 * `f(x)`. Кожен рядок ланцюжка, а не лише останній: у `(d).g[1]`, `(d).g.id` і
 * `(d).g.*` викликом є `g`, за яким іде ще ланка. У `ColumnRef` перший рядок —
 * псевдонім, параметр чи схема, а не виклик; середній теж беремо, бо в
 * `LANGUAGE sql` запис `p.g.*` кличе `g(p)`.
 */
export function attributeNames(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(attributeNames)
  if (typeof value !== "object" || value === null) return []
  const node = value as Record<string, unknown>
  const ref = node.ColumnRef as { fields?: unknown[] } | undefined
  const { indirection } = (node.A_Indirection ?? {}) as {
    indirection?: unknown[]
  }
  const found = [
    ...(ref?.fields?.slice(1) ?? []),
    ...(indirection ?? []),
  ].flatMap(
    (link) => (link as { String?: { sval?: string } }).String?.sval ?? []
  )
  return [...found, ...Object.values(node).flatMap(attributeNames)]
}

/**
 * Чи кличе підпрограму запис `x.f`: агрегат або функція, що має вхідний
 * параметр і не більше одного обов'язкового — решту доповнюють `DEFAULT` і
 * `VARIADIC`. Типу параметра не звіряємо: у `LANGUAGE sql` запис `p.f` кличе
 * `f(p)` і для скалярного `p`.
 */
export function callableAsAttribute(
  unit: Pick<SqlUnit, "class" | "tree">
): boolean {
  if (unit.class === "aggregate") return true
  const fn = (unit.tree as { CreateFunctionStmt?: CreateFunctionStmt })
    .CreateFunctionStmt
  return (
    fn !== undefined &&
    inputArgumentTypes(fn).length > 0 &&
    requiredArguments(fn) <= 1
  )
}
