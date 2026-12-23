import type { Node } from "libpg-query"
import {
  PLATFORM_SCHEMA,
  PROTECTED_SESSION_SETTINGS,
  PROVIDER_EXPRESSION_FUNCTIONS,
  PROVIDER_FUNCTIONS,
  PROVIDER_SCHEMAS,
} from "simetra/model"
import { builtinAttributes } from "./attribute-names"
import { excludedBuiltin, executesSqlText } from "./builtin-exclusions"
import { BUILTIN_FUNCTIONS, REGCLASS_BUILTINS } from "./builtin-functions"
import { FOREIGN_SESSION_FUNCTIONS } from "./provider-foreign"
import { plpgsqlExpressionTrees } from "./rewrite/plpgsql-body"
import type { SqlParser } from "./parse"
import type { PlpgsqlParser } from "./plpgsql"
import type { VerbatimUnit } from "./units"

/**
 * Чим SQL застосунку зачіпає захищене налаштування сесії
 * (`docs/architecture/application-sql.md` «`search_path` і динамічний текст»).
 * Зміна ролі (`SET ROLE`, `SET SESSION AUTHORIZATION` і їхні `RESET`) окремої
 * форми не має: розбирач дає їй той самий `VariableSetStmt` з іменем `role` чи
 * `session_authorization`, тож вона — `setStatement`. `dynamicText` — виклик
 * функції, що виконує переданий текст SQL: що вона виконає, статично не відомо,
 * тож це зміна сесії невідомою формою.
 */
export type CommandContextWrite =
  | "setConfig"
  | "setStatement"
  | "functionOption"
  | "nonLiteral"
  | "settingsTable"
  | "dynamicText"

/**
 * Один запис захищеного налаштування: форма й ім'я налаштування, коли воно
 * статично відоме (`RESET ALL` — `*`). Ім'я потрібне боргу прийнятих таблиць:
 * платформний префікс там — помилка, решта — попередження
 * (`docs/architecture/application-sql.md` «`search_path` і динамічний текст»).
 */
export interface CommandContextHit {
  form: CommandContextWrite
  setting?: string
}

/**
 * Захищені налаштування — з переліку T0, тож літерала імені поза T0 немає.
 * Імена налаштувань у Postgres нечутливі до регістру.
 */
function isProtectedSetting(name: string | undefined): boolean {
  const lower = name?.toLowerCase()
  if (lower === undefined) return false
  return (
    PROTECTED_SESSION_SETTINGS.prefixes.some((p) => lower.startsWith(p)) ||
    PROTECTED_SESSION_SETTINGS.names.some((n) => n === lower)
  )
}

interface SetStatement {
  kind?: string
  name?: string
  args?: {
    A_Const?: { sval?: { sval?: string } }
  }[]
}

interface CallNode {
  funcname?: { String?: { sval?: string } }[]
  args?: Node[]
}

/** Єдине значення `SELECT <значення>`: вираз динамічного оператора. */
function selectedValue(stmt: unknown): unknown {
  const targets = (
    stmt as {
      SelectStmt?: { targetList?: { ResTarget?: { val?: unknown } }[] }
    }
  )?.SelectStmt?.targetList
  return targets?.length === 1 ? targets[0]!.ResTarget?.val : undefined
}

/**
 * Текст динамічного оператора plpgsql (`EXECUTE`, `OPEN … FOR EXECUTE`,
 * `RETURN QUERY EXECUTE`, `FOR … IN EXECUTE`), коли він — рядковий літерал;
 * зібраний під час виконання — `undefined`. Одне правило літерала для
 * перевірки контексту команди, дозвільного переліку тіла й обходу читань.
 */
export function literalDynamicText(
  query: string,
  parse: SqlParser
): string | undefined {
  const wrapped = parse(`SELECT ${query}`)
  return wrapped.ok
    ? literalText(selectedValue(wrapped.statements[0]?.stmt))
    : undefined
}

/** Пряме читання рядкового літерала (з можливим приведенням типу). */
export function literalText(arg: unknown): string | undefined {
  const node = arg as Record<string, unknown> | undefined
  const cast = node?.TypeCast as { arg?: unknown } | undefined
  if (cast !== undefined) return literalText(cast.arg)
  const text = (node?.A_Const as { sval?: { sval?: string } } | undefined)?.sval
  return text?.sval
}

