import type { FuncCall } from "libpg-query"
import { PLATFORM_SCHEMA } from "simetra/model"
import { diagnostic, type Diagnostic } from "../diagnostics"
import { BUILTIN_FUNCTIONS } from "./builtin-functions"
import { literalText, providerCalls } from "./command-context"
import { unitCalls, type ReferencedName } from "./dependencies"
import type { SqlParser } from "./parse"
import {
  directScopeSetCall,
  scopeSetCallDiagnostic,
  type ScopeSetFunctions,
} from "./scope-set-calls"
import type { VerbatimUnit } from "./units"
import { sequenceCallTarget } from "./write-paths"

/*
 * Одиниці-вирази (`docs/architecture/application-sql.md`
 * «Виклики функцій платформи»): вирази метаданих прийнятих таблиць, подання,
 * вирази дослівних політик, складові агрегатів, тригери (`EXECUTE FUNCTION`,
 * `WHEN`) і `DEFAULT` доменів. Postgres обчислює їх на кожному записі чи
 * читанні, зокрема ролі API через PostgREST, тож виклики в них — дозвільний
 * перелік у будь-якому файлі, борг включно: денайліст записів сесії
 * (`set_config`, виконання тексту SQL) обходився б кожною новою функцією.
 */

/**
 * Що одиниця-вираз може кликати, крім функцій платформи
 * (`docs/architecture/application-sql.md` «Виклики функцій платформи»).
 */
export interface ExpressionScope {
  builtins: ReadonlySet<string>
  /**
   * `схема.ім'я` функцій, процедур і агрегатів моделі в схемах застосунку (їхні
   * тіла судить перелік тіла, `docs/architecture/application-sql.md`
   * «Дозволені оператори тіла»); збирач той самий, що в судді тіла
   * (`modelCallNames`).
   */
  models: ReadonlySet<string>
  /** `схема.ім'я` послідовностей моделі — для `nextval` у `DEFAULT`. */
  sequences: ReadonlySet<string>
  providerSchemas: ReadonlySet<string>
  providerFunctions: ReadonlySet<string>
  /** Функції сесії Supabase (`sql.provider-function-foreign`). */
  foreign: ReadonlySet<string>
  /**
   * Згенеровані функції, яких це правило не судить: їх судить
   * `sql.platform-function-call` (`docs/architecture/application-sql.md`
   * «Виклики функцій платформи»), тож друга діагностика була б шумом.
   */
  generated: ReadonlySet<string>
  /** Дослівні функції множини видів: вираз кличе лише їхню обгортку (Р-F1-10). */
  scopeSets: ScopeSetFunctions
}

export function expressionScope(
  units: readonly VerbatimUnit[],
  generated: ReadonlySet<string>,
  scopeSets: ScopeSetFunctions
): ExpressionScope {
  const calls = providerCalls(units, generated)
  return {
    builtins: new Set(BUILTIN_FUNCTIONS),
    models: calls.models,
    sequences: new Set(
      units
        .filter((u) => u.class === "sequence")
        .map((u) => `${u.schema}.${u.name}`)
    ),
    providerSchemas: calls.schemas,
    providerFunctions: calls.allowed,
    foreign: calls.foreign,
    generated,
    scopeSets,
  }
}

/**
 * Виклик виразу поза переліком: ім'я й — для прямого виклику дослівної
 * функції множини — id її виду (`sql.scope-set-direct-call`).
 */
export interface ExpressionCallProblem {
  call: string
  kind?: string
  /** Функція сесії Supabase (`sql.provider-function-foreign`). */
  foreign?: true
}

/**
 * Виклик поза переліком або `undefined`: вбудована з переліку
 * (некваліфікована чи `pg_catalog.`), функція моделі за `схема.ім'я`, крім
 * дослівної функції множини виду, поіменна функція провайдера. Схему платформи й згенеровані функції судить
 * `sql.platform-function-call` (`docs/architecture/application-sql.md`
 * «Виклики функцій платформи»). Некваліфікований виклик не вбудованої —
 * fail-closed: шлях пошуку, за яким Postgres його зв'язав, статично не відомий.
 */
export function expressionCallProblem(
  call: ReferencedName,
  scope: ExpressionScope
): ExpressionCallProblem | undefined {
  const { schema, name } = call
  if (schema === undefined)
    return scope.builtins.has(name) ? undefined : { call: name }
  const qualified = `${schema}.${name}`
  if (schema === "pg_catalog")
    return scope.builtins.has(name) ? undefined : { call: qualified }
  if (schema === PLATFORM_SCHEMA || scope.generated.has(qualified))
    return undefined
  const kind = directScopeSetCall(call, scope.scopeSets)
  if (kind !== undefined) return { call: qualified, kind }
  if (scope.models.has(qualified)) return undefined
  if (scope.foreign.has(qualified)) return { call: qualified, foreign: true }
  if (scope.providerSchemas.has(schema))
    return scope.providerFunctions.has(qualified)
      ? undefined
      : { call: qualified }
  return { call: qualified }
}

