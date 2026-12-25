import {
  compile,
  type CompileResult,
  type CompiledModel,
} from "simetra/compiler"
import { uuid } from "../helpers"
import { loadSqlParser, type SqlParser } from "../../sql/parse"
import {
  functionBodyText,
  loadPlpgsqlParser,
  type PlpgsqlParser,
} from "../../sql/plpgsql"

/**
 * Обхід дерева згенерованого SQL з областю видимості: які голі імена
 * оператор ставить там, де видно колонки застосунку. Одне правило для
 * параметрів, змінних і рядка цілком: усі вони програють або змагаються з
 * однойменною колонкою.
 */

type Node = Record<string, unknown>
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null

export interface BareName {
  name: string
  /** `row` — псевдонім як рядок цілком, `variable` — параметр чи змінна. */
  use: "row" | "variable"
}

interface Scope {
  /** Псевдоніми відношень і підзапитів, видимі тут. */
  rows: ReadonlySet<string>
  /** Видно колонки таблиці застосунку. */
  application: boolean
}

export interface NameRules {
  variables: ReadonlySet<string>
  /** Таблиця, чиї колонки називає застосунок. */
  isApplicationTable(schema: string | undefined, name: string): boolean
}

const EMPTY: Scope = { rows: new Set(), application: false }

/** Псевдоніми рівня; скалярна функція — не рядок таблиці. */
function rowAliases(from: unknown): string[] {
  if (Array.isArray(from)) return from.flatMap(rowAliases)
  if (!isNode(from)) return []
  if (isNode(from.JoinExpr))
    return [from.JoinExpr.larg, from.JoinExpr.rarg].flatMap(rowAliases)
  const item = from.RangeVar ?? from.RangeSubselect ?? from
  if (!isNode(item)) return []
  const alias = isNode(item.alias) ? item.alias.aliasname : item.relname
  return typeof alias === "string" ? [alias] : []
}

const names = (list: unknown): string[] =>
  Array.isArray(list)
    ? list.flatMap((item) => {
        const text = isNode(item) && isNode(item.String) ? item.String.sval : 0
        return typeof text === "string" ? [text] : []
      })
    : []

/**
 * Джерело рівня читає таблицю застосунку — прямо, підзапитом чи рядком її
 * типу (`NULL::<таблиця>`). Підзапит судиться цілим: зайва суворість дешевша
 * за пропущену колонку, яку він віддає назовні.
 */
function readsApplication(value: unknown, rules: NameRules): boolean {
  if (Array.isArray(value)) return value.some((v) => readsApplication(v, rules))
  if (!isNode(value)) return false
  if (
    typeof value.relname === "string" &&
    rules.isApplicationTable(
      typeof value.schemaname === "string" ? value.schemaname : undefined,
      value.relname
    )
  )
    return true
  if (isNode(value.typeName)) {
    const [schema, name] = names(value.typeName.names)
    if (name !== undefined && rules.isApplicationTable(schema, name))
      return true
  }
  return Object.values(value).some((v) => readsApplication(v, rules))
}

export function bareNames(
  value: unknown,
  rules: NameRules,
  scope: Scope = EMPTY
): BareName[] {
  if (Array.isArray(value))
    return value.flatMap((v) => bareNames(v, rules, scope))
  if (!isNode(value)) return []
  if (isNode(value.ColumnRef)) {
    const fields = value.ColumnRef.fields as unknown[]
    const [name] = names(fields)
    if (fields.length !== 1 || name === undefined) return []
    if (scope.rows.has(name)) return [{ name, use: "row" }]
    return scope.application && rules.variables.has(name)
      ? [{ name, use: "variable" }]
      : []
  }
  const inner = (...sources: unknown[]): Scope => ({
    rows: new Set([...scope.rows, ...sources.flatMap(rowAliases)]),
    application:
      scope.application || sources.some((s) => readsApplication(s, rules)),
  })
  if (isNode(value.InsertStmt)) {
    // Рядок цілі видно лише в `ON CONFLICT` і `RETURNING`.
    const { relation, onConflictClause, returningList, ...source } =
      value.InsertStmt
    const target = inner(relation)
    return [
      ...bareNames(source, rules, scope),
      ...bareNames([onConflictClause, returningList], rules, target),
    ]
  }
  // `ON CONFLICT (<колонка>)` псевдоніма не приймає, а ім'я шукає і серед змінних.
  if (isNode(value.IndexElem) && typeof value.IndexElem.name === "string") {
    const { name } = value.IndexElem
    return scope.application && rules.variables.has(name)
      ? [{ name, use: "variable" }]
      : []
  }
  const here = inner(value.fromClause, value.usingClause, value.relation)
  return Object.values(value).flatMap((v) => bareNames(v, rules, here))
}

