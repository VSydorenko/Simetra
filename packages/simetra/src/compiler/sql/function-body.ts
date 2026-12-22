import type { Node } from "libpg-query"
import {
  PLATFORM_SCHEMA,
  type Project,
  type SqlFunctionDeclaration,
} from "simetra/model"
import { diagnostic, type Diagnostic } from "../diagnostics"
import { PLATFORM_READ_FUNCTIONS } from "../platform/names"
import { RIGHTS_FUNCTIONS } from "../rights/functions"
import type { DeclaredFunction } from "./declarations"
import { firstStatementOk } from "./guard-of"
import type { ParsedObject } from "../stages/files"
import {
  closedModuleOwners,
  closedShellProblem,
  hasEffectiveEmptySearchPath,
  routineLanguage,
  ruledFunctions,
} from "./closed-forms"
import { outlivesTransaction } from "./builtin-exclusions"
import {
  callsSqlText,
  builtinCallName,
  foreignProviderCall,
  type DefElemNode,
  doBlockFunction,
  isBuiltinSetConfig,
  literalDynamicText,
  literalText,
  optionText,
  type ProviderCalls,
} from "./command-context"
import {
  textCalls,
  unitCalls,
  unitRelations,
  type ReferencedName,
} from "./dependencies"
import type { SqlParser } from "./parse"
import { isCatalogType } from "./identity"
import type { PlpgsqlParser } from "./plpgsql"
import type { PolicyFunctions } from "./policy-functions"
import { splitAssignment } from "./rewrite/plpgsql-body"
import {
  directScopeSetCall,
  scopeSetCallDiagnostic,
  type ScopeSetFunctions,
} from "./scope-set-calls"
import { isStatementKey } from "./unit-target"
import type { VerbatimUnit } from "./units"

/** Подання моделі, що може бути ціллю `REFRESH` чи DML тіла. */
export type ModelView = Pick<VerbatimUnit, "class" | "schema" | "name" | "tree">

/** Подання й матеріалізовані подання серед одиниць моделі. */
export function modelViews(
  units: readonly Pick<VerbatimUnit, "class" | "schema" | "name" | "tree">[]
): ModelView[] {
  return units.filter(
    (u) => u.class === "view" || u.class === "materializedView"
  )
}

/**
 * Оператор тіла поза переліком і рядок від початку тексту одиниці (1 —
 * перший рядок). `statement` — вузол дерева розбору або `language`,
 * `nonLiteralExecute`, `dynamicText`, `unread`.
 */
export interface BodyProblem {
  statement: string
  line: number
  /**
   * Виклик функції сесії Supabase (`sql.provider-function-foreign`):
   * лише в `dynamicText`, де цей виклик лише й відмовлено.
   */
  foreign?: string
}

/** Оператор, який тіло виконує, і його рядок від початку тексту одиниці. */
export interface ExecutedStatement {
  stmt: Node
  line: number
}

/**
 * Усе, що виконує тіло функції чи процедури: оператори (рядкове тіло
 * `LANGUAGE sql`, `BEGIN ATOMIC`, оператори plpgsql, текст літерального
 * `EXECUTE`, блоки `DO` і тіла функцій, визначених у тілі, — рекурсивно, з
 * вкладеними операторами) і тексти виразів plpgsql як `SELECT`. `problem` —
 * перша частина тіла, яку статично не прочитати: мова поза `sql`/`plpgsql`,
 * нелітеральний `EXECUTE`, нерозбірний чи непрочитаний портом текст.
 */
export interface RoutineBody {
  statements: ExecutedStatement[]
  values: { text: string; line: number }[]
  problem?: BodyProblem
}

/** Кожен вузол оператора дерева в порядку обходу, вкладені — теж. */
export function statementsOf(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(statementsOf)
  if (typeof value !== "object" || value === null) return []
  return Object.entries(value).flatMap(([key, child]) => [
    ...(isStatementKey(key) ? [{ [key]: child } as Node] : []),
    ...statementsOf(child),
  ])
}

/** Кількість переходів рядка до позиції `index` тексту. */
function linesBefore(text: string, index: number): number {
  return index <= 0 ? 0 : text.slice(0, index).split("\n").length - 1
}

/**
 * Тіло одиниці `tree` з текстом `sql`; не функція й не процедура — порожнє
 * тіло. Нічого не пропускається мовчки: те, чого обхід не прочитав, —
 * `problem`, бо судження тіла дозвільне.
 */