/**
 * Діагностика виклику виразу поза переліком: прямий виклик дослівної функції
 * множини має свій код і підказку обгортки (в одиниці боргу `debt` —
 * попередження боргу), решта — дозвільний перелік.
 */
export function expressionCallDiagnostic(
  problem: ExpressionCallProblem,
  file: string,
  pointer: string,
  unit: string,
  line?: number,
  debt = false
): Diagnostic {
  const at: { line?: number } = line === undefined ? {} : { line }
  if (problem.foreign === true)
    return diagnostic("sql.provider-function-foreign", file, pointer, {
      unit,
      function: problem.call,
      ...at,
    })
  return problem.kind === undefined
    ? diagnostic("sql.expression-call-not-allowed", file, pointer, {
        unit,
        call: problem.call,
        ...at,
      })
    : scopeSetCallDiagnostic(
        file,
        pointer,
        { unit, call: problem.call, kind: problem.kind, ...at },
        debt
      )
}

/**
 * Дозвільний перелік виразів: одиниці, чиї виклики Postgres виконує на
 * записі, читанні чи побудові агрегату. Агрегат — складові (`SFUNC`…): їх
 * виконує роль, що кличе агрегат; тригер — `EXECUTE FUNCTION` і `WHEN`; домен —
 * лише `DEFAULT` (`CHECK` домену судить суворіше правило голів
 * `checkDomainChecks`).
 */
const EXPRESSION_CLASSES: ReadonlySet<VerbatimUnit["class"]> = new Set([
  "view",
  "materializedView",
  "policy",
  "aggregate",
  "trigger",
  "domain",
])

/**
 * Чи судить одиниця свої виклики як вираз
 * (`docs/architecture/application-sql.md` «Виклики функцій платформи»).
 */
export function isExpressionUnit(unit: Pick<VerbatimUnit, "class">): boolean {
  return EXPRESSION_CLASSES.has(unit.class)
}

/**
 * Дерево домену без обмежень, для яких `keep` хибне. Домен судять два
 * правила: `DEFAULT` — дозвільний перелік виразів, решту (`CHECK`) — правило
 * голів (`checkDomainChecks`) і контекст команди, тож кожне бачить свою частину.
 */
function domainTree(
  tree: unknown,
  keep: (contype: string | undefined) => boolean
): unknown {
  const domain = (
    tree as {
      CreateDomainStmt?: {
        constraints?: { Constraint?: { contype?: string } }[]
      }
    }
  ).CreateDomainStmt
  return {
    CreateDomainStmt: {
      ...domain,
      constraints: (domain?.constraints ?? []).filter((c) =>
        keep(c.Constraint?.contype)
      ),
    },
  }
}

/** Те, що судить дозвільний перелік виразів: для домену — лише `DEFAULT`. */
function expressionTree(unit: VerbatimUnit): unknown {
  return unit.class === "domain"
    ? domainTree(unit.tree, (c) => c === "CONSTR_DEFAULT")
    : unit.tree
}

/**
 * Дерево одиниці без частини, яку судить дозвільний перелік виразів: для
 * домену — без `DEFAULT`; решта (`CHECK`) лишається судді запису сесії.
 */
export function treeBeyondExpressions(unit: VerbatimUnit): unknown {
  return unit.class === "domain"
    ? domainTree(unit.tree, (c) => c !== "CONSTR_DEFAULT")
    : unit.tree
}

/**
 * Виклики послідовностей дерева, які судить форма `sequence` Правила 1
 * (`sequenceCallTarget`): ім'я без схеми, `simetra`, нелітерал.
 */
function sequenceFormCalls(value: unknown): ReferencedName[] {
  if (Array.isArray(value)) return value.flatMap(sequenceFormCalls)
  if (typeof value !== "object" || value === null) return []
  const node = value as Record<string, unknown>
  const call = node.FuncCall as FuncCall | undefined
  const own: ReferencedName[] = []
  if (call !== undefined && sequenceCallTarget(call) !== undefined) {
    const names = (call.funcname ?? []).map((n) =>
      "String" in n ? (n.String.sval ?? "") : ""
    )
    const name = names.at(-1) ?? ""
    own.push(names.length > 1 ? { schema: names.at(-2)!, name } : { name })
  }
  return [...own, ...Object.values(node).flatMap(sequenceFormCalls)]
}

const callKey = (call: ReferencedName) => `${call.schema ?? ""}.${call.name}`

function tally(calls: readonly ReferencedName[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const call of calls)
    counts.set(callKey(call), (counts.get(callKey(call)) ?? 0) + 1)
  return counts
}

