import type { Node } from "libpg-query"
import {
  KIND_REGISTRY,
  PLATFORM_SCHEMA,
  PROVIDER_FUNCTIONS,
  isObjectOrigin,
  type CustomTable,
  type PhysicalSnapshot,
  type PhysicalTable,
  HEAD_READABLE_SETTINGS,
  PINNED_SESSION_SETTINGS,
  type Project,
  type SqlUnitClass,
} from "simetra/model"
import { derivedFunctions } from "../contracts"
import { diagnostic, type Diagnostic } from "../diagnostics"
import { movementWrapperName } from "../movement-functions"
import { PLATFORM_READ_FUNCTIONS } from "../platform/names"
import type { ParsedObject } from "../stages/files"
import { isDeclaredTable } from "../stages/model"
import type { ResolvedReference } from "../stages/identity"
import {
  CASCADING_FK_ACTIONS,
  declaredExpressions,
  type DeclaredExpression,
} from "./custom-table-sql"
import type { PolicyFunctions } from "./policy-functions"
import { HEAD_BUILTINS } from "./head-builtins"
import {
  closedModuleOwners,
  hasEffectiveEmptySearchPath,
  pinnedSettingProblem,
  routineLanguage,
} from "./closed-forms"
import {
  unitCalls,
  unitRelations,
  unitTypes,
  type ReferencedName,
} from "./dependencies"
import { routineBody } from "./function-body"
import { FOREIGN_SESSION_FUNCTIONS } from "./provider-foreign"
import { relationNameText, type SqlParser } from "./parse"
import {
  directScopeSetCall,
  scopeSetCallDiagnostic,
  verbatimScopeSetFunctions,
  type ScopeSetFunctions,
} from "./scope-set-calls"
import type {
  PlpgsqlExpression,
  PlpgsqlParser,
  PlpgsqlStatement,
} from "./plpgsql"
import {
  queryFunctionProblems,
  sideEffectOf,
  sqlBodyText,
  type HeadConstruct,
} from "./query-shape"
import { splitAssignment } from "./rewrite/plpgsql-body"
import { statementTargets } from "./unit-target"
import { functionIdentity, unitIdentity } from "./identity"
import { inputArgumentTypes, type VerbatimUnit } from "./units"

/*
 * Голови (`docs/architecture/application-sql.md` «Голови»): SQL застосунку, що
 * виконується посеред команди чи під час обчислення політики, — функції
 * закритих модулів, обробники підписок, функції множини, функції значень виміру
 * й блоки запиту рухів. Межа голів дозвільна (власник): судиться те, що перелік
 * називає, а все інше — вид оператора plpgsql, виклик, відношення, частина
 * тіла, якої порт не прочитав, — `sql.head-not-allowed`. Денайліст над майже
 * повною мовою plpgsql давав би новий клас обходу на кожному раунді рев'ю.
 */

/** Конструкція поза межею й шлях від голови до одиниці, де вона стоїть. */
export interface HeadFinding {
  chain: readonly string[]
  construct: HeadConstruct
  detail?: string
}

/**
 * Діагностика знахідки голови: виклик функції сесії Supabase —
 * `sql.provider-function-foreign`, решта —
 * `sql.head-not-allowed` (спека маршруту §5.5).
 */
export function headDiagnostic(
  file: string,
  head: string,
  line: number,
  finding: HeadFinding,
  foreign: ReadonlySet<string>
): Diagnostic {
  return finding.construct === "call" &&
    finding.detail !== undefined &&
    foreign.has(finding.detail)
    ? diagnostic("sql.provider-function-foreign", file, "", {
        unit: head,
        function: finding.detail,
        chain: finding.chain.join(ARROW),
        line,
      })
    : diagnostic("sql.head-not-allowed", file, "", {
        head,
        chain: finding.chain.join(ARROW),
        construct: finding.construct,
        ...(finding.detail === undefined ? {} : { detail: finding.detail }),
        line,
      })
}

/** Прямий виклик дослівної функції множини виду (`sql.scope-set-direct-call`). */
export interface HeadScopeSetCall {
  chain: readonly string[]
  call: string
  kind: string
}

/**
 * Судження голови: знахідки, прямі виклики дослівних функцій множини й кожне
 * кваліфіковане відношення, яке прочитали голова й її ланки
 * (`rights.dimension-function-reads-rights`).
 */
export interface HeadJudgement {
  findings: HeadFinding[]
  scopeSets: HeadScopeSetCall[]
  relations: { chain: readonly string[]; relation: string }[]
}

/**
 * Що голова може читати й кликати. `readable` — `схема.ім'я` таблиць виду й
 * `CustomTable` знімка поза схемою платформи; `trusted` — функції, що лише
 * читають: поточний користувач платформи, згенеровані функції членства,
 * пошуку предвизначеного й віртуальних таблиць і поіменні функції провайдера
 * (`docs/architecture/application-sql.md` «Голови»); `builtins` — дозвільний
 * перелік вбудованих; `wrappers` — `схема.ім'я` обгортки блоку рухів за
 * `blockHeadKey`; `scopeSets` — дослівні функції множини видів, яких голова
 * напряму не кличе; `expressions` — вирази метаданих прийнятої таблиці
 * (`declaredExpressions`) за `схема.ім'я`.
 */
export interface HeadScope {
  units: readonly VerbatimUnit[]
  readable: ReadonlyMap<string, PhysicalTable>
  expressions: ReadonlyMap<string, readonly DeclaredExpression[]>
  trusted: ReadonlySet<string>
  /** Функції сесії Supabase (`FOREIGN_SESSION_FUNCTIONS`). */
  foreign: ReadonlySet<string>
  scopeSets: ScopeSetFunctions
  builtins: ReadonlySet<string>
  wrappers: ReadonlyMap<string, string>
  parse: SqlParser
  plpgsql: PlpgsqlParser
}

const ARROW = " → "

/** Ключ блоку рухів у `HeadScope.wrappers` і в `skip` для `checkHeads`. */
export function blockHeadKey(block: { file: string; line: number }): string {
  return `block:${block.file}:${block.line}`
}

export function headScope(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: Project,
  physical: PhysicalSnapshot,
  units: readonly VerbatimUnit[],
  membershipFunctions: ReadonlySet<string>,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): HeadScope {
  const derived = derivedFunctions(
    objects,
    references,
    physical,
    movementWrapperName,
    project.scopeKinds,
    project.naming.attributeCase
  )
  const mainTable = (objectId: string) =>
    physical.tables.find(
      (t) =>
        isObjectOrigin(t.origin) &&
        t.origin.objectId === objectId &&
        t.origin.tabularSectionId === undefined &&
        t.origin.part === undefined
    )
  const wrappers = new Map<string, string>()
  for (const reference of references) {
    if (reference.role !== "posting.movementsBlock") continue
    const document = mainTable(reference.from.objectId)
    const register = mainTable(reference.to.id)
    if (document === undefined || register === undefined) continue
    wrappers.set(
      blockHeadKey({ file: reference.from.file, line: reference.line ?? 0 }),
      `${document.schema}.${movementWrapperName(document, register)}`
    )
  }
  const declared = new Map(
    objects
      .filter((o) => isDeclaredTable(o))
      .map((o) => [o.id ?? "", o.data as CustomTable])
  )
  return {
    units,
    readable: new Map(
      physical.tables
        .filter((t) => t.schema !== PLATFORM_SCHEMA)
        .map((t) => [`${t.schema}.${t.name}`, t])
    ),
    expressions: new Map(
      physical.tables.flatMap((t) => {
        const table = isObjectOrigin(t.origin)
          ? declared.get(t.origin.objectId)
          : undefined
        return table === undefined
          ? []
          : [[`${t.schema}.${t.name}`, declaredExpressions(table)] as const]
      })
    ),
    trusted: new Set([
      ...PLATFORM_READ_FUNCTIONS.map((f) => `${f.schema}.${f.name}`),
      ...membershipFunctions,
      ...derived
        .filter((f) => f.reads === true)
        .map((f) => `${f.schema}.${f.name}`),
      ...PROVIDER_FUNCTIONS,
    ]),
    foreign: FOREIGN_SESSION_FUNCTIONS,
    scopeSets: verbatimScopeSetFunctions(project),
    // Позитивний перелік, а не «загальний мінус виключення»: нова
    // вбудована загального переліку не стає дозволеною в голові сама.
    builtins: new Set(HEAD_BUILTINS),
    wrappers,
    parse,
    plpgsql,
  }
}

