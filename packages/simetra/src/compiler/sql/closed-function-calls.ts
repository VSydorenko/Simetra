import type { Node } from "libpg-query"
import type { CustomTable, SqlUnitClass } from "simetra/model"
import { diagnostic, type Diagnostic } from "../diagnostics"
import type { ParsedObject } from "../stages/files"
import { isDeclaredTable } from "../stages/model"
import { hasEffectiveEmptySearchPath } from "./closed-forms"
import { isBuiltin } from "./command-context"
import { declaredExpressions } from "./custom-table-sql"
import { unitCalls } from "./dependencies"
import { isExpressionUnit } from "./expression-calls"
import { routineBody } from "./function-body"
import { attributeNames, callableAsAttribute } from "./heads"
import { qualifiedName } from "./identity"
import type { SqlParser } from "./parse"
import type { PlpgsqlParser } from "./plpgsql"
import type { PolicyFunctions } from "./policy-functions"
import type { VerbatimUnit } from "./units"

/*
 * Виклики закритих функцій (спека декларацій функцій §5.8, ADR-0194,
 * рішення 3). Закрита схема захищає свої функції лише від запиту, який мусить
 * назвати ім'я. Подання, тригер чи функція, що вже розв'язали ім'я, виконали б
 * їх для ролі, яка схеми не бачить, тож правило одне й питає лише місце
 * функції: її кличуть дослівні політики й функції тієї самої схеми.
 */

/**
 * Де судяться виклики одиниці кожного класу: `unit` — у її дереві й тілі,
 * інакше — чому за одиницею класу не судять. Повний `Record`: новий клас одиниці без
 * рішення тут не проходить перевірки типів.
 */
export const CLOSED_CALL_CLASSES: Readonly<
  Record<SqlUnitClass, "unit" | { none: string }>
> = {
  function: "unit",
  procedure: "unit",
  aggregate: "unit",
  trigger: "unit",
  view: "unit",
  materializedView: "unit",
  domain: "unit",
  publication: "unit",
  movementQuery: {
    none: "обгортка згенерована: запит автора судиться в блоці документа",
  },
  policy: { none: "дозволений викликач: заради нього функція й існує" },
  grant: { none: "називає функцію ціллю, а не кличе" },
  defaultPrivileges: { none: "привілей, а не SQL, що виконується" },
  comment: { none: "називає функцію ціллю, а не кличе" },
  extension: { none: "виразів застосунку не має" },
  sequence: { none: "опції — числа" },
  sequenceOwnedBy: { none: "зв'язок власності, SQL не виконує" },
  replicaIdentity: { none: "властивість реплікації, SQL не виконує" },
  functionSettings: {
    none: "опції функції: їхній `search_path` читає суд її тіла",
  },
}

/**
 * Які некваліфіковані імена дерева судяться. `none` — шлях порожній, тож ім'я
 * розв'язується лише в `pg_catalog`. `builtin` — лише імена вбудованих: решту
 * вже відмовляє дозвільний перелік тіла чи виразу, і друга діагностика на той
 * самий виклик була б шумом. `any` — шлях сесії без іншого судді. Схеми шляху
 * не розбираються: збіг за ім'ям у будь-якій схемі (fail-closed).
 */
type Unqualified = "none" | "builtin" | "any"

interface Source {
  tree: unknown
  unqualified: Unqualified
}

interface FunctionTree {
  options?: { DefElem?: { defname?: string } }[]
  sql_body?: unknown
}

/**
 * Дерева функції чи процедури. Значення параметрів за замовчуванням і тіло
 * `BEGIN ATOMIC` Postgres зв'язує під час створення за шляхом сесії, тож
 * порожній `search_path` функції закриває лише рядкове тіло.
 */
function routineSources(
  unit: VerbatimUnit,
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): Source[] {
  const fn = (unit.tree as { CreateFunctionStmt: FunctionTree })
    .CreateFunctionStmt
  const { sql_body: atomic, ...signature } = fn
  const empty = hasEffectiveEmptySearchPath(unit, units)
  const shell: Source = {
    tree: {
      CreateFunctionStmt: {
        ...signature,
        options: (fn.options ?? []).filter((o) => o.DefElem?.defname !== "as"),
      },
    },
    unqualified: "builtin",
  }
  // Перелік тіла судить і `BEGIN ATOMIC` за шляхом функції: з порожнім він
  // некваліфікованого виклику не бачить.
  if (atomic !== undefined)
    return [shell, { tree: atomic, unqualified: empty ? "any" : "builtin" }]
  const body = routineBody(unit.tree as Node, unit.sql, parse, plpgsql)
  const unqualified: Unqualified = empty ? "none" : "builtin"
  return [
    shell,
    ...body.statements.map(({ stmt }) => ({ tree: stmt, unqualified })),
    ...textSources(
      body.values.map((v) => v.text),
      parse,
      unqualified
    ),
  ]
}

/** Розібрані тексти; нерозбірний уже відмовив його власний суддя. */
function textSources(
  texts: readonly string[],
  parse: SqlParser,
  unqualified: Unqualified
): Source[] {
  return texts.flatMap((text) => {
    const parsed = parse(text)
    return parsed.ok
      ? parsed.statements.map(({ stmt }) => ({ tree: stmt, unqualified }))
      : []
  })
}

