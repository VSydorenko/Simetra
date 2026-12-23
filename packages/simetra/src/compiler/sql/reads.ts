import type { Node } from "libpg-query"
import { hasEffectiveEmptySearchPath, routineLanguage } from "./closed-forms"
import {
  isBuiltinSetConfig,
  literalDynamicText,
  literalText,
} from "./command-context"
import { unitCalls, unitRelations, type ReferencedName } from "./dependencies"
import { attributeNames, callableAsAttribute } from "./attribute-names"
import { expressionTexts } from "./heads"
import type { SqlParser } from "./parse"
import type { PlpgsqlParser } from "./plpgsql"
import type { VerbatimUnit } from "./units"

/*
 * Обхід читань для `sql.definer-reads-rls` (платформна спека §6.7): які таблиці
 * читає одиниця сама й через функції та подання моделі, яких досягає. Межу
 * довіри коду, що виконується посеред команди, судить суддя голів
 * (`heads.ts`), тож тут немає ні класифікації викликів, ні недосудності:
 * кожна недосудна форма тіла (інша мова, нелітеральний `EXECUTE`,
 * непрочитаний текст) — помилка раннього блоку
 * (`docs/architecture/application-sql.md` «Дозволені оператори тіла»).
 */

/** Класи простору `pg_proc`, у які розв'язується виклик. */
const ROUTINES: ReadonlySet<string> = new Set([
  "function",
  "procedure",
  "aggregate",
])
/** Класи з тілом, яке виконується; агрегат лише називає функції-складові. */
const BODIES: ReadonlySet<string> = new Set(["function", "procedure"])
const VIEWS: ReadonlySet<string> = new Set(["view", "materializedView"])
/** Тимчасова схема сесії: Postgres шукає в ній відношення першою. */
const TEMP_SCHEMA = "pg_temp"

/**
 * Посилання одиниці. `bound` — ім'я зв'язано під час створення з
 * `search_path` сесії (значення аргументів за замовчуванням, тіло `BEGIN
 * ATOMIC`, подання), а не з `search_path` функції під час виконання.
 * `attribute` — запис `x.f`, яким Postgres кличе `f(x)`.
 */
interface Reference extends ReferencedName {
  space: "proc" | "rel" | "attribute"
  bound: boolean
}

interface Analysis {
  refs: Reference[]
  /**
   * Одиниця сама змінює `search_path` (`SET`, `RESET`, `set_config`): далі в
   * її тілі некваліфіковане ім'я розв'язується вже не за шляхом `CREATE`.
   */
  pathWrite: boolean
  /** Дерева прочитаних операторів: тексту тіла чи самої одиниці без тіла. */
  statements: unknown[]
  /**
   * Розбір прочитав усе, що виконується: тіло іншої мови, нерозбірний текст,
   * нелітеральний `EXECUTE` чи нерозбірна межа присвоєння — `false`. Обхід
   * таку одиницю пропускає мовчки (недосудність судить ранній блок), а
   * споживач, якому потрібна повнота, судить її сам (fail-closed).
   */
  complete: boolean
}

interface FunctionTree {
  options?: { DefElem?: { defname?: string; arg?: unknown } }[]
  sql_body?: unknown
}

/**
 * Функції, процедури, агрегати й подання моделі, яких одиниця досягає
 * викликами (зокрема записом `x.f`) і читанням подань; сама одиниця не
 * входить. Некваліфіковане ім'я з ефективним порожнім шляхом одиниці — лише
 * вбудоване, інакше — кожна одиниця моделі з таким ім'ям (fail-closed).
 */
export function reachableUnits(
  head: VerbatimUnit,
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): VerbatimUnit[] {
  const analysis = analyze(head, parse, plpgsql)
  return unitsFrom(
    analysis.refs,
    emptyPathOf(head, analysis, units),
    new Set([head.identity]),
    units,
    parse,
    plpgsql
  )
}

/**
 * Відношення й виклики запиту і кожної одиниці моделі, якої він досягає, —
 * тим самим розбором і обходом, що `reachableUnits` і `unitReads`. Запит —
 * тіло обгортки з порожнім `search_path`, тож запис `x.f` у ньому функції
 * моделі не кличе; некваліфіковане ім'я — збіг у будь-якій схемі
 * (fail-closed).
 */