const DML_STATEMENTS = ["UpdateStmt", "InsertStmt", "DeleteStmt", "MergeStmt"]

/**
 * `UPDATE pg_settings` проходить правилом подання в `set_config`, а ім'я
 * налаштування в `WHERE` надійно не перевірити
 * (`docs/architecture/application-sql.md` «`search_path` і динамічний текст»),
 * тож забороняється будь-який запис у відношення, незалежно від умови. Читання
 * дозволене.
 */
function settingsTableWrite(node: Record<string, unknown>): boolean {
  return DML_STATEMENTS.some((key) =>
    isSettingsRelation(
      (node[key] as { relation?: unknown } | undefined)?.relation
    )
  )
}

function setStatementWrite(set: SetStatement): boolean {
  return set.kind === "VAR_RESET_ALL" || isProtectedSetting(set.name)
}

/** Ім'я налаштування оператора `SET`/`RESET`; `RESET ALL` — усі (`*`). */
function setStatementSetting(set: SetStatement): string | undefined {
  return set.kind === "VAR_RESET_ALL" ? "*" : set.name
}

/**
 * Ім'я виклику, коли він може бути вбудованою: некваліфікований (шлях пошуку,
 * за яким Postgres його розв'яже, може дати саме її) чи кваліфікований
 * `pg_catalog`; ім'я бази перед `pg_catalog` Postgres приймає
 * (`<база>.pg_catalog.<f>`), тож воно не виводить виклик з-під перевірки.
 * Функція з тим самим іменем в іншій схемі — чужий код, її судять її власні
 * перевірки. Нижній регістр — fail-closed: ім'я в лапках з великими літерами
 * судиться як вбудована. Одне джерело для перевірок `set_config` і
 * вбудованих, що лишають стан сесії.
 */
export function builtinCallName(
  parts: readonly { String?: { sval?: string } }[] | undefined
): string | undefined {
  const names = (parts ?? []).map((f) => f.String?.sval?.toLowerCase())
  return names.length === 1 ||
    (names.length <= 3 && names.at(-2) === "pg_catalog")
    ? names.at(-1)
    : undefined
}

/** Лише вбудований `set_config` ({@link builtinCallName}). */
export function isBuiltinSetConfig(
  parts: readonly { String?: { sval?: string } }[] | undefined
): boolean {
  return builtinCallName(parts) === "set_config"
}

/**
 * Що потрібно, щоб судити виклик функції як виконання тексту SQL
 * (`docs/architecture/application-sql.md` «`search_path` і динамічний текст»):
 * позитивний перелік замість денайліста провайдера. Функція схеми провайдера,
 * якої немає в переліку, може виконувати текст (`dblink*`, `cron.schedule`,
 * `graphql.resolve`, будь-яка нова), тож судиться вона саме так, а не навпаки.
 */
export interface ProviderCalls {
  /** Схеми провайдера (`PROVIDER_SCHEMAS`). */
  schemas: ReadonlySet<string>
  /**
   * Функції провайдера, що рев'ю визнало не виконуючими текст SQL
   * (`schema.name`): `PROVIDER_FUNCTIONS` і `PROVIDER_EXPRESSION_FUNCTIONS`.
   */
  allowed: ReadonlySet<string>
  /** Усі одиниці: ефективний `search_path` функції залежить від її `ALTER FUNCTION`. */
  units: readonly VerbatimUnit[]
  /**
   * `схема.ім'я` функцій, процедур і агрегатів моделі поза схемами провайдера
   * й `pg_catalog` (`modelCallNames`): збіг з ними рятує кваліфікований виклик.
   */
  models: ReadonlySet<string>
  /**
   * Згенеровані функції схем застосунку: їх судить `sql.platform-function-call`
   * (`docs/architecture/application-sql.md` «Виклики функцій платформи»), тож
   * друга діагностика була б шумом. Зі знімка — порожньо, коли його немає.
   */
  generated: ReadonlySet<string>
  /** Функції сесії Supabase (`FOREIGN_SESSION_FUNCTIONS`). */
  foreign: ReadonlySet<string>
}

