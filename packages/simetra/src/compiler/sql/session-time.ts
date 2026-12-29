import { diagnostic, type Diagnostic } from "../diagnostics"
import { fixesSetting } from "./closed-forms"
import { builtinName, stringLiteral, type FuncCallNode } from "./heads"
import type { SqlParser } from "./parse"
import type { PlpgsqlParser } from "./plpgsql"
import { sqlBodyText } from "./query-shape"
import { reachableUnits } from "./reads"
import type { VerbatimUnit } from "./units"

/**
 * Скільки аргументів має виклик, що рахує день чи час у зоні сесії. Перелік
 * назв, без доказу типів: це порада, і зайва нікому не шкодить.
 */
const DAY_CALLS: ReadonlyMap<string, number> = new Map([
  ["to_char", 2],
  ["date_trunc", 2],
  ["extract", 2],
  ["date_part", 2],
  ["age", 1],
])
const DAY_TYPES: ReadonlySet<string> = new Set(["date", "time", "timestamp"])

function some(
  value: unknown,
  test: (node: Record<string, unknown>) => boolean
): boolean {
  if (Array.isArray(value)) return value.some((v) => some(v, test))
  if (typeof value !== "object" || value === null) return false
  const node = value as Record<string, unknown>
  return test(node) || Object.values(node).some((v) => some(v, test))
}

/** `x AT TIME ZONE '<літерал>'`: зону названо, сесія її не змінить. */
const namesZone = ({ FuncCall }: Record<string, unknown>) => {
  const call = FuncCall as FuncCallNode | undefined
  return (
    builtinName(call?.funcname) === "timezone" &&
    stringLiteral(call?.args?.[0]) !== undefined
  )
}

function countsDay(node: Record<string, unknown>): boolean {
  const value = node.SQLValueFunction as { op?: string } | undefined
  if (/^SVFOP_(CURRENT_DATE|LOCALTIME)/.test(value?.op ?? "")) return true
  const cast = node.TypeCast as
    | { arg?: unknown; typeName?: { names?: FuncCallNode["funcname"] } }
    | undefined
  const call = node.FuncCall as FuncCallNode | undefined
  const counts =
    (DAY_TYPES.has(builtinName(cast?.typeName?.names) ?? "") &&
      stringLiteral(cast?.arg) === undefined) ||
    (call !== undefined &&
      DAY_CALLS.get(builtinName(call.funcname) ?? "") ===
        (call.args ?? []).length)
  return counts && !some(node, namesZone)
}

/**
 * Порада `sql.head-settings`: корінь голови (функція множини скоупу, значень
 * виміру, політики) рахує день чи час — сам чи через те, що кличе, — а зони не
 * ставить. Транзакція платформи ставить UTC, а зовнішній логін (ADR-0160) —
 * власну, тож відповідь функції залежала б від нього.
 */
export function checkSessionTime(
  heads: readonly VerbatimUnit[],
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): Diagnostic[] {
  const reads = (unit: VerbatimUnit) =>
    some([unit.tree, parse(sqlBodyText(unit) ?? "")], countsDay)
  return heads.flatMap((head) => {
    if (fixesSetting(head, "TimeZone")) return []
    const reached = reachableUnits(head, units, parse, plpgsql)
    const reader = [head, ...reached].find(reads)
    if (reader === undefined) return []
    return [
      diagnostic("sql.head-settings", head.file, "", {
        function: `${head.schema}.${head.name}`,
        line: head.line,
        ...(reader === head
          ? {}
          : { through: `${reader.schema}.${reader.name}` }),
      }),
    ]
  })
}
