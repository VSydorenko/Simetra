import { diagnostic, type Diagnostic } from "../diagnostics"
import { fixesSetting } from "./closed-forms"
import { builtinName, stringLiteral, type FuncCallNode } from "./heads"
import type { SqlParser } from "./parse"
import type { PlpgsqlParser } from "./plpgsql"
import { sqlBodyText } from "./query-shape"
import { reachableUnits } from "./reads"
import type { VerbatimUnit } from "./units"

/*
 * Порада `sql.head-settings`: голова рахує день, час чи текст дати й не фіксує
 * часової зони. У транзакції платформи зону ставить сама платформа
 * (`docs/architecture/server-transaction.md` «Рядок режиму»), а зовнішній логін
 * (ADR-0160) ставить налаштування сам, тож відповідь функції залежала б від
 * нього.
 */

/**
 * `SQLValueFunction` у місцевому часі сесії: дата чи час «зараз» залежать
 * від `TimeZone`, який ставить клієнт (`Prefer: timezone` PostgREST), а
 * `current_timestamp` — абсолютний момент і лишається дозволеним.
 */
const LOCAL_TIME_VALUES: ReadonlySet<string> = new Set([
  "SVFOP_CURRENT_DATE",
  "SVFOP_CURRENT_TIME",
  "SVFOP_CURRENT_TIME_N",
  "SVFOP_LOCALTIME",
  "SVFOP_LOCALTIME_N",
  "SVFOP_LOCALTIMESTAMP",
  "SVFOP_LOCALTIMESTAMP_N",
])

/**
 * Типи місцевого часу: перетворення `timestamptz` у них читає `TimeZone`;
 * `timetz` (`time with time zone`) бере зсув зони сесії.
 */
const LOCAL_TIME_TYPES: ReadonlySet<string> = new Set([
  "date",
  "time",
  "timetz",
  "timestamp",
])

/**
 * Літерал дати й часу ISO 8601 (`YYYY-MM-DD[ T]hh:mm…`): інший порядок
 * (`'01-02-2026'`) читає `DateStyle`, слова (`'today'`, `'now'`) — зона сесії.
 * `timetz` і `timestamptz` без явного зсуву беруть зсув зони сесії, тож для
 * них зсув обов'язковий.
 */
function isoLiteral(text: string, type: string): boolean {
  const match =
    /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/.exec(
      text
    )
  return match !== null && (!ZONED_TYPES.has(type) || match[1] !== undefined)
}

/** Типи з зоною: літерал без зсуву Postgres читає в зоні сесії. */
const ZONED_TYPES: ReadonlySet<string> = new Set(["timetz", "timestamptz"])

/** `A_Expr` зсуву моменту: `now() - interval '1 day'`. */
interface ShiftNode {
  name?: FuncCallNode["funcname"]
  lexpr?: unknown
  rexpr?: { TypeCast?: { typeName?: { names?: FuncCallNode["funcname"] } } }
}

/** `SQLValueFunction` абсолютного моменту: `current_timestamp[(n)]`. */
const MOMENT_VALUES: ReadonlySet<string> = new Set([
  "SVFOP_CURRENT_TIMESTAMP",
  "SVFOP_CURRENT_TIMESTAMP_N",
])

/** Вбудовані без аргументів, що повертають `timestamptz` — абсолютний момент. */
const MOMENT_FUNCTIONS: ReadonlySet<string> = new Set([
  "now",
  "statement_timestamp",
  "transaction_timestamp",
  "clock_timestamp",
])

/**
 * Вираз, тип якого доведено `timestamptz`: `current_timestamp`, `now()` і
 * споріднені без аргументів, літерал ISO з явним зсувом, приведений до
 * `timestamptz`, чи такий момент плюс або мінус інтервал. Типів решти виразів
 * компілятор не знає.
 */
function provablyTimestamptz(value: unknown): boolean {
  const shift = (value as { A_Expr?: ShiftNode })?.A_Expr
  if (shift !== undefined) {
    const operator = shift.name?.at(-1)?.String?.sval
    const cast = shift.rexpr?.TypeCast
    return (
      (operator === "+" || operator === "-") &&
      builtinName(cast?.typeName?.names) === "interval" &&
      provablyTimestamptz(shift.lexpr)
    )
  }
  const moment = (value as { SQLValueFunction?: { op?: string } })
    ?.SQLValueFunction
  if (moment?.op !== undefined) return MOMENT_VALUES.has(moment.op)
  const call = (value as { FuncCall?: FuncCallNode })?.FuncCall
  if (call !== undefined) {
    const name = builtinName(call.funcname)
    return (
      name !== undefined &&
      MOMENT_FUNCTIONS.has(name) &&
      (call.args ?? []).length === 0
    )
  }
  const cast = (
    value as {
      TypeCast?: {
        arg?: unknown
        typeName?: { names?: FuncCallNode["funcname"] }
      }
    }
  )?.TypeCast
  if (cast === undefined) return false
  const text = stringLiteral(cast.arg)
  return (
    builtinName(cast.typeName?.names) === "timestamptz" &&
    text !== undefined &&
    isoLiteral(text, "timestamptz")
  )
}