/**
 * Посилання дерева: виклик, відношення, запис `x.f`, оператор чи читання
 * стану сесії (`setting`, ім'я налаштування в `name`).
 */
interface Reference {
  space: "proc" | "rel" | "attribute" | "operator" | "setting" | "regcast"
  schema?: string
  name: string
  /**
   * Ім'я зв'язано під час створення з `search_path` сесії (подання, вираз
   * політики, значення аргументів за замовчуванням), а не з порожнім шляхом
   * функції під час виконання.
   */
  bound: boolean
}

function treeReferences(
  tree: unknown,
  parse: SqlParser,
  bound: boolean
): Reference[] {
  const unit = { tree }
  return [
    ...unitCalls(unit, parse).map((r): Reference => ({
      ...r,
      space: "proc",
      bound,
    })),
    ...unitRelations(unit, parse).map((r): Reference => ({
      ...r,
      space: "rel",
      bound,
    })),
    ...attributeNames(tree).map((name): Reference => ({
      name,
      space: "attribute",
      bound,
    })),
    ...qualifiedOperators(tree).map((name): Reference => ({
      name,
      space: "operator",
      bound,
    })),
    ...settingReads(tree).map((name): Reference => ({
      name,
      space: "setting",
      bound,
    })),
    ...regCasts(tree).map((name): Reference => ({
      name,
      space: "regcast",
      bound,
    })),
  ]
}

/** Типи `reg*`: приведення тексту до них називає об'єкт бази текстом. */
const REG_TYPES: ReadonlySet<string> = new Set([
  "regclass",
  "regproc",
  "regprocedure",
  "regoper",
  "regoperator",
  "regtype",
  "regnamespace",
  "regrole",
  "regconfig",
  "regdictionary",
  "regcollation",
])

/**
 * Приведення до типу `reg*`, якого збирач залежностей не розв'язує в
 * посилання (`dependencies.ts`): об'єкт, названий текстом під час виконання,
 * не бачать ні виклики, ні відношення голови. Розв'язується лише рядковий
 * літерал, приведений до `regclass`, — він стає відношенням і судиться
 * правилом відношень; будь-яке інше приведення — знахідка `call` з типом.
 */
function regCasts(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(regCasts)
  if (typeof value !== "object" || value === null) return []
  const node = value as Record<string, unknown>
  const cast = node.TypeCast as
    | { arg?: unknown; typeName?: { names?: FuncCallNode["funcname"] } }
    | undefined
  const type =
    cast === undefined ? undefined : builtinName(cast.typeName?.names)
  const own =
    type !== undefined && REG_TYPES.has(type) && !resolvedRegclass(type, cast!)
      ? [`::${type}`]
      : []
  return [...own, ...Object.values(node).flatMap(regCasts)]
}

/**
 * Чи приведення `regclass` розв'язує збирач: рядковий літерал (крізь
 * вкладені приведення й `COLLATE`, як `regclassArgument`) з іменем
 * відношення, яке розбирає `relationNameText`.
 */
function resolvedRegclass(type: string, cast: { arg?: unknown }): boolean {
  if (type !== "regclass") return false
  let arg = cast.arg as Record<string, { arg?: unknown }> | undefined
  while (arg?.TypeCast !== undefined || arg?.CollateClause !== undefined) {
    arg = (arg.TypeCast ?? arg.CollateClause)!.arg as
      Record<string, { arg?: unknown }> | undefined
  }
  const text = stringLiteral(arg)
  const names = text === undefined ? undefined : relationNameText(text)
  return names !== undefined && names.length <= 3
}

/** Налаштування часової зони сесії: деталь `setting` для залежних від неї форм. */
const TIME_ZONE = "TimeZone"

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

interface FuncCallNode {
  funcname?: { String?: { sval?: string } }[]
  args?: unknown[]
  func_variadic?: boolean
}

/** Ім'я вбудованої: некваліфіковане чи `pg_catalog.`; інша схема — `undefined`. */
function builtinName(
  names: readonly { String?: { sval?: string } }[] | undefined
): string | undefined {
  const parts = (names ?? []).map((n) => n.String?.sval ?? "")
  if (parts.length === 1) return parts[0]
  return parts.length === 2 && parts[0] === "pg_catalog" ? parts[1] : undefined
}

/** Голий рядковий літерал (без приведення) чи `undefined`. */
function stringLiteral(value: unknown): string | undefined {
  const constant = (value as { A_Const?: { sval?: { sval?: string } } })
    ?.A_Const
  return constant?.sval === undefined ? undefined : (constant.sval.sval ?? "")
}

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
 * споріднені без аргументів чи літерал ISO з явним зсувом, приведений до
 * `timestamptz`. Типів решти виразів компілятор не знає.
 */