export function routineBody(
  tree: Node,
  sql: string,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): RoutineBody {
  const out: RoutineBody = { statements: [], values: [] }
  new BodyWalker(parse, plpgsql, out).routine(tree, sql, 1)
  return out
}

class BodyWalker {
  constructor(
    private readonly parse: SqlParser,
    private readonly plpgsql: PlpgsqlParser,
    private readonly out: RoutineBody
  ) {}

  private fail(statement: string, line: number): void {
    this.out.problem ??= { statement, line }
  }

  routine(tree: Node, sql: string, at: number): void {
    const fn = (
      tree as {
        CreateFunctionStmt?: { options?: DefElemNode[]; sql_body?: unknown }
      }
    ).CreateFunctionStmt
    if (fn === undefined) return
    // Тіло стандарту SQL уже в дереві оператора.
    if (fn.sql_body !== undefined) {
      this.statement(fn.sql_body, undefined, at)
      return
    }
    const language = routineLanguage(tree)
    const body = optionText(fn.options, "as")
    const bodyAt =
      body === undefined ? at : at + linesBefore(sql, sql.indexOf(body))
    if (language === "sql") {
      if (body === undefined) this.fail("unread", at)
      else this.text(body, bodyAt)
      return
    }
    if (language === "plpgsql") {
      this.plpgsqlBody(sql, bodyAt)
      return
    }
    this.fail("language", at)
  }

  /** Оператор і вкладені в нього; `text` — його текст, коли він відомий. */
  private statement(stmt: unknown, text: string | undefined, at: number) {
    const nodes = statementsOf(stmt)
    for (const node of nodes) this.out.statements.push({ stmt: node, line: at })
    for (const node of nodes) {
      if ("DoStmt" in node) this.doBlock(node, at)
      // Функція, створена тілом, виконується так само, як саме тіло.
      else if (
        "CreateFunctionStmt" in node &&
        text !== undefined &&
        node === nodes[0]
      )
        this.routine(node, text, at)
    }
  }

  private text(text: string, at: number): void {
    const parsed = this.parse(text)
    if (!parsed.ok) {
      this.fail("unread", at)
      return
    }
    for (const { stmt, start, end } of parsed.statements) {
      this.statement(
        stmt,
        text.slice(start, end),
        at + linesBefore(text, start)
      )
    }
  }

  /**
   * Тіло plpgsql: `bodyAt` — рядок відкривного `$тег$`, від якого рахує
   * порт. Оператори SQL (`parseMode` 0) і текст літерального `EXECUTE` —
   * оператори тіла; решта виразів — значення, які читаються як `SELECT`.
   */
  private plpgsqlBody(createFunction: string, bodyAt: number): void {
    const body = this.plpgsql(createFunction)
    if (!body.ok || body.fn === undefined) {
      this.fail("unread", bodyAt)
      return
    }
    const [unread] = body.fn.unreadLines
    if (unread !== undefined) this.fail("unread", bodyAt + unread - 1)
    for (const statement of body.fn.statements) {
      for (const e of statement.expressions) {
        const line = bodyAt + e.lineno - 1
        if (e.role === "dynamic") {
          const text = literalDynamicText(e.query, this.parse)
          if (text === undefined) this.fail("nonLiteralExecute", line)
          else this.text(text, line)
          continue
        }
        if (e.parseMode === 0) {
          this.text(e.query, line)
          continue
        }
        const texts = valueTexts(e.query, e.parseMode)
        if (texts === undefined || texts.some((t) => !this.parse(t).ok)) {
          this.fail("unread", line)
          continue
        }
        for (const text of texts) this.out.values.push({ text, line })
      }
    }
  }

  /**
   * Тіло блоку `DO` plpgsql. Порт plpgsql розбирає лише `CREATE FUNCTION`,
   * тож блок обгортається функцією з тим самим тілом — рядком із
   * подвоєними лапками, що дає Postgres рівно той самий текст.
   */
  private doBlock(stmt: Node, at: number): void {
    const args = (stmt as { DoStmt?: { args?: DefElemNode[] } }).DoStmt?.args
    const body = optionText(args, "as")
    const language = optionText(args, "language")?.toLowerCase() ?? "plpgsql"
    if (language !== "plpgsql") {
      this.fail("language", at)
      return
    }
    if (body === undefined) {
      this.fail("unread", at)
      return
    }
    this.plpgsqlBody(doBlockFunction(body), at)
  }
}

