import type { CreateFunctionStmt } from "libpg-query"
import { ATTRIBUTE_BUILTINS } from "./builtin-functions"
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
  return [
    ...nodeAttributes(node),
    ...Object.values(node).flatMap(attributeNames),
  ]
}

/** Імена записів `x.f` самого вузла. */
export function nodeAttributes(node: Record<string, unknown>): string[] {
  const ref = node.ColumnRef as { fields?: unknown[] } | undefined
  const { indirection } = (node.A_Indirection ?? {}) as {
    indirection?: unknown[]
  }
  return [...(ref?.fields?.slice(1) ?? []), ...(indirection ?? [])].flatMap(
    (link) => (link as { String?: { sval?: string } }).String?.sval ?? []
  )
}

const BUILTINS: ReadonlySet<string> = new Set(ATTRIBUTE_BUILTINS)

/**
 * Записи `x.f` вузла, якими Postgres може кликати вбудовану `f`: `pg_catalog`
 * є в кожному шляху пошуку, тож порожній `search_path` їх не спиняє. Чи
 * дозволено виклик, каже суддя місця за тим самим правилом, що для `f(x)`.
 */
export function builtinAttributes(node: Record<string, unknown>): string[] {
  return nodeAttributes(node).filter((name) => BUILTINS.has(name))
}

/** Запис `x.f` з іменем вбудованої. */
export interface BuiltinAttribute {
  name: string
  /** `NEW.f` чи `OLD.f`: у функції тригера — поле рядка. */
  triggerRow: boolean
}

/** Записи `builtinAttributes` цілого дерева. */
export function treeBuiltinAttributes(value: unknown): BuiltinAttribute[] {
  if (Array.isArray(value)) return value.flatMap(treeBuiltinAttributes)
  if (typeof value !== "object" || value === null) return []
  const node = value as Record<string, unknown>
  const [first] =
    (node.ColumnRef as { fields?: { String?: { sval?: string } }[] })?.fields ??
    []
  const row = first?.String?.sval
  return [
    ...builtinAttributes(node).map((name) => ({
      name,
      triggerRow: row === "new" || row === "old",
    })),
    ...Object.values(node).flatMap(treeBuiltinAttributes),
  ]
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