export function queryReads(
  tree: unknown,
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): Pick<UnitReads, "relations" | "calls"> {
  const refs = treeReferences(tree, parse, true).filter(
    (ref) => ref.space !== "attribute"
  )
  const reached = unitsFrom(refs, false, new Set(), units, parse, plpgsql).map(
    (unit) => unitReads(unit, units, parse, plpgsql)
  )
  return {
    relations: [
      ...refs.filter((ref) => ref.space === "rel"),
      ...reached.flatMap((r) => r.relations),
    ],
    calls: [
      ...refs.filter((ref) => ref.space === "proc"),
      ...reached.flatMap((r) => r.calls),
    ],
  }
}

/** Обхід одиниць моделі від посилань `start`; `visited` — уже пройдені. */
function unitsFrom(
  start: readonly Reference[],
  startEmptyPath: boolean,
  visited: Set<string>,
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): VerbatimUnit[] {
  const routines = units.filter((u) => ROUTINES.has(u.class))
  const views = units.filter((u) => VIEWS.has(u.class))
  const reached: VerbatimUnit[] = []
  const follow = (refs: readonly Reference[], emptyPath: boolean) => {
    for (const ref of refs) {
      const empty = emptyPath && !ref.bound
      if (ref.schema === undefined && empty) continue
      const pool = ref.space === "rel" ? views : routines
      for (const target of pool) {
        if (
          target.name === ref.name &&
          (ref.schema === undefined || target.schema === ref.schema) &&
          (ref.space !== "attribute" || callableAsAttribute(target))
        ) {
          if (visited.has(target.identity)) continue
          visited.add(target.identity)
          reached.push(target)
        }
      }
    }
  }
  follow(start, startEmptyPath)
  // `reached` росте під час обходу: він сам є чергою.
  for (const unit of reached) {
    const analysis = analyze(unit, parse, plpgsql)
    follow(analysis.refs, emptyPathOf(unit, analysis, units))
  }
  return reached
}

/**
 * Порожній `search_path` під час виконання тіла: ефективний порожній шлях
 * функції, якого тіло саме не змінює.
 */
function emptyPathOf(
  unit: VerbatimUnit,
  analysis: Analysis,
  units: readonly VerbatimUnit[]
): boolean {
  return (
    BODIES.has(unit.class) &&
    !analysis.pathWrite &&
    hasEffectiveEmptySearchPath(unit, units)
  )
}

/**
 * Відношення, які одиниця читає чи пише, з того самого розбору, що й обхід
 * (тіло `sql`, вирази plpgsql, текст літерального `EXECUTE`, визначення
 * подання): два прочитання одного тіла розійшлися б. Некваліфіковане ім'я з
 * порожнім `search_path` — `pg_temp.<ім'я>`: Postgres шукає відношення спершу
 * в тимчасовій схемі сесії, навіть не названій у шляху, і лише потім у
 * `pg_catalog`. Тимчасову таблицю створює викликач, тож таке читання
 * definer-функції він підміняє; жодне відношення моделі в `pg_temp` не живе,
 * і споживач судить його як невідоме (fail-closed). Решта некваліфікованих —
 * без схеми (збіг у будь-якій схемі, fail-closed): шлях, за яким Postgres їх
 * розв'яже, статично не відомий.
 */
export function relationReads(
  unit: VerbatimUnit,
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): ReferencedName[] {
  return unitReads(unit, units, parse, plpgsql).relations
}

/** Читання одиниці з одного розбору (`unitReads`). */
export interface UnitReads {
  /** Відношення — як `relationReads`. */
  relations: ReferencedName[]
  /**
   * Виклики функцій, процедур і агрегатів (простір `proc`; запис `x.f` сюди
   * не входить). Некваліфіковане ім'я з ефективним порожнім шляхом одиниці — лише
   * вбудоване, тож його немає, як і в обході `reachableUnits`.
   */
  calls: ReferencedName[]
  /** Дерева прочитаних операторів — для суду форми запиту, а не лише імен. */
  statements: unknown[]
  /** Чи розбір прочитав усе, що виконується (`Analysis.complete`). */
  complete: boolean
}

/**
 * Відношення й виклики одиниці з того самого розбору, що обхід, і стан його
 * повноти: споживач, що класифікує одиниці за їхніми читаннями, не мусить
 * мати другого прочитання тіла.
 */