const BUILTIN_NAMES: ReadonlySet<string> = new Set(BUILTIN_FUNCTIONS)
const REGCLASS_NAMES: ReadonlySet<string> = new Set(REGCLASS_BUILTINS)

/** Вбудована `pg_catalog`: з дозвільного переліку чи з виключених класів. */
export function isBuiltin(name: string): boolean {
  return BUILTIN_NAMES.has(name) || excludedBuiltin(name, REGCLASS_NAMES)
}

/**
 * Один збирач області для обох суддів викликів (тіла й виразу): функції,
 * процедури й агрегати моделі за `схема.ім'я`. Збіг з моделлю рятує лише в
 * схемі застосунку: функція моделі в схемі провайдера чи `pg_catalog` не
 * робить виклик безпечним, бо Postgres обирає перевантаження за аргументами і
 * дістане функцію розширення (`docs/architecture/application-sql.md`
 * «Виклики функцій платформи»).
 */
export function modelCallNames(
  units: readonly VerbatimUnit[],
  providerSchemas: ReadonlySet<string>
): ReadonlySet<string> {
  return new Set(
    units
      .filter(
        (u) =>
          (u.class === "function" ||
            u.class === "procedure" ||
            u.class === "aggregate") &&
          u.schema !== "pg_catalog" &&
          !providerSchemas.has(u.schema)
      )
      .map((u) => `${u.schema}.${u.name}`)
  )
}

/**
 * Дані суддівства викликів провайдера (`schema.name`,
 * `docs/architecture/application-sql.md` «`search_path` і динамічний текст»).
 */
export function providerCalls(
  units: readonly VerbatimUnit[],
  generated: ReadonlySet<string> = new Set()
): ProviderCalls {
  const schemas = new Set(PROVIDER_SCHEMAS)
  return {
    schemas,
    models: modelCallNames(units, schemas),
    generated,
    foreign: FOREIGN_SESSION_FUNCTIONS,
    allowed: new Set([
      ...PROVIDER_FUNCTIONS,
      ...PROVIDER_EXPRESSION_FUNCTIONS.map((f) => f.name),
    ]),
    units,
  }
}

/**
 * Чи кличе виклик функцію, що виконує текст SQL: вбудовану з класу
 * виключень (некваліфіковану чи `pg_catalog.`, як `set_config`) або функцію
 * схеми провайдера поза позитивним переліком. Некваліфікований виклик
 * розв'язує шлях пошуку сесії: у тілі без порожнього `search_path`
 * (`searchPathOpen`) він може потрапити в схему провайдера (Supabase кладе
 * `extensions` у шлях), тож ім'я, що не є вбудованою, судиться так само —
 * зокрема й однойменне з функцією моделі. З порожнім шляхом розв'язується лише `pg_catalog`.
 * Кваліфікований виклик, що не є вбудованою `pg_catalog`, функцією, процедурою
 * чи агрегатом моделі, згенерованою функцією, функцією платформи чи поіменною
 * функцією провайдера, — теж: це може бути функція розширення
 * (`docs/architecture/application-sql.md` «`search_path` і динамічний текст»).
 */
function sqlTextCall(
  parts: readonly { String?: { sval?: string } }[] | undefined,
  calls: ProviderCalls,
  searchPathOpen: boolean
): boolean {
  // Парсер уже згорнув некавичені ідентифікатори; кавичкове `"MyFn"` — інше
  // ім'я, тож другого згортання регістру немає (як у `modelCallNames`).
  const names = (parts ?? []).map((f) => f.String?.sval)
  const name = names.at(-1)
  if (name === undefined) return false
  const schema = names.length > 1 ? names.at(-2) : undefined
  if (
    (schema === undefined || (names.length <= 3 && schema === "pg_catalog")) &&
    executesSqlText(name)
  ) {
    return true
  }
  if (schema !== undefined) {
    const qualified = `${schema}.${name}`
    if (schema === "pg_catalog") return !isBuiltin(name)
    // Схему платформи й згенеровані функції судить `sql.platform-function-call`.
    if (schema === PLATFORM_SCHEMA || calls.generated.has(qualified))
      return false
    if (calls.schemas.has(schema)) return !calls.allowed.has(qualified)
    // Кваліфіковане невідоме ім'я — може бути функція розширення, яку
    // боргове `CREATE EXTENSION` без `SCHEMA` поставило в схему застосунку.
    return !calls.models.has(qualified)
  }
  // Однойменна функція моделі не рятує: Postgres обирає перевантаження за
  // аргументами серед усіх схем шляху, тож `dblink_exec(…)` з іншою арністю
  // чи раніше у шляху дістанеться `extensions.dblink_exec`. Функцію моделі тут
  // кличуть кваліфікованою.
  return searchPathOpen && !isBuiltin(name)
}