/** Класи одиниць, що ділять простір `pg_proc`. */
const ROUTINES: ReadonlySet<SqlUnitClass> = new Set([
  "function",
  "procedure",
  "aggregate",
])

/** Закрита функція, яку кличуть. */
interface Callee {
  schema: string
  name: string
  /**
   * Чим іще міг бути збіг за голим іменем: вбудованою функцією чи колонкою
   * (запис `x.f`). Підказка називає вихід для хибного збігу.
   */
  bare?: "builtin" | "attribute"
}

export interface ClosedFunctionCallsInput {
  units: readonly VerbatimUnit[]
  objects: readonly ParsedObject[]
  defaultSchema: string
  policies: PolicyFunctions
  parse: SqlParser
  plpgsql: PlpgsqlParser
}

/**
 * `sql.closed-function-call`: одна діагностика на пару «хто кличе — кого
 * кличуть».
 *
 * Закриті — кожна функція закритої схеми й кожна функція політики, також
 * відхилена й у відкритій схемі: інакше автор спершу переносив би її, а тоді
 * діставав другу хвилю помилок. Тому у відкритій схемі сусід, який сам не
 * функція політики, її не кличе: з нею він не переїде. Подання, тригер чи
 * процедура тієї самої схеми — не виняток: їх виконує роль, яка схеми не бачить.
 */
export function checkClosedFunctionCalls(
  input: ClosedFunctionCallsInput
): Diagnostic[] {
  const { units, objects, defaultSchema, policies, parse, plpgsql } = input
  if (policies.candidates.length === 0) return []
  const candidates = new Set(policies.candidates)
  const byName = new Map<string, VerbatimUnit[]>()
  for (const unit of units)
    if (
      candidates.has(unit) ||
      (ROUTINES.has(unit.class) && policies.closedSchemas.has(unit.schema))
    )
      byName.set(unit.name, [...(byName.get(unit.name) ?? []), unit])

  /** Кого кличуть дерева; `own` — схема, функції якої викликачеві дозволено. */
  const callees = (
    sources: readonly Source[],
    own?: string
  ): Iterable<Callee> => {
    const found = new Map<string, Callee>()
    const add = ({ schema, name }: VerbatimUnit, match?: Callee["bare"]) => {
      if (schema === own) return
      const key = qualifiedName(schema, name)
      const bare = found.get(key)?.bare ?? match
      found.set(key, { schema, name, ...(bare === undefined ? {} : { bare }) })
    }
    for (const { tree, unqualified } of sources) {
      for (const call of unitCalls({ tree }, parse)) {
        const builtin = call.schema === undefined && isBuiltin(call.name)
        if (
          call.schema === undefined &&
          (unqualified === "none" || (unqualified === "builtin" && !builtin))
        )
          continue
        for (const fn of byName.get(call.name) ?? [])
          if (call.schema === undefined || fn.schema === call.schema)
            add(fn, builtin ? "builtin" : undefined)
      }
      if (unqualified === "none") continue
      for (const name of attributeNames(tree))
        for (const fn of byName.get(name) ?? [])
          if (callableAsAttribute(fn)) add(fn, "attribute")
    }
    return found.values()
  }

  const report = (
    file: string,
    pointer: string,
    unit: string,
    line: number | undefined,
    found: Iterable<Callee>
  ): Diagnostic[] =>
    [...found].map(({ schema, name, bare }) =>
      diagnostic("sql.closed-function-call", file, pointer, {
        schema,
        name,
        function: `${schema}.${name}`,
        unit,
        ...(bare === undefined ? {} : { bare }),
        ...(line === undefined ? {} : { line }),
      })
    )

  const ofUnits = units.flatMap((unit) => {
    if (CLOSED_CALL_CLASSES[unit.class] !== "unit") return []
    const routine = unit.class === "function" || unit.class === "procedure"
    const sources = routine
      ? routineSources(unit, units, parse, plpgsql)
      : [
          {
            tree: unit.tree,
            unqualified: isExpressionUnit(unit)
              ? ("builtin" as const)
              : ("any" as const),
          },
        ]
    const mayCallOwn =
      unit.class === "function" &&
      (policies.closedSchemas.has(unit.schema) || candidates.has(unit))
    return report(
      unit.file,
      "",
      unit.identity,
      unit.line,
      callees(sources, mayCallOwn ? unit.schema : undefined)
    )
  })
  const ofBlocks = objects.flatMap((object) =>
    (object.movementBlocks ?? []).flatMap((block) =>
      report(
        block.file,
        "",
        `the movement query into ${block.register}`,
        block.line,
        callees(textSources([block.sql], parse, "none"))
      )
    )
  )
  const ofTables = objects.filter(isDeclaredTable).flatMap((object) => {
    const table = object.data as CustomTable
    const name = `${table.schema ?? defaultSchema}.${table.physicalName}`
    return declaredExpressions(table).flatMap(({ pointer, text }) =>
      report(
        object.file,
        pointer,
        name,
        undefined,
        callees(textSources([`SELECT (${text})`], parse, "builtin"))
      )
    )
  })
  return [...ofUnits, ...ofBlocks, ...ofTables]
}