/**
 * Тексти виразу plpgsql як `SELECT`: значення, а в присвоєння й ціль —
 * індекс `a[f()] := …` теж обчислюється. Нерозбірна межа присвоєння —
 * `undefined` (fail-closed).
 */
function valueTexts(query: string, parseMode: number): string[] | undefined {
  if (parseMode < 3) return [`SELECT ${query}`]
  const split = splitAssignment(query, parseMode - 2)
  if (split === undefined) return undefined
  return [
    `SELECT ${query.slice(split.valueStart)}`,
    `SELECT ${query.slice(0, split.targetEnd)}`,
  ]
}

/**
 * Оператори, які тіло виконує без умов (`docs/architecture/application-sql.md`
 * «Дозволені оператори тіла»): рядки під RLS і правами таблиці (DML судить
 * Правило 1 окремо), блокування, налаштування сесії (захищені судить
 * `commandContextWrite`, локальність — `poolSessionProblem`), виклик процедури,
 * сповіщення, блок `DO`, тіло якого судиться тим самим переліком, і `RETURN`
 * тіла стандарту SQL — лише вираз, як `SELECT`.
 */
const ALLOWED_STATEMENTS: ReadonlySet<string> = new Set([
  "InsertStmt",
  "UpdateStmt",
  "DeleteStmt",
  "MergeStmt",
  "LockStmt",
  "VariableSetStmt",
  "CallStmt",
  "NotifyStmt",
  "DoStmt",
  "ReturnStmt",
])

interface RangeVarLike {
  schemaname?: string
  relname?: string
  relpersistence?: string
}

interface IntoClauseLike {
  rel?: RangeVarLike
  onCommit?: string
}

/** Тимчасова таблиця, що зникає з транзакцією: її ім'я — інакше `undefined`. */
function droppedAtCommit(into: IntoClauseLike | undefined): string | undefined {
  return into?.rel?.relpersistence === "t" && into.onCommit === "ONCOMMIT_DROP"
    ? into.rel.relname
    : undefined
}

/**
 * Перший оператор тіла функції чи процедури поза дозвільним переліком
 * (`docs/architecture/application-sql.md` «Дозволені оператори тіла»); інший
 * клас чи тіло лише з дозволених — `undefined`. Межа тіла дозвільна: денайліст
 * за ціллю пропускав `ALTER DATABASE … SET`, `CREATE VIEW` під час виконання,
 * `TRUNCATE … CASCADE`, `CREATE OR REPLACE` голови, а кожна нова форма мови
 * була б новим обходом. Тимчасова таблиця — лише з `ON COMMIT DROP` і без
 * батька: та, що пережила б транзакцію, затіняла б у сесії пулу відношення й
 * типи некваліфікованими іменами, а дочірня підмішала б рядки в читання батька.
 * Кожне посилання на тимчасову таблицю тіла, крім її створення, — лише
 * `pg_temp.<ім'я>` (`referencesUnqualified`). `DROP` — лише тимчасової таблиці
 * того самого тіла, `REFRESH` — лише кваліфікованого матеріалізованого подання
 * моделі. Виклик функції, що виконує текст SQL (вбудованої чи схеми провайдера
 * поза позитивним переліком; некваліфікованої, яку без порожнього `search_path`
 * може розв'язати шлях сесії, — `calls`), — `dynamicText`
 * (`docs/architecture/application-sql.md` «`search_path` і динамічний текст»).
 */