/**
 * Чи кличе дерево функцію, що виконує текст SQL, — те саме судження виклику,
 * що форма `dynamicText`. Тілу функції воно потрібне окремо: там такий виклик
 * — нелітеральний `EXECUTE`, помилка скрізь, борг включно
 * (`docs/architecture/application-sql.md` «`search_path` і динамічний текст»).
 */
export function callsSqlText(
  value: unknown,
  calls: ProviderCalls,
  searchPathOpen: boolean
): boolean {
  if (Array.isArray(value))
    return value.some((v) => callsSqlText(v, calls, searchPathOpen))
  if (typeof value !== "object" || value === null) return false
  const node = value as Record<string, unknown>
  const call = node.FuncCall as CallNode | undefined
  if (call !== undefined && sqlTextCall(call.funcname, calls, searchPathOpen))
    return true
  if (builtinAttributes(node).some(executesSqlText)) return true
  // `CALL` несе виклик полем `funccall` без обгортки `FuncCall`.
  const callStmt = (node.CallStmt as { funccall?: CallNode } | undefined)
    ?.funccall
  if (
    callStmt !== undefined &&
    sqlTextCall(callStmt.funcname, calls, searchPathOpen)
  )
    return true
  return Object.values(node).some((v) => callsSqlText(v, calls, searchPathOpen))
}

function callWrite(
  call: CallNode,
  calls: ProviderCalls
): CommandContextHit | undefined {
  // Некваліфіковані виклики тіла судить перелік тіла (`bodyStatementProblem`),
  // тож тут шлях пошуку не враховується.
  if (sqlTextCall(call.funcname, calls, false)) return { form: "dynamicText" }
  if (!isBuiltinSetConfig(call.funcname)) return undefined
  const first = call.args?.[0]
  if (first === undefined) return undefined
  const text = literalText(first)
  if (text === undefined) return { form: "nonLiteral" }
  return isProtectedSetting(text)
    ? { form: "setConfig", setting: text }
    : undefined
}

export interface DefElemNode {
  DefElem?: { defname?: string; arg?: unknown }
}

function isSettingsRelation(relation: unknown): boolean {
  const r = relation as { schemaname?: string; relname?: string } | undefined
  return (
    r?.relname === "pg_settings" &&
    (r.schemaname === undefined || r.schemaname === "pg_catalog")
  )
}

/**
 * Подання над `pg_settings` успадковує його правило оновлення: `UPDATE` у
 * подання змінює налаштування так само, як запис у саме відношення. Читання
 * `pg_settings` у тілах функцій дозволене — запису там перевірка не пропустить.
 */
function settingsView(node: Record<string, unknown>): boolean {
  const view = node.ViewStmt as { query?: unknown } | undefined
  return view !== undefined && readsRelation(view.query, isSettingsRelation)
}

function readsRelation(
  value: unknown,
  match: (relation: unknown) => boolean
): boolean {
  if (Array.isArray(value)) return value.some((v) => readsRelation(v, match))
  if (typeof value !== "object" || value === null) return false
  const node = value as Record<string, unknown>
  if (node.RangeVar !== undefined && match(node.RangeVar)) return true
  return Object.values(node).some((v) => readsRelation(v, match))
}

/**
 * Обхід дерева розбору: кожна заборонена форма в порядку обходу (вузол —
 * раніше за дітей), тож перший елемент — та сама форма, що бачила перевірка
 * першого запису.
 */