export function unitReads(
  unit: VerbatimUnit,
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): UnitReads {
  const analysis = analyze(unit, parse, plpgsql)
  const empty = emptyPathOf(unit, analysis, units)
  const relations = analysis.refs.flatMap((ref): ReferencedName[] => {
    if (ref.space !== "rel") return []
    if (ref.schema === undefined)
      return empty && !ref.bound
        ? [{ schema: TEMP_SCHEMA, name: ref.name }]
        : [{ name: ref.name }]
    return [{ schema: ref.schema, name: ref.name }]
  })
  const calls = analysis.refs.flatMap((ref): ReferencedName[] => {
    if (ref.space !== "proc") return []
    if (ref.schema === undefined && empty && !ref.bound) return []
    return [
      ref.schema === undefined
        ? { name: ref.name }
        : { schema: ref.schema, name: ref.name },
    ]
  })
  return {
    relations,
    calls,
    statements: analysis.statements,
    complete: analysis.complete,
  }
}

function analyze(
  unit: VerbatimUnit,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): Analysis {
  if (BODIES.has(unit.class)) return analyzeBody(unit, parse, plpgsql)
  return {
    refs: treeReferences(unit.tree, parse, true),
    pathWrite: writesSearchPath(unit.tree),
    statements: [unit.tree],
    complete: true,
  }
}

function analyzeBody(
  unit: VerbatimUnit,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): Analysis {
  const fn = (unit.tree as { CreateFunctionStmt?: FunctionTree })
    .CreateFunctionStmt
  if (fn === undefined)
    return { refs: [], pathWrite: false, statements: [], complete: false }
  const options = fn.options ?? []
  // Усе, крім рядкового тіла, зв'язано під час створення: значення
  // аргументів за замовчуванням і тіло `BEGIN ATOMIC` (`sql_body`).
  const refs = treeReferences(
    {
      CreateFunctionStmt: {
        ...fn,
        options: options.filter((o) => o.DefElem?.defname !== "as"),
      },
    },
    parse,
    true
  )
  let pathWrite = false
  let complete = true
  const statements: unknown[] = []
  const done = () => ({ refs, pathWrite, statements, complete })
  // Текст тіла, що виконується з `search_path` функції; нерозбірний текст
  // уже відмовляє ранній блок (`docs/architecture/application-sql.md`
  // «Дозволені оператори тіла»).
  const read = (text: string) => {
    const parsed = parse(text)
    if (!parsed.ok) {
      complete = false
      return
    }
    for (const s of parsed.statements) {
      refs.push(...treeReferences(s.stmt, parse, false))
      pathWrite ||= writesSearchPath(s.stmt)
      statements.push(s.stmt)
    }
  }
  const language = routineLanguage(unit.tree as Node)
  if (language === "sql") {
    if (fn.sql_body !== undefined) {
      statements.push(fn.sql_body)
      return done()
    }
    const body = (
      options.find((o) => o.DefElem?.defname === "as")?.DefElem?.arg as
        { List?: { items?: { String?: { sval?: string } }[] } } | undefined
    )?.List?.items?.[0]?.String?.sval
    if (body !== undefined) read(body)
    else complete = false
    return done()
  }
  complete = false
  if (language !== "plpgsql") return done()
  const body = plpgsql(unit.sql)
  if (!body.ok || body.fn === undefined) return done()
  complete = true
  for (const statement of body.fn.statements) {
    for (const e of statement.expressions) {
      if (e.role === "dynamic") {
        // Літеральний текст — звичайний SQL, лише записаний рядком.
        const text = literalDynamicText(e.query, parse)
        if (text !== undefined) read(text)
        else complete = false
        continue
      }
      const texts = expressionTexts(e)
      if (texts === undefined) complete = false
      for (const text of texts ?? []) read(text)
    }
  }
  return done()
}

/**
 * Чи оператор змінює `search_path`: `SET`/`RESET search_path`, `RESET ALL`
 * чи вбудований `set_config` з ім'ям `search_path` або нелітеральним ім'ям
 * (fail-closed).
 */
function writesSearchPath(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(writesSearchPath)
  if (typeof value !== "object" || value === null) return false
  const node = value as Record<string, unknown>
  const set = node.VariableSetStmt as { kind?: string; name?: string }
  if (
    set !== undefined &&
    (set.kind === "VAR_RESET_ALL" || set.name?.toLowerCase() === "search_path")
  ) {
    return true
  }
  const call = node.FuncCall as
    | { funcname?: { String?: { sval?: string } }[]; args?: unknown[] }
    | undefined
  if (call !== undefined && isBuiltinSetConfig(call.funcname)) {
    const name = literalText(call.args?.[0])
    if (name === undefined || name.toLowerCase() === "search_path") return true
  }
  return Object.values(node).some(writesSearchPath)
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
  ]
}