export function bodyStatementProblem(
  unit: Pick<VerbatimUnit, "class" | "schema" | "name" | "sql" | "tree">,
  parse: SqlParser,
  plpgsql: PlpgsqlParser,
  views: readonly ModelView[],
  calls: ProviderCalls
): BodyProblem | undefined {
  if (unit.class !== "function" && unit.class !== "procedure") return undefined
  const body = routineBody(unit.tree as Node, unit.sql, parse, plpgsql)
  if (body.problem !== undefined) return body.problem
  const temporary = new Set<string>()
  const nodes = body.statements.flatMap(({ stmt, line }) => {
    const [key] = Object.keys(stmt)
    if (key === undefined) return []
    const node = (stmt as Record<string, unknown>)[key] as Record<
      string,
      unknown
    >
    return [{ key, node, line }]
  })
  for (const { key, node } of nodes) {
    const created = temporaryTable(key, node)
    if (created !== undefined) temporary.add(created)
  }
  for (const { key, node, line } of nodes) {
    if (referencesUnqualified(createdOmitted(key, node), temporary, parse))
      return { statement: key, line }
    if (ALLOWED_STATEMENTS.has(key)) continue
    if (temporaryTable(key, node) !== undefined) continue
    if (key === "SelectStmt" && node.intoClause === undefined) continue
    if (key === "DropStmt" && dropsTemporary(node, temporary)) continue
    if (key === "RefreshMatViewStmt" && refreshesModelView(node, views))
      continue
    return { statement: key, line }
  }
  for (const { text, line } of body.values) {
    const parsed = parse(text)
    if (!parsed.ok) continue
    for (const { stmt } of parsed.statements)
      if (referencesUnqualified(stmt, temporary, parse))
        return { statement: "SelectStmt", line }
  }
  // Функція, що виконує текст SQL, — нелітеральний `EXECUTE` іншою формою:
  // що вона виконає, статично не відомо, тож перелік і Правило 1 обійшов би
  // текст (`docs/architecture/application-sql.md`
  // «`search_path` і динамічний текст»). Дерево самої одиниці несе значення
  // параметрів за замовчуванням, які обчислює виклик.
  const open = !hasEffectiveEmptySearchPath(unit, calls.units)
  const dynamic = (
    value: unknown,
    line: number,
    searchPathOpen: boolean
  ): BodyProblem | undefined => {
    if (!callsSqlText(value, calls, searchPathOpen)) return undefined
    const foreign = foreignProviderCall(value, calls)
    return {
      statement: "dynamicText",
      line,
      ...(foreign === undefined ? {} : { foreign }),
    }
  }
  for (const { stmt, line } of body.statements) {
    const found = dynamic(stmt, line, open)
    if (found !== undefined) return found
  }
  for (const { text, line } of body.values) {
    const parsed = parse(text)
    if (!parsed.ok) continue
    const found = dynamic(
      parsed.statements.map((s) => s.stmt),
      line,
      open
    )
    if (found !== undefined) return found
  }
  const own = dynamic(unit.tree, 1, open)
  if (own !== undefined) return own
  // `DEFAULT` параметра розв'язується під час створення за шляхом сесії DDL, а
  // не за `SET search_path` функції: його судить суддя виразів, що вважає
  // шлях відкритим, і закритий `search_path` функції його не рятує.
  return dynamic(parameterDefaults(unit.tree), 1, true)
}

/** Вирази `DEFAULT` параметрів `CREATE FUNCTION`/`PROCEDURE`. */
function parameterDefaults(tree: unknown): unknown[] {
  const fn = (
    tree as {
      CreateFunctionStmt?: {
        parameters?: { FunctionParameter?: { defexpr?: unknown } }[]
      }
    }
  ).CreateFunctionStmt
  return (fn?.parameters ?? []).flatMap((p) =>
    p.FunctionParameter?.defexpr === undefined
      ? []
      : [p.FunctionParameter.defexpr]
  )
}

/**
 * Оператор без імені тимчасової таблиці, яку він створює: саме створення
 * може бути некваліфікованим (`CREATE TEMP TABLE t …` кладе `t` у `pg_temp`).
 */
function createdOmitted(key: string, node: Record<string, unknown>): unknown {
  if (key === "CreateStmt") return { [key]: { ...node, relation: undefined } }
  if (key === "SelectStmt" && node.intoClause !== undefined)
    return { [key]: { ...node, intoClause: undefined } }
  return { [key]: node }
}

/**
 * Некваліфіковане посилання на тимчасову таблицю тіла: читання, ціль DML.
 * Шлях пошуку сесії може ставити `pg_temp` після схеми застосунку, і тоді
 * таке ім'я Postgres розв'яже в однойменну таблицю цієї схеми — тож
 * тимчасова таблиця тіла називається лише `pg_temp.<ім'я>`.
 */
function referencesUnqualified(
  stmt: unknown,
  temporary: ReadonlySet<string>,
  parse: SqlParser
): boolean {
  if (temporary.size === 0) return false
  return unitRelations({ tree: stmt }, parse).some(
    (r) => r.schema === undefined && temporary.has(r.name)
  )
}

/** Ім'я тимчасової таблиці, яку дозволено створити оператору, чи `undefined`. */
function temporaryTable(
  key: string,
  node: Record<string, unknown>
): string | undefined {
  if (key === "CreateTableAsStmt")
    return node.objtype === "OBJECT_TABLE"
      ? droppedAtCommit(node.into as IntoClauseLike | undefined)
      : undefined
  if (key === "SelectStmt")
    return droppedAtCommit(node.intoClause as IntoClauseLike | undefined)
  if (key !== "CreateStmt") return undefined
  if (node.inhRelations !== undefined || node.partbound !== undefined)
    return undefined
  return droppedAtCommit({
    rel: node.relation as RangeVarLike | undefined,
    onCommit: node.oncommit as string | undefined,
  })
}