function treeWrites(value: unknown, ctx: WriteContext): CommandContextHit[] {
  const { calls } = ctx
  const walk = (v: unknown) => treeWrites(v, ctx)
  if (Array.isArray(value)) return value.flatMap(walk)
  if (typeof value !== "object" || value === null) return []
  const node = value as Record<string, unknown>
  const own: CommandContextHit[] = []
  const call =
    node.FuncCall === undefined
      ? undefined
      : callWrite(node.FuncCall as CallNode, calls)
  if (call !== undefined) own.push(call)
  else if (settingsTableWrite(node) || settingsView(node)) {
    own.push({ form: "settingsTable" })
  } else if (
    node.VariableSetStmt !== undefined &&
    setStatementWrite(node.VariableSetStmt as SetStatement)
  ) {
    const setting = setStatementSetting(node.VariableSetStmt as SetStatement)
    own.push({
      form: "setStatement",
      ...(setting === undefined ? {} : { setting }),
    })
  }
  // Блок `DO` виконує своє тіло в тій самій сесії: `SET search_path` чи
  // `set_config` у ньому — той самий запис, що й у тілі функції. Тіло судиться
  // тим самим правилом, що й дозвільний перелік тіла (`function-body`):
  // обгорнуте в функцію plpgsql, з літеральним `EXECUTE` усередині.
  if (node.DoStmt !== undefined) own.push(...doBlockWrites(node, ctx))
  return [...own, ...Object.values(node).flatMap(walk)]
}

/** Усе, чого потребує обхід дерев, щоб зайти в текст: розбирачі й дані викликів. */
interface WriteContext {
  calls: ProviderCalls
  parse: SqlParser
  plpgsql: PlpgsqlParser
}

/**
 * Блок `DO` як функція plpgsql з тим самим тілом — рядок з подвоєними
 * лапками дає Postgres рівно той самий текст. Єдине місце обгортки для
 * перевірки контексту команди й дозвільного переліку тіла.
 */
export function doBlockFunction(body: string): string {
  return `CREATE FUNCTION do_block() RETURNS void LANGUAGE plpgsql AS '${body.replaceAll("'", "''")}'`
}

/** Текстове значення опції `DefElem`: рядок чи перший рядок списку (`AS` функції). */
export function optionText(
  options: readonly DefElemNode[] | undefined,
  name: string
): string | undefined {
  const arg = (options ?? []).find((o) => o.DefElem?.defname === name)?.DefElem
    ?.arg as
    | {
        String?: { sval?: string }
        List?: { items?: { String?: { sval?: string } }[] }
      }
    | undefined
  return arg?.String?.sval ?? arg?.List?.items?.[0]?.String?.sval
}

function doBlockWrites(
  node: Record<string, unknown>,
  ctx: WriteContext
): CommandContextHit[] {
  const args = (node.DoStmt as { args?: DefElemNode[] }).args
  const body = optionText(args, "as")
  const language = optionText(args, "language")?.toLowerCase() ?? "plpgsql"
  // Тіло іншою мовою й нерозбірне відмовляє дозвільний перелік тіла
  if (body === undefined || language !== "plpgsql") return []
  return plpgsqlWrites(doBlockFunction(body), ctx)
}

interface FunctionTree {
  options?: DefElemNode[]
  sql_body?: unknown
}

const PLATFORM_SCHEMA_NAMES: ReadonlySet<string> = new Set([PLATFORM_SCHEMA])

/**
 * Ім'я з елемента списку `search_path` за правилами ідентифікаторів: пробіли
 * навколо, лапки (`""` усередині — одна лапка), регістр. Порівняння без цього
 * пропустило б `"simetra"` чи `SIMETRA` — ту саму схему.
 */
function normalisedPathElement(element: string): string {
  const text = element.trim()
  const unquoted =
    text.length >= 2 && text.startsWith('"') && text.endsWith('"')
      ? text.slice(1, -1).replaceAll('""', '"')
      : text
  return unquoted.trim().toLowerCase()
}

/**
 * Чи значення опції `SET search_path` називає схему платформи (Р18). Порожнє
 * значення й шляхи без схем платформи (`public`, `extensions`) дозволені:
 * схема платформи в шляху функції дала б її тілу кликати функції платформи
 * без схеми. `"$user"` — схема з іменем користувача: для функції `definer`
 * це її власник, тож він називає схему платформи, коли власник так
 * зветься (`owner`).
 */