/**
 * Значення, перетворення якого в тип часу `type` не залежить від
 * `TimeZone` і `DateStyle`: `NULL`, літерал ISO (`isoLiteral`),
 * `<доведено timestamptz> AT TIME ZONE '<літерал>'` (результат —
 * `timestamp`, без зони сесії), а для `timestamptz` — і сам вираз, доведено
 * `timestamptz`. `AT TIME ZONE` над `timestamp` повертає `timestamptz`, яке
 * наступне перетворення знову читає в зоні сесії, тож типів, яких компілятор
 * не знає, — fail-closed.
 */
function zoneFree(value: unknown, type: string): boolean {
  const constant = (value as { A_Const?: { isnull?: boolean } })?.A_Const
  if (constant?.isnull === true) return true
  const text = stringLiteral(value)
  if (text !== undefined) return isoLiteral(text, type)
  if (type === "timestamptz") return provablyTimestamptz(value)
  const call = (value as { FuncCall?: FuncCallNode })?.FuncCall
  return (
    type !== "timetz" &&
    call !== undefined &&
    builtinName(call.funcname) === "timezone" &&
    call.args?.length === 2 &&
    stringLiteral(call.args[0]) !== undefined &&
    provablyTimestamptz(call.args[1])
  )
}

/**
 * Чи вузол читає часову зону сесії — за іменами: місцевий час «зараз»,
 * перетворення в тип місцевого часу без `AT TIME ZONE '<літерал>'` над доведено
 * `timestamptz`, перетворення в `timestamptz` того, що не має зони (`zoneFree`),
 * і текст моменту.
 */
function timeZoneRead(node: Record<string, unknown>): boolean {
  const value = node.SQLValueFunction as { op?: string } | undefined
  if (value?.op !== undefined && LOCAL_TIME_VALUES.has(value.op)) return true
  const cast = node.TypeCast as
    | { arg?: unknown; typeName?: { names?: FuncCallNode["funcname"] } }
    | undefined
  if (cast !== undefined) {
    const type = builtinName(cast.typeName?.names)
    if (type === "text" || type === "varchar")
      return provablyTimestamptz(cast.arg)
    return (
      type !== undefined &&
      (LOCAL_TIME_TYPES.has(type) || type === "timestamptz") &&
      !zoneFree(cast.arg, type)
    )
  }
  const call = node.FuncCall as FuncCallNode | undefined
  const name = call === undefined ? undefined : builtinName(call.funcname)
  if (call === undefined || name === undefined) return false
  const args = call.args ?? []
  // `AT LOCAL` — `timezone(x)` з одним аргументом: зона сесії.
  if (name === "timezone") return args.length === 1
  // Перетворення в `timestamptz` значення без зони (`timestamp`, `date`,
  // літерал без зсуву) читає зону сесії так само.
  if (LOCAL_TIME_TYPES.has(name) || name === "timestamptz") {
    return !(args.length === 1 && zoneFree(args[0], name))
  }
  // Момент — текстом, з тексту й частинами та вік від сьогодні.
  if (name === "to_char") return provablyTimestamptz(args[0])
  if (name === "to_timestamp") return args.length === 2
  if (name === "make_timestamptz") return args.length === 6
  if (name === "age") return args.length === 1
  if (name === "extract" || name === "date_part") {
    return stringLiteral(args[0]) !== "epoch" && !zoneFree(args[1], "timestamp")
  }
  // Без третього аргументу-зони `date_trunc` над `timestamptz` і
  // `date_add`/`date_subtract` беруть зону сесії.
  if (name === "date_trunc") {
    if (args.length === 3) return stringLiteral(args[2]) === undefined
    return !zoneFree(args[1], "timestamp")
  }
  if (name === "date_add" || name === "date_subtract") {
    return !(args.length === 3 && stringLiteral(args[2]) !== undefined)
  }
  return false
}

function readsTimeZone(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(readsTimeZone)
  if (typeof value !== "object" || value === null) return false
  const node = value as Record<string, unknown>
  return timeZoneRead(node) || Object.values(node).some(readsTimeZone)
}

/**
 * `sql.head-settings` на кожному корені голови — функції множини скоупу,
 * функції значень виміру, функції політики, — яка сама чи через те, що кличе,
 * читає часову зону сесії, а зони літералом не ставить. Налаштування кореня діє
 * й у функціях, які він кличе.
 */
export function checkSessionTime(
  heads: readonly VerbatimUnit[],
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): Diagnostic[] {
  const reads = (unit: VerbatimUnit) => {
    const body = sqlBodyText(unit)
    const parsed = body === undefined ? undefined : parse(body)
    return (
      readsTimeZone(unit.tree) ||
      (parsed?.ok === true && readsTimeZone(parsed.statements))
    )
  }
  return heads.flatMap((head) => {
    if (fixesSetting(head, "TimeZone")) return []
    const reader = [head, ...reachableUnits(head, units, parse, plpgsql)].find(
      reads
    )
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