function provablyTimestamptz(value: unknown): boolean {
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
 * Назва, яку `current_setting` вузла читає поза дозвільним
 * (`docs/architecture/application-sql.md` «Голови»): назва, якої немає серед
 * точних `HEAD_READABLE_SETTINGS`, чи сама назва функції, коли назву сховано.
 * Правило — у розборі дерева, бо обхід голови бачить лише ім'я виклику, а не
 * його аргументи.
 */
function settingRead(node: Record<string, unknown>): string | undefined {
  const call = node.FuncCall as FuncCallNode | undefined
  if (call === undefined || builtinName(call.funcname) !== "current_setting") {
    return undefined
  }
  const args = call.args ?? []
  // Лише перший позиційний аргумент — голий літерал точної назви:
  // приведення, іменований аргумент, VARIADIC чи вираз ховають назву.
  const setting = stringLiteral(args[0])
  return setting !== undefined &&
    call.func_variadic !== true &&
    args.length <= 2 &&
    !args.some((a) => (a as { NamedArgExpr?: unknown }).NamedArgExpr) &&
    HEAD_READABLE_SETTINGS.includes(setting)
    ? undefined
    : (setting ?? "current_setting")
}

/**
 * Чи вузол дослівного виразу політики читає часову зону сесії (спека
 * декларацій функцій §5.8): функція голови фіксує `TimeZone` у своїй
 * оболонці (`PINNED_SESSION_SETTINGS`), а вираз політики, який обчислює
 * Postgres у сесії клієнта, такої оболонки не має — для нього правило за
 * іменами: місцевий час «зараз», перетворення в тип місцевого часу без
 * `AT TIME ZONE '<літерал>'` над доведено `timestamptz` і перетворення в
 * `timestamptz` того, що не має зони (`zoneFree`).
 */
function timeZoneRead(node: Record<string, unknown>): boolean {
  const value = node.SQLValueFunction as { op?: string } | undefined
  if (value?.op !== undefined && LOCAL_TIME_VALUES.has(value.op)) return true
  const cast = node.TypeCast as
    | { arg?: unknown; typeName?: { names?: FuncCallNode["funcname"] } }
    | undefined
  if (cast !== undefined) {
    const type = builtinName(cast.typeName?.names)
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

/** Кожне значення `read` вузлів дерева, від кореня вглиб. */
function collect(
  value: unknown,
  read: (node: Record<string, unknown>) => string | undefined
): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => collect(v, read))
  if (typeof value !== "object" || value === null) return []
  const node = value as Record<string, unknown>
  const own = read(node)
  return [
    ...(own === undefined ? [] : [own]),
    ...Object.values(node).flatMap((v) => collect(v, read)),
  ]
}

/** Читання налаштувань поза дозвільним у дереві функції (`settingRead`). */
function settingReads(value: unknown): string[] {
  return collect(value, settingRead)
}

/** Читання часової зони сесії у виразі політики (`timeZoneRead`). */
function timeZoneReads(value: unknown): string[] {
  return collect(value, (node) => (timeZoneRead(node) ? TIME_ZONE : undefined))
}

/**
 * Кожне читання стану сесії поза дозвільним у дослівному виразі політики:
 * `current_setting` поза точними назвами й часова зона сесії.
 */
export function sessionReads(value: unknown): string[] {
  return collect(value, (node) =>
    timeZoneRead(node) ? TIME_ZONE : settingRead(node)
  )
}

type NameList = { String?: { sval?: string } }[] | undefined

/**
 * Оператори з кваліфікацією поза `pg_catalog` (`OPERATOR(s.op)`): функцію
 * оператора компілятор не бачить. Некваліфікований оператор — вбудований чи
 * розширення (застосунок власних операторів не оголошує). Оператор називає
 * не лише вираз (`A_Expr`), а й `ORDER BY … USING` (`SortBy.useOp`) і
 * порівняння з підзапитом `x OPERATOR(s.op) ANY (…)` (`SubLink.operName`).
 */
function qualifiedOperators(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(qualifiedOperators)
  if (typeof value !== "object" || value === null) return []
  const node = value as Record<string, unknown>
  const lists: NameList[] = [
    (node.A_Expr as { name?: NameList } | undefined)?.name,
    (node.SortBy as { useOp?: NameList } | undefined)?.useOp,
    (node.SubLink as { operName?: NameList } | undefined)?.operName,
  ]
  const own = lists.flatMap((list) => {
    const names = (list ?? []).map((n) => n.String?.sval ?? "")
    return names.length > 1 && names.at(-2) !== "pg_catalog"
      ? [names.join(".")]
      : []
  })
  return [...own, ...Object.values(node).flatMap(qualifiedOperators)]
}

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
 * Чи кличе підпрограму й запис `x.f`: агрегат або функція, що має хоч один
 * вхідний параметр. Рівно один не потрібен: решту доповнюють `DEFAULT` і
 * `VARIADIC`. Типу першого параметра не звіряємо: у `LANGUAGE sql` запис `p.f`
 * кличе `f(p)` і для скалярного `p`.
 */
export function callableAsAttribute(unit: VerbatimUnit): boolean {
  if (unit.class === "aggregate") return true
  const fn = (unit.tree as { CreateFunctionStmt?: object }).CreateFunctionStmt
  return (
    fn !== undefined &&
    inputArgumentTypes(fn as Parameters<typeof inputArgumentTypes>[0]).length >
      0
  )
}

/**
 * Тексти виразу plpgsql як оператори SQL. На відміну від
 * `plpgsqlExpressionTrees` ціль присвоєння теж читається: індекс
 * `a[public.f()] := …` — виклик; нерозбірна межа присвоєння — `undefined`
 * (fail-closed), а не пропуск.
 */
export function expressionTexts(e: PlpgsqlExpression): string[] | undefined {
  if (e.parseMode >= 3) {
    const split = splitAssignment(e.query, e.parseMode - 2)
    if (split === undefined) return undefined
    return [
      `SELECT ${e.query.slice(split.valueStart)}`,
      `SELECT ${e.query.slice(0, split.targetEnd)}`,
    ]
  }
  return [e.parseMode > 0 ? `SELECT ${e.query}` : e.query]
}

interface FunctionTree {
  options?: { DefElem?: { defname?: string } }[]
}

/**
 * Значення аргументів за замовчуванням і решта `CREATE` без тіла: Postgres
 * зв'язує їх під час створення за шляхом сесії.
 */
function creationTree(unit: VerbatimUnit): unknown {
  const fn = (unit.tree as { CreateFunctionStmt?: FunctionTree })
    .CreateFunctionStmt
  return {
    CreateFunctionStmt: {
      ...fn,
      options: (fn?.options ?? []).filter((o) => o.DefElem?.defname !== "as"),
    },
  }
}

interface PolicyTree {
  cmd_name?: string
  qual?: unknown
}

/** Політика, яку Postgres обчислює на читанні: команда `SELECT` чи `ALL`. */
function readingPolicy(unit: VerbatimUnit): PolicyTree | undefined {
  const policy = (unit.tree as { CreatePolicyStmt?: PolicyTree })
    .CreatePolicyStmt
  return policy?.cmd_name === "select" || policy?.cmd_name === "all"
    ? policy
    : undefined
}

/**
 * Одиниця моделі, як її бачить суддя: що з нею не так, що вона називає і
 * читання часової зони сесії в її деревах (`zoneRefs`) — їх обхід звітує лише
 * там, де одиниця виконується в налаштуваннях клієнта (`Walk`).
 */
interface Analysis {
  problems: { construct: HeadConstruct; detail?: string }[]
  refs: Reference[]
  zoneRefs: Reference[]
}

/** Читання часової зони сесії в деревах — посилання `setting` обходу. */
function zoneReferences(trees: readonly unknown[]): Reference[] {
  return trees.flatMap((tree) =>
    timeZoneReads(tree).map((name): Reference => ({
      name,
      space: "setting",
      bound: true,
    }))
  )
}

/**
 * Опція `SET` зафіксованого налаштування голови (`PINNED_SESSION_SETTINGS`):
 * у корені його судить `sql.head-settings`, а не форма функції-запиту.
 */
function pinnedSettingFinding(p: { construct: string; detail?: string }) {
  return (
    p.construct === "setting" &&
    PINNED_SESSION_SETTINGS.some(
      (s) => s.name.toLowerCase() === p.detail?.toLowerCase()
    )
  )
}

const ROUTINES: ReadonlySet<string> = new Set([
  "function",
  "procedure",
  "aggregate",
])
const VIEWS: ReadonlySet<string> = new Set(["view", "materializedView"])

/**
 * Як одиниця кожного класу прикріплюється до таблиці (#725, `Index.attached`
 * — єдиний, хто зводить одиниці SQL з таблицею): `policy` і `trigger` —
 * оператор називає таблицю ціллю (`ON <таблиця>`; політика — лише з RLS),
 * `columnType` — тип колонки таблиці називає одиницю; інакше — чому не
 * прикріплюється. Повний `Record`:
 * новий клас одиниці без рішення тут не проходить перевірки типів.
 */
const ATTACHMENT: Record<
  SqlUnitClass,
  "policy" | "trigger" | "columnType" | { none: string }
> = {
  policy: "policy",
  trigger: "trigger",
  domain: "columnType",
  function: { none: "виконується лише викликом — ребро `Walk.call`" },
  procedure: { none: "виконується лише `CALL` — ребро `Walk.call`" },
  aggregate: { none: "виконується лише викликом — ребро `Walk.call`" },
  view: { none: "читається за іменем — ребро подань `Walk.relation`" },
  materializedView: {
    none: "читається за іменем; запис у таблицю його не перераховує",
  },
  grant: { none: "привілей, а не SQL, що виконується" },
  defaultPrivileges: { none: "привілей, а не SQL, що виконується" },
  comment: { none: "текст опису, не виконується" },
  extension: {
    none: "створюється під час застосування; його функції — ребро виклику",
  },
  sequence: { none: "`nextval` — виклик із виразу, ребро виразів" },
  sequenceOwnedBy: { none: "зв'язок власності, SQL не виконує" },
  publication: { none: "логічна реплікація поза транзакцією агента" },
  replicaIdentity: { none: "властивість реплікації, SQL не виконує" },
  functionSettings: { none: "опції функції — частина її оболонки" },
  movementQuery: { none: "блок запиту рухів — голова, судить суддя голів" },
}

/** Записи з ціллю `table`; некваліфікована ціль — будь-де. */
function on<T extends { schema: string; table: string }>(
  entries: readonly T[],
  table: PhysicalTable
): T[] {
  return entries.filter(
    (e) =>
      e.table === table.name && (e.schema === "" || e.schema === table.schema)
  )
}

/**
 * Одиниці області за іменами й розбір кожної раз: спільну функцію досягають
 * кілька голів, а тіла розбираються недешево.
 */
class Index {
  private readonly routines = new Map<string, VerbatimUnit[]>()
  private readonly views = new Map<string, VerbatimUnit[]>()
  private readonly policies: {
    unit: VerbatimUnit
    schema: string
    table: string
    reading: boolean
  }[] = []
  private readonly triggers: {
    unit: VerbatimUnit
    schema: string
    table: string
  }[] = []
  private readonly analyses = new Map<VerbatimUnit, Analysis>()
  private readonly reaches = new Map<VerbatimUnit, Reference[]>()
  private readonly domains: VerbatimUnit[] = []
  private readonly attachments = new Map<
    string,
    {
      domains: VerbatimUnit[]
      expressions: { label: string; refs: Reference[] }[]
    }
  >()
  /** Судження функції-запиту за `identity` і ланцюжком: голову судять двічі. */
  readonly judgements = new Map<string, HeadJudgement>()

  constructor(private readonly scope: HeadScope) {
    for (const unit of scope.units) {
      const into = ROUTINES.has(unit.class)
        ? this.routines
        : VIEWS.has(unit.class)
          ? this.views
          : undefined
      if (into !== undefined) {
        into.set(unit.name, [...(into.get(unit.name) ?? []), unit])
      }
      const attachment = ATTACHMENT[unit.class]
      if (attachment === "columnType") this.domains.push(unit)
      if (attachment === "policy" || attachment === "trigger") {
        for (const target of statementTargets(unit.tree as Node, "")) {
          const on = {
            unit,
            schema: target.schema,
            table: target.object ?? "",
          }
          if (attachment === "trigger") this.triggers.push(on)
          else
            this.policies.push({
              ...on,
              reading: readingPolicy(unit) !== undefined,
            })
        }
      }
    }
  }

  routinesNamed(name: string, schema?: string): VerbatimUnit[] {
    return (this.routines.get(name) ?? []).filter(
      (u) => schema === undefined || u.schema === schema
    )
  }

  viewsNamed(schema: string, name: string): VerbatimUnit[] {
    return (this.views.get(name) ?? []).filter((u) => u.schema === schema)
  }

  /**
   * Дослівні політики таблиці: лише читання (`reading`) чи всі; некваліфікована
   * ціль — будь-де.
   */
  policiesOn(table: PhysicalTable, reading: boolean): VerbatimUnit[] {
    return on(this.policies, table)
      .filter((p) => !reading || p.reading)
      .map((p) => p.unit)
  }

  /**
   * Увесь SQL, прикріплений до таблиці (#725, ребро `Walk.relation` кроку
   * досяжності): дослівні політики (з RLS), тригери, домени моделі, які
   * називають типи її колонок (`DEFAULT` домену обчислюється на вставці без
   * колонки й на `SET DEFAULT` без `DEFAULT` колонки), і вирази метаданих
   * (`declaredExpressions` — той самий перелік, що судить
   * `checkDeclaredExpressions`) з посиланнями кожного. Вираз чи тип, що не
   * розбирається, пропускається, як і там: його судить Postgres.
   * Некваліфікований тип — домен цього імені будь-якої схеми (fail-closed).
   */
  attached(table: PhysicalTable): {
    units: VerbatimUnit[]
    expressions: { label: string; refs: Reference[] }[]
  } {
    const key = `${table.schema}.${table.name}`
    let found = this.attachments.get(key)
    if (found === undefined) {
      const { parse } = this.scope
      const statements = (text: string) => {
        const parsed = parse(text)
        return parsed.ok ? parsed.statements.map((s) => s.stmt) : []
      }
      const types = table.columns.flatMap((c) =>
        statements(`SELECT NULL::${c.type}`).flatMap((tree) =>
          unitTypes({ tree }, parse)
        )
      )
      found = {
        domains: this.domainsNamed(types),
        expressions: (this.scope.expressions.get(key) ?? []).map((e) => ({
          label: `${key}${e.pointer}`,
          refs: statements(`SELECT (${e.text})`).flatMap((tree) =>
            treeReferences(tree, parse, true)
          ),
        })),
      }
      this.attachments.set(key, found)
    }
    return {
      units: [
        ...(table.rowLevelSecurity === "off"
          ? []
          : this.policiesOn(table, false)),
        ...on(this.triggers, table).map((t) => t.unit),
        ...found.domains,
      ],
      expressions: found.expressions,
    }
  }

  /** Домени моделі за іменами типів; некваліфікований тип — будь-якої схеми. */
  private domainsNamed(types: readonly ReferencedName[]): VerbatimUnit[] {
    return this.domains.filter((d) =>
      types.some(
        (t) =>
          t.name === d.name && (t.schema === undefined || t.schema === d.schema)
      )
    )
  }

  /**
   * Усе, що одиниця виконує, без судження форми (#725, крок досяжності
   * `Walk`): тіло функції чи процедури будь-якою мовою, яку читає порт,
   * обидва вирази політики, подання, тригер з його функцією, агрегат — його
   * складові, домен — його `DEFAULT` і `DEFAULT` доменів його базового типу
   * транзитивно (колонка похідного домену без власного `DEFAULT` бере
   * базовий; CHECK домену судить правило голів `checkDomainChecks`).
   */
  reach(unit: VerbatimUnit): Reference[] {
    let found = this.reaches.get(unit)
    if (found === undefined) {
      found = this.reachOf(unit)
      this.reaches.set(unit, found)
    }
    return found
  }

  /**
   * Домен і домени моделі його базового типу транзитивно. Множина `seen` —
   * локальна для одного обчислення: некваліфікований базовий тип збігається й
   * з самим доменом, а кешована часткова відповідь залежала б від порядку
   * обходу (fail-open).
   */
  private baseDomains(
    unit: VerbatimUnit,
    seen = new Set<VerbatimUnit>()
  ): VerbatimUnit[] {
    if (seen.has(unit)) return []
    seen.add(unit)
    const names = (
      (unit.tree as { CreateDomainStmt?: DomainTree }).CreateDomainStmt
        ?.typeName?.names ?? []
    ).map((n) => n.String?.sval ?? "")
    const name = names.at(-1)
    const schema = names.at(-2)
    return [
      unit,
      ...(name === undefined
        ? []
        : this.domainsNamed([
            schema === undefined ? { name } : { schema, name },
          ]).flatMap((d) => this.baseDomains(d, seen))),
    ]
  }

  private reachOf(unit: VerbatimUnit): Reference[] {
    const { parse, plpgsql } = this.scope
    if (unit.class === "domain") {
      return this.baseDomains(unit).flatMap((d) => {
        const tree = (d.tree as { CreateDomainStmt?: DomainTree })
          .CreateDomainStmt
        return (tree?.constraints ?? []).flatMap((c) =>
          c.Constraint?.contype === "CONSTR_DEFAULT" &&
          c.Constraint.raw_expr !== undefined
            ? treeReferences(c.Constraint.raw_expr, parse, true)
            : []
        )
      })
    }
    if (unit.class === "policy") {
      const policy = (
        unit.tree as {
          CreatePolicyStmt?: { qual?: unknown; with_check?: unknown }
        }
      ).CreatePolicyStmt
      return [policy?.qual, policy?.with_check].flatMap((e) =>
        e === undefined ? [] : treeReferences(e, parse, true)
      )
    }
    if (unit.class !== "function" && unit.class !== "procedure")
      return treeReferences(unit.tree, parse, true)
    const body = routineBody(unit.tree as Node, unit.sql, parse, plpgsql)
    return [
      ...body.statements.flatMap(({ stmt }) =>
        treeReferences(stmt, parse, false)
      ),
      ...body.values.flatMap(({ text }) => {
        const parsed = parse(text)
        return parsed.ok
          ? parsed.statements.flatMap((s) =>
              treeReferences(s.stmt, parse, false)
            )
          : []
      }),
      ...treeReferences(creationTree(unit), parse, true),
    ]
  }

  analysis(unit: VerbatimUnit): Analysis {
    let found = this.analyses.get(unit)
    if (found === undefined) {
      found = this.analyze(unit)
      this.analyses.set(unit, found)
    }
    return found
  }

  private analyze(unit: VerbatimUnit): Analysis {
    const { parse } = this.scope
    if (unit.class === "policy") {
      // Таблицю політики Postgres розв'язав під час створення: вираз `USING`
      // зв'язано за шляхом сесії.
      const qual = readingPolicy(unit)?.qual
      return {
        problems:
          sideEffectOf(qual) === undefined ? [] : [{ construct: "query" }],
        refs: qual === undefined ? [] : treeReferences(qual, parse, true),
        zoneRefs: qual === undefined ? [] : zoneReferences([qual]),
      }
    }
    if (VIEWS.has(unit.class)) {
      return {
        problems:
          sideEffectOf(unit.tree) === undefined ? [] : [{ construct: "query" }],
        refs: treeReferences(unit.tree, parse, true),
        zoneRefs: zoneReferences([unit.tree]),
      }
    }
    const problems = queryFunctionProblems(unit, this.scope.units, parse)
    // Тіло, що не має форми запиту, не судиться далі: його вже відмовлено.
    // Зафіксоване налаштування в оболонці форму тіла не ламає: тіло кореня
    // судиться й тоді, коли значення судить `sql.head-settings`.
    if (problems.some((p) => !pinnedSettingFinding(p))) {
      return { problems, refs: [], zoneRefs: [] }
    }
    const body = parse(sqlBodyText(unit) ?? "")
    const trees = [
      ...(body.ok ? body.statements.map((s) => s.stmt) : []),
      creationTree(unit),
    ]
    return {
      problems,
      refs: [
        ...(body.ok
          ? body.statements.flatMap((s) => treeReferences(s.stmt, parse, false))
          : []),
        ...treeReferences(creationTree(unit), parse, true),
      ],
      zoneRefs: zoneReferences(trees),
    }
  }
}

/**
 * Крок обходу: ланцюжок і контекст налаштувань (`Walk.visited`). `reach` —
 * крок досяжності (#725): одиниця виконується в транзакції агента, але не
 * як ланка голови, тож судиться лише прямий виклик дослівної функції
 * множини, без форми голови й без винятку боргу.
 */
interface Step {
  chain: readonly string[]
  session: boolean
  quiet: boolean
  reach: boolean
}

const indexes = new WeakMap<HeadScope, Index>()

function indexOf(scope: HeadScope): Index {
  let found = indexes.get(scope)
  if (found === undefined) {
    found = new Index(scope)
    indexes.set(scope, found)
  }
  return found
}

function labelOf(unit: VerbatimUnit): string {
  // Ім'я політики чи тригера — у просторі таблиці: ідентичність називає її.
  return unit.class === "policy" || unit.class === "trigger"
    ? unit.identity
    : `${unit.schema}.${unit.name}`
}

/**
 * Обхід у ширину від голови з множиною відвіданих (`identity` одиниці,
 * `table:<схема.ім'я>` таблиці): спільна ланка й цикл судяться раз, а
 * ланцюжок знахідки — найкоротший шлях від голови.
 *
 * Замикання обходу — досяжне агентом (#725, клас «досяжне агентом» таблиці
 * ключів закріплення): від голів і від таблиць, які пише чи читає ядро
 * команди (`checkAgentReach`), до політик, тригерів і таблиць, яких досягає
 * каскад FK. Усе в замиканні судить правило прямого виклику дослівної
 * функції множини без винятку боргу; поза ним борг лишається попередженням.
 */
class Walk {
  private readonly found = new Map<string, HeadFinding>()
  private readonly scopeSets = new Map<string, HeadScopeSetCall>()
  private readonly relations: HeadJudgement["relations"] = []
  /**
   * Відвідані одиниці й контекст, у якому їх уже судили: `pinned` — у
   * зафіксованих налаштуваннях голови, `session` — у налаштуваннях клієнта
   * (вираз політики й усе, що він досягає). Судження `session` повніше, тож
   * одиниця, вже суджена `pinned`, у контексті `session` проходить ще раз лише
   * заради часової зони (`quiet`).
   */
  private readonly visited = new Map<string, "reach" | "pinned" | "session">()
  private readonly queue: (Step & { unit: VerbatimUnit })[] = []
  private readonly index: Index
  /** Контекст кроку, який обхід зараз судить. */
  private step: Step = {
    chain: [],
    session: false,
    quiet: false,
    reach: false,
  }
  /** Корінь, у якого зафіксовані налаштування судить `sql.head-settings`. */
  private pinnedRoot: VerbatimUnit | undefined

  constructor(private readonly scope: HeadScope) {
    this.index = indexOf(scope)
  }

  report(chain: readonly string[], construct: HeadConstruct, detail?: string) {
    if (this.step.reach) return
    if (this.step.quiet && !(construct === "setting" && detail === TIME_ZONE))
      return
    const key = `${chain.join(ARROW)}\0${construct}\0${detail ?? ""}`
    if (this.found.has(key)) return
    this.found.set(key, {
      chain,
      construct,
      ...(detail === undefined ? {} : { detail }),
    })
  }

  /** Одиниця, яку судить не обхід: голова-обробник. */
  mark(unit: VerbatimUnit) {
    this.visited.set(unit.identity, "session")
  }

  /**
   * Корінь обходу: одиниця, ланцюжок якої вже називає її саму. `pinned` —
   * корінь із зафіксованими налаштуваннями (`checkHeadSettings`): опції `SET`
   * цих налаштувань у ньому судить не форма функції-запиту.
   */
  start(unit: VerbatimUnit, chain: readonly string[], pinned: boolean) {
    this.visited.set(unit.identity, "pinned")
    this.queue.push({ unit, chain, session: false, quiet: false, reach: false })
    if (pinned) this.pinnedRoot = unit
  }

  /**
   * Корені досяжності (#725): таблиці, які ядро команди пише чи читає в
   * перевірці посилання, кожна з ланцюжком із самої себе.
   */
  tables(tables: readonly PhysicalTable[]) {
    this.step = { chain: [], session: false, quiet: false, reach: true }
    for (const table of tables)
      this.relation(
        { space: "rel", schema: table.schema, name: table.name, bound: false },
        [`${table.schema}.${table.name}`]
      )
  }

  /**
   * Ланка в контексті поточного кроку. Політика обчислюється в налаштуваннях
   * клієнта завжди; функція, що сама фіксує налаштування голови, — у своїх.
   * Крок досяжності (`reach`) веде одиницю, ще не відвідану, лише до
   * судження прямого виклику множини; одиницю, досягнуту так, ланка голови
   * потім судить повністю.
   */
  private enqueue(
    unit: VerbatimUnit,
    chain: readonly string[],
    reach = this.step.reach
  ) {
    if (reach) {
      if (this.visited.has(unit.identity)) return
      this.visited.set(unit.identity, "reach")
      this.queue.push({
        unit,
        chain: [...chain, labelOf(unit)],
        session: false,
        quiet: false,
        reach: true,
      })
      return
    }
    const session =
      unit.class === "policy" ||
      (this.step.session &&
        !(
          unit.class === "function" &&
          pinnedSettingProblem(unit, this.scope.units) === undefined
        ))
    const seen = this.visited.get(unit.identity)
    if (seen === "session" || (seen === "pinned" && !session)) return
    this.visited.set(unit.identity, session ? "session" : "pinned")
    this.queue.push({
      unit,
      chain: [...chain, labelOf(unit)],
      session,
      quiet: seen === "pinned",
      reach: false,
    })
  }

  /** Розібрані оператори чи вирази в контексті одиниці ланцюжка `chain`. */
  trees(trees: readonly unknown[], chain: readonly string[], bound: boolean) {
    this.step = { chain, session: false, quiet: false, reach: false }
    for (const tree of trees) {
      if (sideEffectOf(tree) !== undefined) this.report(chain, "query")
      this.references(treeReferences(tree, this.scope.parse, bound), chain)
    }
  }

  run(): HeadJudgement {
    for (
      let step = this.queue.shift();
      step !== undefined;
      step = this.queue.shift()
    ) {
      this.step = step
      if (step.reach) {
        this.references(this.index.reach(step.unit), step.chain)
        continue
      }
      const analysis = this.index.analysis(step.unit)
      for (const p of analysis.problems) {
        if (step.unit === this.pinnedRoot && pinnedSettingFinding(p)) continue
        this.report(step.chain, p.construct, p.detail)
      }
      this.references(analysis.refs, step.chain)
      if (step.session) this.references(analysis.zoneRefs, step.chain)
    }
    return {
      findings: [...this.found.values()],
      scopeSets: [...this.scopeSets.values()],
      relations: this.relations,
    }
  }

  private references(refs: readonly Reference[], chain: readonly string[]) {
    for (const ref of refs) {
      if (ref.space === "proc") this.call(ref, chain)
      else if (ref.space === "rel") this.relation(ref, chain)
      else if (ref.space === "operator")
        this.report(chain, "operator", ref.name)
      else if (ref.space === "setting") this.report(chain, "setting", ref.name)
      else if (ref.space === "regcast") this.report(chain, "call", ref.name)
      // З порожнім шляхом функції `x.f` розв'язується лише в `pg_catalog`.
      else if (ref.bound) this.attribute(ref.name, chain)
    }
  }

  /**
   * Виклик (`docs/architecture/application-sql.md` «Голови»): функція моделі —
   * під тим самим правилом (кожне перевантаження; агрегат тіла не має, а з тим
   * самим ім'ям Postgres може розв'язати виклик саме в нього — тож `call` усе
   * ім'я); довірена функція, що лише читає; вбудована з переліку —
   * некваліфікована чи `pg_catalog.`. У поданні й політиці некваліфікована
   * вбудована розв'язується за шляхом сесії, тож і вона мусить бути
   * кваліфікована.
   */
  private call(ref: Reference, chain: readonly string[]) {
    const { schema, name } = ref
    if (schema === undefined) {
      // Некваліфікований виклик моделі в тілі й у DDL уже відмовлено
      // (`dynamicText`, fail-closed DDL), тож досяжності тут нікуди вести.
      if (ref.bound) this.report(chain, "unqualified", name)
      else if (!this.scope.builtins.has(name)) this.report(chain, "call", name)
      return
    }
    const qualified = `${schema}.${name}`
    if (schema === "pg_catalog") {
      if (!this.scope.builtins.has(name)) this.report(chain, "call", qualified)
      return
    }
    // Дослівна функція множини — не ціль виклику голови (Р-F1-10): її тіло
    // судиться як корінь виду, а виклик іде лише через обгортку.
    const kind = directScopeSetCall(ref, this.scope.scopeSets)
    if (kind !== undefined) {
      const key = `${chain.join(ARROW)}\0${qualified}`
      if (!this.step.quiet && !this.scopeSets.has(key))
        this.scopeSets.set(key, { chain, call: qualified, kind })
      return
    }
    const routines = this.index.routinesNamed(name, schema)
    if (this.step.reach) {
      this.routines(routines, chain)
      return
    }
    if (routines.length > 0) {
      if (routines.some((u) => u.class !== "function")) {
        this.report(chain, "call", qualified)
      } else {
        for (const unit of routines) this.enqueue(unit, chain)
      }
      return
    }
    if (!this.scope.trusted.has(qualified))
      this.report(chain, "call", qualified)
  }

  /**
   * Кожна підпрограма моделі, яку веде крок досяжності: функція, процедура й
   * агрегат — його складові (`SFUNC`, `FINALFUNC`…) виконуються в транзакції
   * агента, тож крок іде до них (`Index.reach` агрегату).
   */
  private routines(units: readonly VerbatimUnit[], chain: readonly string[]) {
    for (const unit of units) this.enqueue(unit, chain)
  }

  /** Запис `x.f` — виклик кожної функції моделі `f`, що має параметр. */
  private attribute(name: string, chain: readonly string[]) {
    const routines = this.index
      .routinesNamed(name)
      .filter((u) => u.class !== "function" || callableAsAttribute(u))
    if (this.step.reach) {
      this.routines(routines, chain)
      return
    }
    if (routines.some((u) => u.class !== "function")) {
      this.report(chain, "call", name)
      return
    }
    for (const unit of routines) this.enqueue(unit, chain)
  }

  /**
   * Відношення (`docs/architecture/application-sql.md` «Голови»): кваліфіковані
   * таблиця виду чи `CustomTable` поза схемою платформи або подання моделі під
   * тим самим правилом. Таблиця з RLS обчислює посеред команди дослівні
   * політики читання, тож вони судяться як вирази з політикою в ланцюжку; з RLS
   * `off` політик Postgres не обчислює. Крім того, кожна досягнута таблиця веде
   * кроком досяжності (#725) до всього прикріпленого до неї SQL
   * (`Index.attached`): усіх її політик (пише й той, хто читає), тригерів,
   * доменів типів її колонок (їхній `DEFAULT` і базових доменів) і виразів
   * метаданих (`declaredExpressions`: `DEFAULT`, генеровані колонки, CHECK,
   * вирази й предикати індексів), — і до таблиць, FK яких з каскадною дією
   * (`CASCADING_FK_ACTIONS`) посилається на неї, — до нерухомої точки.
   */
  private relation(ref: Reference, chain: readonly string[]) {
    const { schema, name } = ref
    if (schema === undefined) {
      this.report(chain, "unqualified", name)
      return
    }
    const qualified = `${schema}.${name}`
    const views = this.index.viewsNamed(schema, name)
    for (const view of views) this.enqueue(view, chain)
    const table = this.scope.readable.get(qualified)
    if (table === undefined) {
      if (views.length === 0) this.report(chain, "relation", qualified)
      return
    }
    const { reach } = this.step
    if (!this.step.quiet && !reach)
      this.relations.push({ chain, relation: qualified })
    // Ключ обходу ділить множину з ідентичностями одиниць, тож складається
    // тим самим правилом `identity.ts`. Політики читання судяться завжди в
    // контексті `session`, тож таблиця — раз; крок досяжності — теж раз,
    // під своїм ключем: прочитана головою таблиця досяжна так само.
    const key = unitIdentity("table", schema, name)
    const rls = table.rowLevelSecurity !== "off"
    if (!reach && !this.visited.has(key)) {
      this.visited.set(key, "session")
      if (rls)
        for (const policy of this.index.policiesOn(table, true))
          this.enqueue(policy, chain)
    }
    const reachKey = `reach:${key}`
    if (this.visited.has(reachKey)) return
    this.visited.set(reachKey, "reach")
    const attached = this.index.attached(table)
    for (const unit of attached.units) this.enqueue(unit, chain, true)
    for (const { label, refs } of attached.expressions)
      this.reached(refs, [...chain, label])
    for (const child of this.scope.readable.values()) {
      if (
        child.foreignKeys.some(
          (fk) =>
            fk.references.schema === schema &&
            fk.references.table === name &&
            (CASCADING_FK_ACTIONS.has(fk.onDelete) ||
              CASCADING_FK_ACTIONS.has(fk.onUpdate))
        )
      )
        this.cascade(child, chain)
    }
  }

  /** Таблиця, яку змінює каскад FK: крок досяжності з нею в ланцюжку. */
  private cascade(table: PhysicalTable, chain: readonly string[]) {
    const label = `${table.schema}.${table.name}`
    this.reached(
      [{ space: "rel", schema: table.schema, name: table.name, bound: false }],
      [...chain, label]
    )
  }

  /** Посилання кроком досяжності з ланцюжком `chain`. */
  private reached(refs: readonly Reference[], chain: readonly string[]) {
    const step = this.step
    this.step = { ...step, chain, reach: true }
    this.references(refs, chain)
    this.step = step
  }
}

/**
 * Функція-запит (`docs/architecture/application-sql.md` «Голови») і все, що
 * вона досягає: форма, виклики, відношення, подання й політики прочитаних
 * таблиць.
 */
export function judgeQueryFunction(
  unit: VerbatimUnit,
  scope: HeadScope,
  chain: readonly string[],
  pinned: boolean
): HeadJudgement {
  const { judgements } = indexOf(scope)
  const key = `${unit.identity}\0${chain.join(ARROW)}\0${pinned}`
  let judgement = judgements.get(key)
  if (judgement === undefined) {
    const walk = new Walk(scope)
    walk.start(unit, chain, pinned)
    judgement = walk.run()
    judgements.set(key, judgement)
  }
  return judgement
}

/**
 * `sql.scope-set-direct-call` на кожен прямий виклик дослівної функції
 * множини, який знайшов суддя голів: один для кожного місця, що звітує
 * судження (голови, CHECK доменів, функції політик).
 */
export function scopeSetDiagnostics(
  judgement: HeadJudgement,
  file: string,
  line: number
): Diagnostic[] {
  return judgement.scopeSets.map((s) =>
    scopeSetCallDiagnostic(file, "", {
      unit: s.chain.join(ARROW),
      call: s.call,
      kind: s.kind,
      line,
    })
  )
}

/** Ролі посилань реквізитів і констант: ціль читає перевірка посилання ядра. */
const COMMAND_REFERENCE_ROLES: ReadonlySet<ResolvedReference["role"]> = new Set(
  [
    "attribute.ref",
    "attribute.allowedType",
    "catalog.owner",
    "constant.ref",
    "constant.allowedType",
  ]
)

/**
 * `sql.scope-set-direct-call` на прямому виклику дослівної функції множини в
 * замиканні обходу від ядер команд (#725, клас «досяжне агентом»): ядро —
 * `SECURITY INVOKER` під роллю команд, пише таблиці виду (каскад FK з них
 * досягає прийнятих таблиць і їхніх тригерів) і читає цілі `Ref` у перевірці
 * посилання (`EXISTS` під RLS цілі обчислює її дослівні політики). Тож
 * функцію проєкту там прочитав би агент без закріплення — помилка без
 * винятку боргу. Голови досягає власний суддя тим самим обходом. Діагностика
 * — у файлі об'єкта кореневої таблиці.
 */
export function checkAgentReach(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  physical: PhysicalSnapshot,
  scope: HeadScope
): Diagnostic[] {
  if (scope.scopeSets.size === 0) return []
  const kindObjects = new Set(
    objects.filter((o) => !isDeclaredTable(o)).map((o) => o.id ?? "")
  )
  const targets = new Set(
    references
      .filter(
        (r) =>
          COMMAND_REFERENCE_ROLES.has(r.role) &&
          kindObjects.has(r.from.objectId)
      )
      .map((r) => r.to.id)
  )
  const files = new Map(objects.map((o) => [o.id ?? "", o.file]))
  const fileOf = new Map<string, string>()
  const roots = physical.tables.filter((t) => {
    if (!isObjectOrigin(t.origin)) return false
    const id = t.origin.objectId
    const file = files.get(id)
    if (file === undefined || !(kindObjects.has(id) || targets.has(id)))
      return false
    fileOf.set(`${t.schema}.${t.name}`, file)
    return true
  })
  const walk = new Walk(scope)
  walk.tables(roots)
  return walk.run().scopeSets.map((s) =>
    scopeSetCallDiagnostic(fileOf.get(s.chain[0] ?? "") ?? "", "", {
      unit: s.chain.join(ARROW),
      call: s.call,
      kind: s.kind,
    })
  )
}

/**
 * Розібрані оператори чи вирази за правилами відношень і викликів
 * Правила 3. `bound` — імена зв'язано під час створення (подання, вираз
 * політики, CHECK домену): тоді й виклик вбудованої мусить бути
 * кваліфікованим.
 */
export function judgeQuery(
  trees: readonly Node[],
  scope: HeadScope,
  chain: readonly string[],
  bound: boolean
): HeadJudgement {
  const walk = new Walk(scope)
  walk.trees(trees, chain, bound)
  return walk.run()
}

interface DomainTree {
  typeName?: { names?: { String?: { sval?: string } }[] }
  constraints?: {
    Constraint?: { contype?: string; raw_expr?: Node }
  }[]
}

/**
 * CHECK кожного домену моделі (`docs/architecture/application-sql.md`
 * «Голови»), борг теж: голова виконує його, коли приводить значення до домену
 * (приведення, змінна, параметр, `NEW`), а типи в голові не відстежуються — тож
 * CHECK судиться як вираз Правила 3, зв'язаний під час створення за шляхом
 * сесії.
 */
export function checkDomainChecks(
  units: readonly VerbatimUnit[],
  scope: HeadScope
): Diagnostic[] {
  const found: Diagnostic[] = []
  for (const unit of units) {
    if (unit.class !== "domain") continue
    const domain = (unit.tree as { CreateDomainStmt?: DomainTree })
      .CreateDomainStmt
    const checks = (domain?.constraints ?? []).flatMap((c) =>
      c.Constraint?.contype === "CONSTR_CHECK" &&
      c.Constraint.raw_expr !== undefined
        ? [c.Constraint.raw_expr]
        : []
    )
    if (checks.length === 0) continue
    const label = `${unit.schema}.${unit.name}`
    const judgement = judgeQuery(checks, scope, [label], true)
    found.push(...scopeSetDiagnostics(judgement, unit.file, unit.line))
    for (const finding of judgement.findings) {
      found.push(
        diagnostic("sql.domain-check-not-allowed", unit.file, "", {
          domain: label,
          chain: finding.chain.join(ARROW),
          construct: finding.construct,
          ...(finding.detail === undefined ? {} : { detail: finding.detail }),
          line: unit.line,
        })
      )
    }
  }
  return found
}

/**
 * Оператори, якими обробник перевіряє рядок
 * (`docs/architecture/application-sql.md` «Голови»). Запис в інші таблиці —
 * TS-хуки П4 (платформна спека Р23): обробник посеред команди лише перевіряє й
 * присвоює `NEW`. `declare` — службовий оператор оголошень. `ASSERT` — ні: його
 * вимикає налаштування сесії `plpgsql.check_asserts`, а перевірці, яку може
 * вимкнути клієнт, суддя не довіряє — перевіряють `IF … THEN RAISE`.
 */
const HANDLER_STATEMENTS: ReadonlySet<string> = new Set([
  "block",
  "assign",
  "if",
  "case",
  "loop",
  "while",
  "fori",
  "fors",
  "foreach_a",
  "exit",
  "return",
  "raise",
  "perform",
  "execsql",
  "declare",
])

/** Оператори, запит яких — рівно один `SELECT`. */
const QUERY_STATEMENTS: ReadonlySet<string> = new Set([
  "execsql",
  "fors",
  "perform",
])

/**
 * Правило 2: обробник — `plpgsql` з ефективним порожнім `search_path`, кожен
 * оператор якого — з `HANDLER_STATEMENTS`, запит `execsql` (лише з `INTO`),
 * `fors` і `perform` — один `SELECT`, а кожен вираз (зокрема ціль
 * присвоєння) — без побічних ефектів і за правилами відношень і викликів
 * Правила 3 у контексті функції. Частина тіла, яку порт не прочитав, —
 * `unread`: суддя дозвільний.
 */
export function judgeHandler(
  unit: VerbatimUnit,
  scope: HeadScope
): HeadJudgement {
  const chain = [labelOf(unit)]
  const walk = new Walk(scope)
  // Тіло самої голови судить цей суддя, а не обхід функцій-запитів.
  walk.mark(unit)
  if (routineLanguage(unit.tree as Node) !== "plpgsql") {
    walk.report(chain, "language")
    return walk.run()
  }
  if (!hasEffectiveEmptySearchPath(unit, scope.units)) {
    walk.report(chain, "searchPath")
  }
  const body = scope.plpgsql(unit.sql)
  if (!body.ok || body.fn === undefined) {
    walk.report(chain, "unread")
    return walk.run()
  }
  if (body.fn.unreadLines.length > 0) walk.report(chain, "unread")
  for (const statement of body.fn.statements) {
    if (!HANDLER_STATEMENTS.has(statement.type)) {
      walk.report(chain, "statement", statement.type)
      continue
    }
    if (QUERY_STATEMENTS.has(statement.type)) {
      const kind = queryStatementProblem(statement, scope.parse)
      if (kind !== undefined) {
        walk.report(chain, "statement", kind)
        continue
      }
    }
    for (const e of statement.expressions) {
      const parsed = expressionTexts(e)?.map((text) => scope.parse(text))
      if (parsed === undefined || parsed.some((p) => !p.ok)) {
        walk.report(chain, "unread")
        continue
      }
      for (const p of parsed) {
        if (p.ok)
          walk.trees(
            p.statements.map((s) => s.stmt),
            chain,
            false
          )
      }
    }
  }
  return walk.run()
}

/**
 * Запит `execsql`, `fors` чи `perform`, що не є одним `SELECT`: вузол запиту
 * (`InsertStmt`, `VariableSetStmt`…); `SELECT` оператора `execsql` без
 * `INTO` — `execsql`. Нерозбірний запит судить читання виразів (`unread`).
 */
function queryStatementProblem(
  statement: PlpgsqlStatement,
  parse: SqlParser
): string | undefined {
  const query = statement.expressions.find((e) => e.role === "statement")
  if (query === undefined) return statement.type
  const parsed = parse(query.query)
  if (!parsed.ok) return undefined
  const [only, ...rest] = parsed.statements
  if (only === undefined) return statement.type
  const key = Object.keys(only.stmt)[0] ?? statement.type
  if (key !== "SelectStmt" || rest.length > 0) return key
  if (statement.type === "execsql" && query.into !== true) return "execsql"
  return undefined
}

/** Обробники підписок: ідентичність → чи пише він рядок таблиці провайдера. */
function handlersOf(
  objects: readonly ParsedObject[],
  project: Project
): Map<string, boolean> {
  const handlers = new Map<string, boolean>()
  for (const object of objects) {
    const spec = KIND_REGISTRY[object.kind].subscription?.(object.data)
    if (spec === undefined) continue
    const identity = functionIdentity(
      spec.handler.schema ?? project.defaultSchema,
      spec.handler.name,
      []
    )
    const provider =
      spec.event === "beforeWrite" &&
      spec.sources.some((source) => "providerTable" in source)
    handlers.set(identity, (handlers.get(identity) ?? false) || provider)
  }
  return handlers
}

/**
 * Функції множини й функції значень виміру — функції-запити: корені голів.
 * Ціллю виклику голови дослівна функція множини не буває (`Walk.call`,
 * Р-F1-10) — її тіло судиться лише як корінь свого виду.
 */
export function queryHeads(project: Project): Set<string> {
  return new Set([
    ...project.scopeKinds.flatMap((kind) =>
      typeof kind.setFunction === "string"
        ? []
        : [
            functionIdentity(
              kind.setFunction.schema ?? project.defaultSchema,
              kind.setFunction.name,
              []
            ),
          ]
    ),
    ...project.accessDimensions.flatMap((dimension) =>
      "function" in dimension.values
        ? [
            functionIdentity(
              dimension.values.function.schema ?? project.defaultSchema,
              dimension.values.function.name,
              []
            ),
          ]
        : []
    ),
  ])
}

/**
 * Ідентичності функцій-голів: обробники, функції множини й виміру, функції
 * закритих модулів. Виклик згенерованої функції, що пише, з голови судить
 * лише суддя голів (`call`), а не `sql.platform-function-call`.
 */
export function headFunctionIdentities(
  objects: readonly ParsedObject[],
  project: Project,
  units: readonly VerbatimUnit[]
): ReadonlySet<string> {
  const closed = closedModuleOwners(objects)
  return new Set([
    ...handlersOf(objects, project).keys(),
    ...queryHeads(project),
    ...units
      .filter(
        (u) =>
          u.class === "function" &&
          u.ownerFile !== undefined &&
          closed.has(u.ownerFile)
      )
      .map((u) => u.identity),
  ])
}

/**
 * Обробник `beforeWrite` таблиці провайдера не присвоює полів `NEW`
 * (`docs/architecture/application-sql.md` «Голови»): тригери платформи
 * переносять рядок провайдера в «Користувачі» й ідентичності, тож присвоєння
 * змінило б таблицю виду повз команду.
 */
function assignsNew(unit: VerbatimUnit, plpgsql: PlpgsqlParser): boolean {
  const body = plpgsql(unit.sql)
  if (!body.ok || body.fn === undefined) return false
  return body.fn.statements.some(
    (statement) =>
      statement.type !== "declare" &&
      (statement.target?.variable.split(", ") ?? []).some((name) => {
        const lower = name.toLowerCase()
        return lower === "new" || lower.startsWith("new.")
      })
  )
}

/**
 * `sql.head-not-allowed` (`docs/architecture/application-sql.md` «Голови») на
 * кожній голові, оболонка якої пройшла власну перевірку (`skip` — ідентичності
 * голів і ключі блоків з діагностикою оболонки): обробник — лише Правилом 2,
 * хоч би де лежав, решта функцій — Правилом 3, блок рухів — правилами відношень
 * і викликів.
 */
export function checkHeads(
  objects: readonly ParsedObject[],
  project: Project,
  units: readonly VerbatimUnit[],
  scope: HeadScope,
  skip: ReadonlySet<string>
): Diagnostic[] {
  const handlers = handlersOf(objects, project)
  const queries = queryHeads(project)
  const closed = closedModuleOwners(objects)
  const found: Diagnostic[] = []
  const emit = (
    file: string,
    head: string,
    line: number,
    judgement: HeadJudgement
  ) => {
    found.push(...scopeSetDiagnostics(judgement, file, line))
    for (const finding of judgement.findings) {
      found.push(headDiagnostic(file, head, line, finding, scope.foreign))
    }
  }
  for (const unit of units) {
    if (unit.class !== "function" || skip.has(unit.identity)) continue
    const head = labelOf(unit)
    const provider = handlers.get(unit.identity)
    if (provider !== undefined) {
      const judgement = judgeHandler(unit, scope)
      emit(unit.file, head, unit.line, {
        ...judgement,
        findings: [
          ...judgement.findings,
          ...(provider && assignsNew(unit, scope.plpgsql)
            ? [
                {
                  chain: [head],
                  construct: "statement" as const,
                  detail: "assign",
                },
              ]
            : []),
        ],
      })
    } else if (
      queries.has(unit.identity) ||
      (unit.ownerFile !== undefined && closed.has(unit.ownerFile))
    ) {
      emit(
        unit.file,
        head,
        unit.line,
        judgeQueryFunction(unit, scope, [head], queries.has(unit.identity))
      )
    }
  }
  for (const object of objects) {
    for (const block of object.movementBlocks ?? []) {
      const key = blockHeadKey(block)
      const head = scope.wrappers.get(key)
      if (head === undefined || skip.has(key)) continue
      const parsed = scope.parse(block.sql)
      if (!parsed.ok) continue
      emit(
        block.file,
        head,
        block.line,
        judgeQuery(
          parsed.statements.map((s) => s.stmt),
          scope,
          [head],
          false
        )
      )
    }
  }
  return found
}

/**
 * Ланки голів без довіри й без знімка (`docs/architecture/application-sql.md`
 * «Голови»): функції моделі, які голови — разом із функціями політик (спека
 * декларацій функцій §5.8) — кличуть (за `схема.ім'я`, некваліфіковане — у
 * будь-якій схемі), подання, які читають, і функції дослівних політик читання
 * прочитаних відношень — транзитивно. Оболонку кожної задає лише `CREATE`, тож
 * окремий `ALTER FUNCTION` на будь-яку з них — помилка раннього блоку
 * (`sql.function-settings-shell`).
 */
export function headLinks(
  objects: readonly ParsedObject[],
  project: Project | undefined,
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser,
  policyFunctions: PolicyFunctions
): VerbatimUnit[] {
  const closed = closedModuleOwners(objects)
  const heads = new Set([
    ...(project === undefined
      ? []
      : [...handlersOf(objects, project).keys(), ...queryHeads(project)]),
    ...policyFunctions.functions.map((f) => f.unit.identity),
  ])
  const visited = new Set<string>()
  const reached: VerbatimUnit[] = []
  const queue: VerbatimUnit[] = []
  const enqueue = (unit: VerbatimUnit) => {
    if (visited.has(unit.identity)) return
    visited.add(unit.identity)
    if (ROUTINES.has(unit.class)) reached.push(unit)
    queue.push(unit)
  }
  const named = (classes: ReadonlySet<string>, name: string, schema?: string) =>
    units.filter(
      (u) =>
        classes.has(u.class) &&
        u.name === name &&
        (schema === undefined || u.schema === schema)
    )
  const policies = units.filter(
    (u) => u.class === "policy" && readingPolicy(u) !== undefined
  )
  const follow = (refs: readonly Reference[]) => {
    for (const ref of refs) {
      if (ref.space === "proc") {
        for (const unit of named(ROUTINES, ref.name, ref.schema)) enqueue(unit)
      } else if (ref.space === "attribute") {
        if (ref.bound) {
          for (const unit of named(ROUTINES, ref.name)) enqueue(unit)
        }
      } else if (ref.space === "rel") {
        for (const view of named(VIEWS, ref.name, ref.schema)) enqueue(view)
        for (const policy of policies) {
          const on = statementTargets(policy.tree as Node, "").some(
            (t) =>
              t.object === ref.name &&
              (t.schema === "" ||
                ref.schema === undefined ||
                t.schema === ref.schema)
          )
          if (on) enqueue(policy)
        }
      }
    }
  }
  for (const unit of units) {
    if (
      unit.class === "function" &&
      (heads.has(unit.identity) ||
        (unit.ownerFile !== undefined && closed.has(unit.ownerFile)))
    ) {
      enqueue(unit)
    }
  }
  for (const object of objects) {
    for (const block of object.movementBlocks ?? []) {
      const parsed = parse(block.sql)
      if (parsed.ok) {
        follow(
          parsed.statements.flatMap((s) => treeReferences(s.stmt, parse, false))
        )
      }
    }
  }
  for (let unit = queue.shift(); unit !== undefined; unit = queue.shift()) {
    follow(linkReferences(unit, parse, plpgsql))
  }
  return reached
}

/** Що називає одиниця для `headLinks`: усе, що виконує тіло, і вирази. */
function linkReferences(
  unit: VerbatimUnit,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): Reference[] {
  if (unit.class === "policy") {
    const qual = readingPolicy(unit)?.qual
    return qual === undefined ? [] : treeReferences(qual, parse, true)
  }
  if (VIEWS.has(unit.class)) return treeReferences(unit.tree, parse, true)
  if (unit.class !== "function" && unit.class !== "procedure") return []
  const body = routineBody(unit.tree as Node, unit.sql, parse, plpgsql)
  return [
    ...body.statements.flatMap(({ stmt }) =>
      treeReferences(stmt, parse, false)
    ),
    ...body.values.flatMap(({ text }) => {
      const parsed = parse(text)
      return parsed.ok
        ? parsed.statements.flatMap((s) => treeReferences(s.stmt, parse, false))
        : []
    }),
    ...treeReferences(creationTree(unit), parse, true),
  ]
}