function pathNamesPlatformSchema(
  set: SetStatement,
  owner: string | undefined
): boolean {
  // `FROM CURRENT` кладе у функцію шлях сесії на момент створення: його
  // значення компілятор не знає, тож форма — ризик так само, як схема платформи
  if (set.kind === "VAR_SET_CURRENT") return true
  if (set.kind !== "VAR_SET_VALUE") return false
  const ownerName =
    owner === undefined ? undefined : normalisedPathElement(owner)
  return (set.args ?? []).some((arg) =>
    (arg.A_Const?.sval?.sval ?? "").split(",").some((element) => {
      const name = normalisedPathElement(element)
      return (
        PLATFORM_SCHEMA_NAMES.has(name) ||
        (name === "$user" &&
          ownerName !== undefined &&
          PLATFORM_SCHEMA_NAMES.has(ownerName))
      )
    })
  )
}

/**
 * Опції `SET <налаштування> …` функції (`CREATE` чи `ALTER FUNCTION`).
 * `owner` — роль-власник функції (для `"$user"` у `search_path`).
 */
function optionWrites(
  options: readonly DefElemNode[] | undefined,
  owner: string | undefined
): CommandContextHit[] {
  const found: CommandContextHit[] = []
  for (const def of (options ?? []).flatMap((o) =>
    o.DefElem === undefined ? [] : [o.DefElem]
  )) {
    const set = (def.arg as { VariableSetStmt?: SetStatement } | undefined)
      ?.VariableSetStmt
    // `RESET ALL` опції лише прибирає власні налаштування функції:
    // у сесію він нічого не пише, тож не відмова. Оператор `RESET ALL` у тілі
    // судиться окремо і лишається забороненим.
    // Опція `SET search_path` — закріплення шляху пошуку, а не запис у сесію,
    // доки значення не називає схему платформи: порожнє значення вимагає й
    // судить закрита оболонка (`closed-forms`), але лише для закритих чи
    // оголошених одиниць, тож схему платформи в шляху будь-якої функції,
    // боргової теж, судить тут.
    const searchPath = set?.name?.toLowerCase() === "search_path"
    if (
      def.defname === "set" &&
      set !== undefined &&
      set.kind !== "VAR_RESET_ALL" &&
      (searchPath
        ? pathNamesPlatformSchema(set, owner)
        : setStatementWrite(set))
    ) {
      found.push({
        form: "functionOption",
        ...(set.name === undefined ? {} : { setting: set.name }),
      })
    }
  }
  return found
}

/**
 * Чи змінює одиниця SQL застосунку захищене налаштування сесії: `simetra.*`
 * (контекст команди), claims запиту чи роль. Їх ставить лише платформа;
 * обробник підписки спрацьовує посеред оператора команди, і змінене ним
 * налаштування побачили б політики наступних рядків
 * (`docs/architecture/application-sql.md` «`search_path` і динамічний текст»).
 * Судиться кожна одиниця, а не лише функції: подання, домен, політика чи опція
 * `ALTER FUNCTION` виконують свій вираз у тій самій сесії. Тіло `LANGUAGE sql`
 * розбирається тут, тіло plpgsql — через вирази його операторів; тіла інших мов
 * і нелітеральний `EXECUTE` не розбираються: їх відмовляє дозвільний перелік
 * тіла (`sql.function-body-statement`, `docs/architecture/application-sql.md`
 * «Дозволені оператори тіла»). Форму `dynamicText` функції чи процедури теж
 * судить перелік; тут вона лишається для одиниць без тіла. Усі записи одиниці,
 * а не перший: у борговому SQL `SET ROLE` перед `set_config('simetra.…')`
 * інакше сховав би помилку за попередженням. Порожній масив — записів немає.
 * `calls` — дані суддівства викликів провайдера. `owner` — роль-власник функцій
 * застосунку, якщо відома.
 */