/**
 * Одиниці-вирази будь-якого файлу, борг включно: одна діагностика
 * `sql.expression-call-not-allowed` на кожен виклик поза переліком. Виклик
 * послідовності, який судить форма `sequence` (ім'я без схеми, `simetra`)
 * Правила 1 (одне правило — одне місце): тут його немає, поки кожен виклик
 * цього імені в одиниці — з тих, що судить вона.
 */
export function checkExpressionCalls(
  units: readonly VerbatimUnit[],
  scope: ExpressionScope,
  parse: SqlParser,
  isDebt: (unit: VerbatimUnit) => boolean
): Diagnostic[] {
  return units.flatMap((unit) => {
    if (!isExpressionUnit(unit)) return []
    const tree = expressionTree(unit)
    const all = unitCalls({ tree }, parse)
    const total = tally(all)
    const judged = tally(sequenceFormCalls(tree))
    const problems = new Map(
      all.flatMap((call) => {
        const problem = expressionCallProblem(call, scope)
        return problem === undefined ||
          (judged.get(callKey(call)) ?? 0) >= (total.get(callKey(call)) ?? 0)
          ? []
          : [[problem.call, problem] as const]
      })
    )
    return [...problems.values()].map((problem) =>
      expressionCallDiagnostic(
        problem,
        unit.file,
        "",
        unit.identity,
        unit.line,
        isDebt(unit)
      )
    )
  })
}

interface CallNode {
  funcname?: { String?: { sval?: string } }[]
  args?: unknown[]
}

function isNextval(call: CallNode): boolean {
  const names = (call.funcname ?? []).map((f) => f.String?.sval)
  return (
    names.at(-1) === "nextval" &&
    (names.length === 1 || (names.length === 2 && names[0] === "pg_catalog"))
  )
}

function nextvalCalls(value: unknown): CallNode[] {
  if (Array.isArray(value)) return value.flatMap(nextvalCalls)
  if (typeof value !== "object" || value === null) return []
  const node = value as Record<string, unknown>
  const call = node.FuncCall as CallNode | undefined
  const own = call !== undefined && isNextval(call) ? [call] : []
  return [...own, ...Object.values(node).flatMap(nextvalCalls)]
}

/** Приведення літерала лише до `regclass` (чи без приведення). */
function regclassLiteral(arg: unknown): string | undefined {
  const cast = (arg as { TypeCast?: { typeName?: unknown } } | undefined)
    ?.TypeCast
  if (cast !== undefined) {
    const names = (
      (cast.typeName as { names?: { String?: { sval?: string } }[] })?.names ??
      []
    ).map((n) => n.String?.sval)
    if (
      names.at(-1) !== "regclass" ||
      (names.length > 1 && names[0] !== "pg_catalog")
    )
      return undefined
  }
  return literalText(arg)
}

/**
 * Послідовності, які називають `nextval` дерева формою
 * `nextval('<схема>.<послідовність>'[::regclass])`; виклик поза формою чи над
 * схемою платформи — `undefined`. Ім'я розбирає сам Postgres-розбирач: лапки й
 * регістр ідентифікаторів — за його правилами, як у вводі `regclass`.
 */
export function defaultSequences(
  tree: unknown,
  parse: SqlParser
): (string | undefined)[] {
  return nextvalCalls(tree).map((call) => {
    if (call.args?.length !== 1) return undefined
    const text = regclassLiteral(call.args[0])
    if (text === undefined) return undefined
    const parsed = parse(`SELECT FROM ${text}`)
    if (!parsed.ok || parsed.statements.length !== 1) return undefined
    const from = (
      parsed.statements[0]!.stmt as {
        SelectStmt?: {
          fromClause?: {
            RangeVar?: {
              catalogname?: string
              schemaname?: string
              relname?: string
            }
          }[]
        }
      }
    ).SelectStmt?.fromClause
    const range = from?.length === 1 ? from[0]!.RangeVar : undefined
    return range?.schemaname !== undefined &&
      range.catalogname === undefined &&
      range.schemaname !== PLATFORM_SCHEMA
      ? `${range.schemaname}.${range.relname}`
      : undefined
  })
}

/**
 * Чи кожен `nextval` дерева — над послідовністю моделі поза схемою платформи
 * (`docs/architecture/application-sql.md` «Послідовності»). Лише для
 * `columns[].default` прийнятої таблиці: так Postgres описує колонку `serial`,
 * а `nextval` загалом поза переліком вбудованих — він змінює послідовність поза
 * транзакцією і називає її текстом.
 */
export function modelSequenceDefault(
  tree: unknown,
  scope: ExpressionScope,
  parse: SqlParser
): boolean {
  const sequences = defaultSequences(tree, parse)
  return (
    sequences.length > 0 &&
    sequences.every((s) => s !== undefined && scope.sequences.has(s))
  )
}
