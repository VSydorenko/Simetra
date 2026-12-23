import type { Node } from "libpg-query"
import type { CustomTable, Project, SqlUnitClass } from "simetra/model"
import type { ParsedObject } from "../stages/files"
import { isDeclaredTable } from "../stages/model"
import { hasEffectiveEmptySearchPath } from "./closed-forms"
import { isBuiltin } from "./command-context"
import { declaredExpressions } from "./custom-table-sql"
import { unitCalls, type ReferencedName } from "./dependencies"
import { isExpressionUnit } from "./expression-calls"
import { routineBody } from "./function-body"
import { attributeNames } from "./attribute-names"
import type { SqlParser } from "./parse"
import type { PlpgsqlParser } from "./plpgsql"
import type { VerbatimUnit } from "./units"

/*
 * Що таке виклик у SQL застосунку — один перелік для суддів, які питають, кого
 * кличе місце: виклик `f(x)` і запис `x.f`, яким Postgres теж кличе `f`. Місця —
 * одиниці, блоки рухів і вирази прийнятих таблиць.
 */

/**
 * Де судяться виклики одиниці кожного класу: `unit` — у її дереві й тілі,
 * інакше — чому за одиницею класу не судять. Повний `Record`: новий клас одиниці без
 * рішення тут не проходить перевірки типів.
 */
export const CALLER_CLASSES: Readonly<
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
  policy: "unit",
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

/**
 * Розібрані тексти; нерозбірний уже відмовив його власний суддя: текст тіла —
 * `checkFunctionBodies`, блок рухів — `checkLinks`, вираз прийнятої таблиці —
 * `checkDeclaredForms`.
 */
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

/** Один виклик місця; кваліфікованим `x.f` не буває. */
export interface SiteCall extends ReferencedName {
  form: "call" | "attribute"
  /** Некваліфікований виклик з іменем вбудованої функції. */
  builtin: boolean
}

/** Місце SQL застосунку з його викликами. */
export interface CallSite {
  kind: "unit" | "movements" | "table"
  file: string
  pointer: string
  /** Як місце називає діагностика. */
  unit: string
  line?: number
  /** Лише `unit`. */
  caller?: VerbatimUnit
  calls: readonly SiteCall[]
}

function callsIn(sources: readonly Source[], parse: SqlParser): SiteCall[] {
  return sources.flatMap(({ tree, unqualified }) => [
    ...unitCalls({ tree }, parse).flatMap((call): SiteCall[] => {
      const builtin = call.schema === undefined && isBuiltin(call.name)
      return call.schema === undefined &&
        (unqualified === "none" || (unqualified === "builtin" && !builtin))
        ? []
        : [{ ...call, form: "call", builtin }]
    }),
    ...(unqualified === "none"
      ? []
      : attributeNames(tree).map((name): SiteCall => ({
          name,
          form: "attribute",
          builtin: false,
        }))),
  ])
}

/** Кожне місце, де SQL застосунку кличе функції. */
export function callSites(input: {
  units: readonly VerbatimUnit[]
  objects: readonly ParsedObject[]
  project: Project
  parse: SqlParser
  plpgsql: PlpgsqlParser
}): CallSite[] {
  const { units, objects, project, parse, plpgsql } = input
  const ofUnits = units.flatMap((unit): CallSite[] => {
    if (CALLER_CLASSES[unit.class] !== "unit") return []
    const sources =
      unit.class === "function" || unit.class === "procedure"
        ? routineSources(unit, units, parse, plpgsql)
        : [
            {
              tree: unit.tree,
              unqualified: isExpressionUnit(unit)
                ? ("builtin" as const)
                : ("any" as const),
            },
          ]
    return [
      {
        kind: "unit",
        file: unit.file,
        pointer: "",
        unit: unit.identity,
        line: unit.line,
        caller: unit,
        calls: callsIn(sources, parse),
      },
    ]
  })
  const ofBlocks = objects.flatMap((object) =>
    (object.movementBlocks ?? []).map((block): CallSite => ({
      kind: "movements",
      file: block.file,
      pointer: "",
      unit: `the movement query into ${block.register}`,
      line: block.line,
      calls: callsIn(textSources([block.sql], parse, "none"), parse),
    }))
  )
  const ofTables = objects.filter(isDeclaredTable).flatMap((object) => {
    const table = object.data as CustomTable
    const unit = `${table.schema ?? project.defaultSchema}.${table.physicalName}`
    return declaredExpressions(table).map(({ pointer, text }): CallSite => ({
      kind: "table",
      file: object.file,
      pointer,
      unit,
      calls: callsIn(
        textSources([`SELECT (${text})`], parse, "builtin"),
        parse
      ),
    }))
  })
  return [...ofUnits, ...ofBlocks, ...ofTables]
}