export function commandContextWrite(
  tree: Node,
  sql: string,
  parse: SqlParser,
  plpgsql: PlpgsqlParser,
  calls: ProviderCalls,
  owner?: string
): CommandContextHit[] {
  const ctx: WriteContext = { calls, parse, plpgsql }
  const fn = (tree as { CreateFunctionStmt?: FunctionTree }).CreateFunctionStmt
  if (fn === undefined) {
    // Опції `ALTER FUNCTION … SET` — та сама форма, що й опції `CREATE`: до
    // загального обходу, який назвав би їх оператором `SET`.
    const alter = (tree as { AlterFunctionStmt?: { actions?: DefElemNode[] } })
      .AlterFunctionStmt
    if (alter !== undefined) {
      return [
        ...optionWrites(alter.actions, owner),
        ...treeWrites({ ...alter, actions: [] }, ctx),
      ]
    }
    return treeWrites(tree, ctx)
  }
  const options = optionWrites(fn.options, owner)
  const defs = (fn.options ?? []).flatMap((o) =>
    o.DefElem === undefined ? [] : [o.DefElem]
  )
  const language = (
    defs.find((d) => d.defname === "language")?.arg as
      { String?: { sval?: string } } | undefined
  )?.String?.sval?.toLowerCase()
  // Значення параметрів за замовчуванням обчислює виклик, а тіло
  // `BEGIN ATOMIC` уже розібране: обидва — частина дерева самого оператора.
  // Опції судить `optionWrites`, тож у загальний обхід вони не входять.
  const declared = [...options, ...treeWrites({ ...fn, options: [] }, ctx)]
  if (fn.sql_body !== undefined) return declared
  return [...declared, ...bodyWrites(defs, language, sql, ctx)]
}

/** Записи рядкового тіла `LANGUAGE sql` чи plpgsql. */
function bodyWrites(
  defs: NonNullable<DefElemNode["DefElem"]>[],
  language: string | undefined,
  sql: string,
  ctx: WriteContext
): CommandContextHit[] {
  if (language === "sql") {
    const body = (
      defs.find((d) => d.defname === "as")?.arg as
        { List?: { items?: { String?: { sval?: string } }[] } } | undefined
    )?.List?.items?.[0]?.String?.sval
    const parsed = body === undefined ? undefined : ctx.parse(body)
    return parsed?.ok === true
      ? treeWrites(
          parsed.statements.map((s) => s.stmt),
          ctx
        )
      : []
  }
  return language === "plpgsql" ? plpgsqlWrites(sql, ctx) : []
}

/**
 * Записи тіла plpgsql (`CREATE FUNCTION …`): вирази його операторів і
 * літеральний `EXECUTE`; блок `DO` усередині судиться тим самим шляхом.
 */
function plpgsqlWrites(sql: string, ctx: WriteContext): CommandContextHit[] {
  const { parse, plpgsql } = ctx
  const walk = (v: unknown) => treeWrites(v, ctx)
  const body = plpgsql(sql)
  if (!body.ok || body.fn === undefined) return []
  const found = walk(plpgsqlExpressionTrees(body.fn, parse))
  // Літеральний `EXECUTE '…'` — звичайний SQL, лише записаний рядком: його
  // розбираємо й судимо усіма формами. Нелітеральний текст перевірка дерев
  // не бачить: його відмовляє дозвільний перелік тіла скрізь, борг теж
  // (`sql.function-body-statement`, `docs/architecture/application-sql.md`
  // «`search_path` і динамічний текст»).
  for (const statement of body.fn.statements) {
    for (const e of statement.expressions) {
      if (e.role !== "dynamic") continue
      const text = literalDynamicText(e.query, parse)
      const inner = text === undefined ? undefined : parse(text)
      if (inner?.ok !== true) continue
      found.push(...walk(inner.statements.map((s) => s.stmt)))
    }
  }
  return found
}

/** Перша функція сесії Supabase, яку кличе дерево (`sql.provider-function-foreign`). */
export function foreignProviderCall(
  value: unknown,
  calls: Pick<ProviderCalls, "foreign">
): string | undefined {
  if (Array.isArray(value)) {
    for (const v of value) {
      const found = foreignProviderCall(v, calls)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (typeof value !== "object" || value === null) return undefined
  const node = value as Record<string, unknown>
  const call =
    (node.FuncCall as CallNode | undefined) ??
    (node.CallStmt as { funccall?: CallNode } | undefined)?.funccall
  if (call !== undefined) {
    const names = (call.funcname ?? []).map((f) => f.String?.sval)
    if (names.length === 2 && names[0] !== undefined) {
      const qualified = `${names[0]}.${names[1]}`
      if (calls.foreign.has(qualified)) return qualified
    }
  }
  return foreignProviderCall(Object.values(node), calls)
}