/** `DROP TABLE` лише тимчасових таблиць тіла, названих `pg_temp.<ім'я>`. */
function dropsTemporary(
  node: Record<string, unknown>,
  temporary: ReadonlySet<string>
): boolean {
  if (node.removeType !== "OBJECT_TABLE") return false
  const objects = (node.objects ?? []) as Node[]
  return objects.every((object) => {
    const names = ("List" in object ? (object.List.items ?? []) : [object]).map(
      (n) => ("String" in n ? (n.String.sval ?? "") : "")
    )
    const [schema, name] = names
    return (
      names.length === 2 &&
      schema === "pg_temp" &&
      name !== undefined &&
      temporary.has(name)
    )
  })
}

/** Кваліфіковане матеріалізоване подання моделі. */
function refreshesModelView(
  node: Record<string, unknown>,
  views: readonly ModelView[]
): boolean {
  const relation = node.relation as RangeVarLike | undefined
  return views.some(
    (v) =>
      v.class === "materializedView" &&
      relation?.schemaname !== undefined &&
      v.schema === relation.schemaname &&
      v.name === relation.relname
  )
}

/**
 * Тіло будь-якої функції чи процедури в будь-якому файлі, борг включно
 * (`docs/architecture/application-sql.md` «Дозволені оператори тіла»), —
 * дозвільний перелік операторів; інакше помилка `sql.function-body-statement`;
 * те, що пережило б транзакцію в сесії пулу (`poolSessionProblem`), — помилка
 * свого класу. Функцію закритого модуля, обробник підписки й функцію множини,
 * чию оболонку відмовляють власні правила (`sql.closed-shell`,
 * `subscription.handler-not-closed`, `scope.set-function-signature`: мова,
 * динамічний SQL, нерозбірне тіло), тут не судять — друга діагностика була б
 * шумом; з чинною оболонкою судяться їхні оператори, а непрочитане тіло
 * лишається судді голів.
 */
export function checkFunctionBodies(
  objects: readonly ParsedObject[],
  project: Project | undefined,
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser,
  calls: ProviderCalls,
  policies: PolicyFunctions
): Diagnostic[] {
  const views = modelViews(units)
  const closed = closedModuleOwners(objects)
  const ruled = ruledFunctions(objects, project, policies)
  return units.flatMap((unit) => {
    const shelled =
      (unit.ownerFile !== undefined && closed.has(unit.ownerFile)) ||
      (unit.class === "function" && ruled.has(unit.identity))
    if (
      shelled &&
      closedShellProblem(
        { tree: unit.tree as Node, sql: unit.sql },
        plpgsql
      ) !== undefined
    )
      return []
    const fn = `${unit.schema}.${unit.name}`
    const problem = bodyStatementProblem(unit, parse, plpgsql, views, calls)
    const statement =
      problem === undefined ||
      (shelled && SHELL_PROBLEMS.has(problem.statement))
        ? []
        : [
            problem.foreign === undefined
              ? diagnostic("sql.function-body-statement", unit.file, "", {
                  function: fn,
                  statement: problem.statement,
                  line: unit.line + problem.line - 1,
                })
              : diagnostic("sql.provider-function-foreign", unit.file, "", {
                  unit: fn,
                  function: problem.foreign,
                  line: unit.line + problem.line - 1,
                }),
          ]
    const session = poolSessionProblem(unit, parse, plpgsql)
    if (session === undefined) return statement
    const { code, line, ...params } = session
    return [
      ...statement,
      diagnostic(code, unit.file, "", {
        // Код класу ремонту несе ключ помилки (`REPAIR_CLASS`).
        ...(code === "sql.function-body-session-builtin"
          ? { schema: unit.schema, name: unit.name }
          : {}),
        function: fn,
        ...params,
        line: unit.line + line - 1,
      }),
    ]
  })
}

/**
 * Що тіло лишило б у сесії після своєї транзакції
 * (`docs/architecture/application-sql.md` «Дозволені оператори тіла»).
 * З'єднання пулу команд обслуговує наступну команду іншого користувача, тож
 * налаштування, затінений тип чи сесійний стан вбудованої перейшли б до неї:
 * `statement_timeout` чи `lock_timeout`, лишений нелокальним `SET`, — відмова в
 * обслуговуванні чужих команд. Кожен клас — свій код.
 */