/** Оператори функції й імена, які її тіло бачить як змінні. */
export function functionNames(
  sql: string,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): { statements: unknown[]; variables: Set<string> } {
  const trees = (text: string) => {
    const parsed = parse(text)
    if (!parsed.ok) throw new Error(`does not parse: ${text}`)
    return parsed.statements.map((s) => s.stmt)
  }
  const [create] = trees(sql) as [{ CreateFunctionStmt?: Node }]
  const parameters = (create.CreateFunctionStmt?.parameters ?? []) as {
    FunctionParameter: { name?: string; mode?: string }
  }[]
  const body = plpgsql(sql)
  if (!body.ok) throw new Error(body.message)
  if (body.fn === undefined) {
    const text = functionBodyText(sql)
    return {
      statements: text === undefined ? [create] : trees(text),
      // Колонка виходу SQL-функції в тілі не видна.
      variables: new Set(
        parameters.flatMap(({ FunctionParameter: p }) =>
          p.name === undefined || p.mode === "FUNC_PARAM_TABLE" ? [] : [p.name]
        )
      ),
    }
  }
  return {
    statements: body.fn.statements.flatMap((s) =>
      s.expressions.flatMap((e) =>
        trees(
          e.parseMode === 0
            ? e.query
            : `SELECT ${e.parseMode >= 3 ? e.query.slice(e.query.indexOf(":=") + 2) : e.query}`
        )
      )
    ),
    variables: new Set(
      body.fn.variables.filter((v) => v.kind !== "recfield").map((v) => v.name)
    ),
  }
}

/** Псевдоніми, видимі в операторах, — імена, що їх поле може повторити. */
export function aliasesOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(aliasesOf)
  if (!isNode(value)) return []
  return [
    ...(typeof value.aliasname === "string" ? [value.aliasname] : []),
    ...Object.values(value).flatMap(aliasesOf),
  ]
}

const OWN_FIELDS =
  /^(catalogs|documents|information-registers)\/.*\.meta\.json$/

/**
 * Той самий проєкт, де шапки, табличні частини й регістри відомостей мають поле кожного з імен
 * `names`: ім'я, яке функція вживає сама, стає іменем колонки застосунку.
 */
export function withFieldsNamed(
  files: ReadonlyMap<string, string>,
  names: readonly string[]
): Map<string, string> {
  const fields = (offset: number) =>
    names.map((physicalName, i) => ({
      id: uuid(990_000 + offset * 1000 + i),
      name: `named${i}`,
      physicalName,
      type: "Integer",
    }))
  let offset = 0
  return new Map(
    [...files].map(([path, text]) => {
      if (!OWN_FIELDS.test(path)) return [path, text]
      const meta = JSON.parse(text) as {
        attributes?: object[]
        tabularSections?: { attributes?: object[] }[]
      }
      for (const part of [meta, ...(meta.tabularSections ?? [])])
        part.attributes = [...(part.attributes ?? []), ...fields(offset++)]
      return [path, JSON.stringify(meta)]
    })
  )
}

/** Параметри, змінні й псевдоніми всіх функцій моделі. */
export function codeNames(
  model: CompiledModel,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): string[] {
  const names = model.sqlUnits.flatMap((unit) => {
    if (unit.class !== "function") return []
    const { statements, variables } = functionNames(unit.sql, parse, plpgsql)
    // Решта змінних — імена виходу функції та службові `new`, `old`, `tg_*`.
    return [
      ...[...variables].filter((v) => /^[pv]_/.test(v)),
      ...aliasesOf(statements),
    ]
  })
  return [...new Set(names)]
}

/**
 * Компіляція проєкту, де поля застосунку повторюють усі імена з тіл його ж
 * функцій: кожен сценарій DB-набору на такому проєкті доводить, що функція від
 * імен полів не залежить.
 */
export async function compileWithCodeNames(
  files: ReadonlyMap<string, string>
): Promise<CompileResult> {
  const base = await compile(files)
  if (base.model === undefined) return base
  return compile(
    withFieldsNamed(
      files,
      codeNames(base.model, await loadSqlParser(), await loadPlpgsqlParser())
    )
  )
}