export type PoolSessionProblem =
  | {
      code: "sql.function-body-session-setting"
      form: "set" | "reset" | "setConfig"
      setting?: string
      line: number
    }
  | { code: "sql.function-body-temp-type"; table: string; line: number }
  | { code: "sql.function-body-session-builtin"; call: string; line: number }

interface SessionCallNode {
  funcname?: { String?: { sval?: string } }[]
  args?: unknown[]
}

/**
 * Третій аргумент `set_config` — позиційний літерал `true`: лише тоді
 * налаштування зникає з транзакцією. Іменований аргумент, вираз чи рядок
 * `'true'` статично не доводять локальності (fail-closed).
 */
function localSetConfig(args: readonly unknown[] | undefined): boolean {
  const third = args?.[2] as
    { A_Const?: { boolval?: { boolval?: boolean } } } | undefined
  return args?.length === 3 && third?.A_Const?.boolval?.boolval === true
}

/**
 * Перший виклик дерева, що лишає стан сесії: `set_config` без літерала `true`
 * чи вбудована класу `outlivesTransaction`. Некваліфіковане ім'я судиться як
 * вбудована: шлях пошуку, за яким Postgres його розв'яже, може дати саме її.
 */
function sessionCall(
  value: unknown,
  line: number
): PoolSessionProblem | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = sessionCall(item, line)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (typeof value !== "object" || value === null) return undefined
  const node = value as Record<string, unknown>
  const call = node.FuncCall as SessionCallNode | undefined
  if (call !== undefined) {
    if (isBuiltinSetConfig(call.funcname) && !localSetConfig(call.args)) {
      const setting = literalText(call.args?.[0])
      return {
        code: "sql.function-body-session-setting",
        form: "setConfig",
        ...(setting === undefined ? {} : { setting }),
        line,
      }
    }
    const name = builtinCallName(call.funcname)
    if (name !== undefined && outlivesTransaction(name))
      return { code: "sql.function-body-session-builtin", call: name, line }
  }
  for (const child of Object.values(node)) {
    const found = sessionCall(child, line)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * `SET` без `LOCAL` чи `RESET` (зокрема `RESET ALL`): обидва змінюють сесію
 * поза транзакцією. Захищені налаштування окремо судить `commandContextWrite`;
 * тут судиться лише локальність, тож переліку імен немає.
 */
function sessionSet(
  node: Record<string, unknown>,
  line: number
): PoolSessionProblem | undefined {
  const kind = node.kind as string | undefined
  const name = node.name as string | undefined
  const setting = name === undefined ? {} : { setting: name }
  if (kind === "VAR_RESET" || kind === "VAR_RESET_ALL")
    return {
      code: "sql.function-body-session-setting",
      form: "reset",
      ...setting,
      line,
    }
  if (node.is_local === true) return undefined
  return {
    code: "sql.function-body-session-setting",
    form: "set",
    ...setting,
    line,
  }
}

/**
 * Перше, що тіло функції чи процедури лишило б у сесії пулу після своєї
 * транзакції (`docs/architecture/application-sql.md`
 * «Дозволені оператори тіла»): нелокальний `SET`, `RESET`, `set_config` без
 * третього аргументу-літерала `true`, тимчасова таблиця з іменем типу
 * `pg_catalog` (Postgres шукає типи в `pg_temp` раніше за `pg_catalog`, тож
 * вона затінила б тип до кінця транзакції) чи виклик вбудованої класу
 * `outlivesTransaction`. Судиться те саме тіло, що й перелік операторів
 * (`routineBody`): літеральний `EXECUTE`, блоки `DO`, вирази plpgsql і значення
 * параметрів за замовчуванням, які обчислює виклик.
 */
export function poolSessionProblem(
  unit: Pick<VerbatimUnit, "class" | "sql" | "tree">,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): PoolSessionProblem | undefined {
  if (unit.class !== "function" && unit.class !== "procedure") return undefined
  const body = routineBody(unit.tree as Node, unit.sql, parse, plpgsql)
  for (const { stmt, line } of body.statements) {
    const [key] = Object.keys(stmt)
    if (key === undefined) continue
    const node = (stmt as Record<string, unknown>)[key] as Record<
      string,
      unknown
    >
    if (key === "VariableSetStmt") {
      const set = sessionSet(node, line)
      if (set !== undefined) return set
    }
    const created = temporaryTable(key, node)
    if (created !== undefined && isCatalogType(created))
      return { code: "sql.function-body-temp-type", table: created, line }
    const call = sessionCall(stmt, line)
    if (call !== undefined) return call
  }
  for (const { text, line } of body.values) {
    const parsed = parse(text)
    if (!parsed.ok) continue
    const call = sessionCall(
      parsed.statements.map((s) => s.stmt),
      line
    )
    if (call !== undefined) return call
  }
  return sessionCall(parameterDefaults(unit.tree), 1)
}

/** Що в закритій оболонці судять її правила й суддя голів, а не перелік. */
const SHELL_PROBLEMS: ReadonlySet<string> = new Set([
  "language",
  "nonLiteralExecute",
  "unread",
])

/** Класи, що не виконують виразів: ціль гранту чи коментаря — не виклик. */
const INERT_CLASSES: ReadonlySet<VerbatimUnit["class"]> = new Set([
  "grant",
  "comment",
  "defaultPrivileges",
])

/** Виклики одиниці: дерево, а для функції — усе, що виконує її тіло. */
function callsOf(
  unit: VerbatimUnit,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): ReferencedName[] {
  const calls = unitCalls(unit, parse)
  if (unit.class !== "function" && unit.class !== "procedure") return calls
  const body = routineBody(unit.tree as Node, unit.sql, parse, plpgsql)
  return [
    ...calls,
    ...body.statements.flatMap(({ stmt }) => unitCalls({ tree: stmt }, parse)),
    ...body.values.flatMap(({ text }) => textCalls(text, parse)),
  ]
}

/**
 * Виклик функції схеми платформи з SQL застосунку
 * (`docs/architecture/application-sql.md` «Виклики функцій платформи»):
 * дозволено лише поіменний перелік, що читає (`PLATFORM_READ_FUNCTIONS`). Решта
 * функцій платформи пишуть її таблиці чи ідентичності (`provision_user`
 * прив'язував би чужу ідентичність із боргової `SECURITY DEFINER`-функції), а
 * виклик — не ціль, тож Правило 1 його не бачить. Судиться кожна одиниця в
 * будь-якому файлі, борг включно: подання, політика, CHECK домену й `DEFAULT`
 * теж виконують вираз.
 */
export function checkPlatformCalls(
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser,
  declared: readonly DeclaredFunction[]
): Diagnostic[] {
  const allowed = new Set(
    PLATFORM_READ_FUNCTIONS.map((f) => `${f.schema}.${f.name}`)
  )
  const guarded = new Map(
    declared.flatMap((d) =>
      d.declaration.check === undefined
        ? []
        : [[d.unit, d.declaration.check] as const]
    )
  )
  return forbiddenCalls(
    units,
    parse,
    plpgsql,
    (call) => {
      if (call.schema !== PLATFORM_SCHEMA) return undefined
      const name = `${call.schema}.${call.name}`
      return allowed.has(name) ? undefined : name
    },
    (unit) => {
      const calls = callsOf(unit, parse, plpgsql)
      const check = guarded.get(unit)
      return check === undefined
        ? calls
        : withoutFirstGuard(calls, unit, check, parse, plpgsql)
    }
  )
}

/**
 * Прямий виклик дослівної функції множини виду (Р-F1-10,
 * `docs/architecture/application-sql.md` «Виклики функцій платформи») у тілі,
 * що його не бачать інші судді: голови (`heads`, їх судить `Walk.call`) і
 * одиниці-вирази (`expressionCallProblem`) пропущено, тож кожен виклик — одна
 * діагностика. Решта виконуваних одиниць — функції й процедури в будь-якому
 * файлі, борг включно: ланка голови, відкрита функція, тригерна функція. Інші
 * класи функцію лише називають (`ALTER FUNCTION`, грант). Одиниця боргу
 * (`isDebt`) дістає попередження боргу: виняток боргу діє лише поза досяжним
 * агентом (#725), а замикання обходу голів і ядер команд (`Walk`,
 * `checkAgentReach`) судить її там помилкою з ланцюжком.
 */
export function checkScopeSetCalls(
  units: readonly VerbatimUnit[],
  sets: ScopeSetFunctions,
  heads: ReadonlySet<string>,
  isDebt: (unit: VerbatimUnit) => boolean,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): Diagnostic[] {
  if (sets.size === 0) return []
  return units.flatMap((unit) => {
    if (
      (unit.class !== "function" && unit.class !== "procedure") ||
      heads.has(unit.identity)
    )
      return []
    const called = new Map(
      callsOf(unit, parse, plpgsql).flatMap((call) => {
        const kind = directScopeSetCall(call, sets)
        return kind === undefined
          ? []
          : [[`${call.schema}.${call.name}`, kind] as const]
      })
    )
    const debt = isDebt(unit)
    return [...called].map(([call, kind]) =>
      scopeSetCallDiagnostic(
        unit.file,
        "",
        { unit: unit.identity, call, kind, line: unit.line },
        debt
      )
    )
  })
}

/** Функції запобіжника виклику: їх платформа дозволяє лише першому оператору; обчислюється під час виклику, бо модуль входить у цикл імпортів. */
const guardFunctions = (): ReadonlySet<string> =>
  new Set(
    [RIGHTS_FUNCTIONS.require, RIGHTS_FUNCTIONS.requireScope].map(
      (f) => `${f.schema}.${f.name}`
    )
  )

const isGuardCall = (call: ReferencedName) =>
  call.schema === PLATFORM_SCHEMA &&
  guardFunctions().has(`${call.schema}.${call.name}`)

/**
 * Виклики одиниці без одного виклику запобіжника, який робить перший оператор
 * блоку автора, коли це `PERFORM` у доведеній формі (виняток `sql.platform-function-call`), хоч би які були
 * викликачі. Виняток лишається на формі `firstStatementOk`, а не на вердикті
 * `guardOf`: інакше кожна `check-not-applied (arguments)` давала б ще й
 * `platform-function-call` поза класом ремонту, і `declare-function` не міг
 * би виправити `check`. Виклик запобіжника лишається в усіх
 * інших місцях: другий у тілі, у вкладеному блоці, у виразі, а також другий
 * усередині самого першого оператора. Правильність аргументів судить `guardOf`.
 */
function withoutFirstGuard(
  calls: readonly ReferencedName[],
  unit: VerbatimUnit,
  check: NonNullable<SqlFunctionDeclaration["check"]>,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): ReferencedName[] {
  const body = plpgsql(unit.sql)
  const first = body.ok ? body.fn?.author.firstStatement : undefined
  if (firstStatementOk(first, check, parse) === undefined) return [...calls]
  const at = calls.findIndex(isGuardCall)
  return calls.filter((_, index) => index !== at)
}

/**
 * Виклик згенерованої функції схеми застосунку, що пише (`writing` —
 * `схема.ім'я`; `docs/architecture/application-sql.md`
 * «Виклики функцій платформи»): оболонка проведення, перерахунок підсумків,
 * обгортка рухів і тригерні функції пишуть таблиці виду чи належать їм, тож SQL
 * застосунку кличе зі згенерованих лише ті, що читають. Імена згенерованих
 * відомі лише зі знімка, тож це стадія 5. Некваліфікований виклик — fail-closed
 * за голим ім'ям: шлях пошуку, за яким Postgres його розв'яже, статично не
 * відомий.
 */
export function checkGeneratedCalls(
  units: readonly VerbatimUnit[],
  writing: ReadonlySet<string>,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): Diagnostic[] {
  const byName = new Map(
    [...writing].map((qualified) => [qualified.split(".").at(-1)!, qualified])
  )
  return forbiddenCalls(units, parse, plpgsql, (call) =>
    call.schema === undefined
      ? byName.get(call.name)
      : writing.has(`${call.schema}.${call.name}`)
        ? `${call.schema}.${call.name}`
        : undefined
  )
}

/** `sql.platform-function-call` на кожен виклик, що його називає `forbidden`. */
function forbiddenCalls(
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser,
  forbidden: (call: ReferencedName) => string | undefined,
  callsFor: (unit: VerbatimUnit) => readonly ReferencedName[] = (unit) =>
    callsOf(unit, parse, plpgsql)
): Diagnostic[] {
  return units.flatMap((unit) => {
    if (INERT_CLASSES.has(unit.class)) return []
    const called = new Set(
      callsFor(unit).flatMap((call) => {
        const name = forbidden(call)
        return name === undefined ? [] : [name]
      })
    )
    return [...called].map((name) =>
      diagnostic("sql.platform-function-call", unit.file, "", {
        unit: unit.identity,
        function: name,
        line: unit.line,
      })
    )
  })
}
