import type { Node } from "libpg-query"
import {
  KIND_REGISTRY,
  PINNED_SESSION_SETTINGS,
  PLATFORM_SETTING_PREFIX,
  PROVIDER_OWNER_ROLES,
  PROVIDER_SCHEMAS,
  type GrantPurpose,
  type Project,
} from "simetra/model"
import { diagnostic, type Diagnostic } from "../diagnostics"
import type { ParsedObject } from "../stages/files"
import {
  commandContextWrite,
  type ProviderCalls,
  type CommandContextHit,
} from "./command-context"
import type { DeclaredFunction, StaticPlatformForm } from "./declarations"
import { isExpressionUnit, treeBeyondExpressions } from "./expression-calls"
import type { SqlParser } from "./parse"
import type { PlpgsqlParser } from "./plpgsql"
import type { PolicyFunctions } from "./policy-functions"
import { functionIdentity } from "./identity"
import { FUNCTION_CLASSES, type RowRule, type VerbatimUnit } from "./units"

/** Чим функція виходить за закриту оболонку (спека промоції §9.4). */
export type ClosedShellProblem =
  "language" | "volatility" | "searchPath" | "dynamicSql" | "body"

/** Одиниця, чию оболонку судять: дерево `CREATE FUNCTION` і його текст. */
export interface ShellUnit {
  tree: Node
  sql: string
}

interface DefElem {
  defname?: string
  arg?: {
    String?: { sval?: string }
    Boolean?: { boolval?: boolean }
    List?: { items?: { String?: { sval?: string } }[] }
    VariableSetStmt?: {
      kind?: string
      name?: string
      args?: {
        A_Const?: {
          sval?: { sval?: string }
          ival?: { ival?: number }
          fval?: { fval?: string }
        }
      }[]
    }
  }
}

interface FunctionNode {
  is_procedure?: boolean
  options?: { DefElem?: DefElem }[]
  sql_body?: unknown
}

/** `CREATE FUNCTION` дерева; інший оператор чи процедура — `undefined`. */
function createFunction(tree: Node): FunctionNode | undefined {
  const fn = (tree as { CreateFunctionStmt?: FunctionNode }).CreateFunctionStmt
  return fn === undefined || fn.is_procedure === true ? undefined : fn
}

function functionOptions(fn: FunctionNode) {
  const options = (fn.options ?? []).flatMap((o) =>
    o.DefElem === undefined ? [] : [o.DefElem]
  )
  return {
    options,
    option: (name: string) =>
      options.filter((o) => o.defname === name).at(-1)?.arg,
  }
}

function functionLanguage(fn: FunctionNode): string | undefined {
  // Тіло стандарту SQL (`RETURN …`, `BEGIN ATOMIC`) без LANGUAGE — це `sql`.
  return (
    functionOptions(fn).option("language")?.String?.sval?.toLowerCase() ??
    (fn.sql_body === undefined ? undefined : "sql")
  )
}

/**
 * Мова `CREATE FUNCTION`/`CREATE PROCEDURE` у нижньому регістрі; інший
 * оператор чи мова без імені — `undefined`. Одне правило для оболонки й
 * переписувача, щоб вони не розходились у тому, яке тіло перед ними.
 */
export function routineLanguage(tree: Node): string | undefined {
  const fn = (tree as { CreateFunctionStmt?: FunctionNode }).CreateFunctionStmt
  return fn === undefined ? undefined : functionLanguage(fn)
}

/**
 * Чи `CREATE FUNCTION` — `LANGUAGE sql STABLE`, не `SECURITY DEFINER` і без
 * жодної опції `SET`: форма функції віртуальної таблиці
 * (`docs/architecture/registers.md` «Віртуальні таблиці»), яку Postgres
 * інлайнить у запит, а тіло розбирає зі шляхом того, хто кличе, і з його
 * правами.
 */
export function isInvokerSqlWithoutSettings(tree: unknown): boolean {
  const fn = createFunction(tree as Node)
  if (fn === undefined || functionLanguage(fn) !== "sql") return false
  const { options, option } = functionOptions(fn)
  return (
    option("volatility")?.String?.sval === "stable" &&
    option("security")?.Boolean?.boolval !== true &&
    options.every((o) => o.defname !== "set")
  )
}

type SetOption = NonNullable<NonNullable<DefElem["arg"]>["VariableSetStmt"]>

/** Опція `SET … = ''` — порожній список схем. */
function setsEmptyValue(set: SetOption | undefined): boolean {
  const args = set?.args ?? []
  return (
    set?.kind === "VAR_SET_VALUE" &&
    args.length === 1 &&
    args[0]!.A_Const?.sval?.sval === ""
  )
}

/**
 * Порожній `search_path` після опцій самого `CREATE`, згорнутих по черзі, як
 * це робить Postgres (`update_proconfig_value`): ім'я налаштування нечутливе
 * до регістру, опція `RESET ALL` прибирає все задане до неї, перемагає
 * останнє. Без цього `SET search_path = '' RESET ALL` чи пізніший
 * `SET "SEARCH_PATH" = 'public'` лишали б оболонці, ланці виміру й обходу
 * уявний порожній шлях (`docs/architecture/application-sql.md`
 * «`search_path` і динамічний текст»).
 */
function foldedEmptySearchPath(options: readonly DefElem[]): boolean {
  let empty = false
  for (const option of options) {
    const set =
      option.defname === "set" ? option.arg?.VariableSetStmt : undefined
    if (set?.kind === "VAR_RESET_ALL") empty = false
    else if (set?.name?.toLowerCase() === "search_path") {
      empty = setsEmptyValue(set)
    }
  }
  return empty
}

/**
 * Функція з `SET search_path = ''` після згортання опцій `CREATE`
 * (`foldedEmptySearchPath`): лише тоді некваліфіковане ім'я в її тілі не
 * може розв'язатися в чужу схему.
 */
export function hasEmptySearchPath(tree: Node): boolean {
  const fn = createFunction(tree)
  return fn !== undefined && foldedEmptySearchPath(functionOptions(fn).options)
}

interface AlterFunctionNode {
  func?: {
    objname?: { String?: { sval?: string } }[]
    args_unspecified?: boolean
  }
  actions?: { DefElem?: DefElem }[]
}

function alterFunction(tree: unknown): AlterFunctionNode | undefined {
  return (tree as { AlterFunctionStmt?: AlterFunctionNode } | undefined)
    ?.AlterFunctionStmt
}

/**
 * Чи одиниця `functionSettings` (`ALTER FUNCTION`) діє на функцію чи
 * процедуру `fn`: за `схема.ім'я`, без типів аргументів (fail-closed).
 * Сигнатуру ідентичності компілятор зводить не так, як Postgres: `%TYPE` не
 * розгортає, а некваліфікований тип поза моделлю лишає як є, тож `ALTER` з
 * іншим написанням типу тієї самої функції `pg_proc` виходив би з-під
 * перевірки. Перевантаження не розрізняє й збирач викликів
 * (`checkFunctionCallers`), а в закритих модулях їх заборонено (`sql.function-overload`). Некваліфіковане
 * ім'я — у будь-якій схемі: рендер не задає `search_path`, тож Postgres
 * розв'яже його за шляхом сесії, а не за схемою файлу (як `kindTableOf`).
 */
export function settingsTargets(
  settings: Pick<VerbatimUnit, "tree">,
  fn: Pick<VerbatimUnit, "class" | "schema" | "name">
): boolean {
  if (fn.class !== "function" && fn.class !== "procedure") return false
  const alter = alterFunction(settings.tree)
  const names = (alter?.func?.objname ?? []).map((n) => n.String?.sval)
  return (
    names.at(-1) === fn.name &&
    (names.length === 1 || names.at(-2) === fn.schema)
  )
}

/**
 * Одиниці `ALTER FUNCTION` функції чи процедури
 * (`docs/architecture/application-sql.md` «`search_path` і динамічний текст»).
 */
export function functionSettingsOf<
  U extends Pick<VerbatimUnit, "class" | "tree">,
>(
  fn: Pick<VerbatimUnit, "class" | "schema" | "name">,
  units: readonly U[]
): U[] {
  return units.filter(
    (u) => u.class === "functionSettings" && settingsTargets(u, fn)
  )
}

/**
 * Ефективний порожній `search_path` (`docs/architecture/application-sql.md`
 * «`search_path` і динамічний текст»): його задає сам `CREATE` (функції чи
 * процедури) після згортання всіх його опцій (`foldedEmptySearchPath`), і жодна
 * одиниця `ALTER FUNCTION` цієї функції не зачіпає `search_path` (`SET`,
 * `RESET`, `FROM CURRENT`) і не робить `RESET ALL`. Порядок одиниць не
 * моделюється (fail-closed): окремий `ALTER … RESET search_path` інакше змінив
 * би розв'язання імен під час виконання повз статичне судження. Закрита
 * оболонка й ланка виміру (`hasEmptySearchPath`) судять лише сам `CREATE` за
 * тим самим згортанням: окремий `ALTER FUNCTION` на судиму функцію — окрема
 * помилка (`function-settings-shell.ts`).
 */
export function hasEffectiveEmptySearchPath(
  unit: Pick<VerbatimUnit, "class" | "schema" | "name" | "tree">,
  units: readonly Pick<VerbatimUnit, "class" | "tree">[]
): boolean {
  const fn = (unit.tree as { CreateFunctionStmt?: FunctionNode })
    .CreateFunctionStmt
  if (fn === undefined || !foldedEmptySearchPath(functionOptions(fn).options)) {
    return false
  }
  return functionSettingsOf(unit, units).every(
    (settings) =>
      alterFunction(settings.tree) !== undefined &&
      !alterTouchesSearchPath(settings.tree)
  )
}

/**
 * Чи `ALTER FUNCTION` зачіпає `search_path` (`SET`, `RESET`, `FROM CURRENT`)
 * чи скидає всі налаштування (`RESET ALL`). Не `ALTER FUNCTION` — `false`.
 */
export function alterTouchesSearchPath(tree: unknown): boolean {
  return (alterFunction(tree)?.actions ?? []).some((action) => {
    const set =
      action.DefElem?.defname === "set"
        ? action.DefElem.arg?.VariableSetStmt
        : undefined
    return (
      set !== undefined &&
      (set.kind === "VAR_RESET_ALL" ||
        set.name?.toLowerCase() === "search_path")
    )
  })
}

/**
 * Текст значення опції `SET`, як його зберігає `proconfig`: елементи списку
 * через `, `, число — його запис. `FROM CURRENT`, `TO DEFAULT` чи інший
 * вузол — без фіксованого значення (`undefined`).
 */
function setValueText(set: SetOption): string | undefined {
  if (set.kind !== "VAR_SET_VALUE") return undefined
  const parts = (set.args ?? []).map((arg) => {
    const constant = arg.A_Const
    if (constant?.sval !== undefined) return constant.sval.sval ?? ""
    if (constant?.ival !== undefined) return String(constant.ival.ival ?? 0)
    return constant?.fval?.fval
  })
  return parts.length === 0 || parts.some((p) => p === undefined)
    ? undefined
    : parts.join(", ")
}

/** Чи опція `SET` ставить зафіксоване головою налаштування в його значення. */
export function setsPinnedValue(set: SetOption): boolean {
  const pinned = PINNED_SESSION_SETTINGS.find(
    (s) => s.name.toLowerCase() === set.name?.toLowerCase()
  )
  return pinned !== undefined && setValueText(set) === pinned.value
}

/** Перше зафіксоване налаштування, якого оболонка кореня голови не ставить. */
export interface PinnedSettingProblem {
  setting: string
  expected: string
  /**
   * Чому налаштування не зафіксовано: не задане (`missing`), задане іншим
   * літеральним значенням (`value`, текст — `actual`), задане без
   * фіксованого значення (`notFixed`: `FROM CURRENT`, `TO DEFAULT`) чи
   * зачеплене окремим `ALTER FUNCTION` (`alter`).
   */
  problem: "missing" | "value" | "notFixed" | "alter"
  actual?: string
}

/**
 * Перше налаштування `PINNED_SESSION_SETTINGS`, якого `CREATE FUNCTION` кореня
 * голови після згортання опцій (як `foldedEmptySearchPath`: ім'я без
 * регістру, `RESET ALL` прибирає задане до нього, перемагає останнє) не
 * ставить рівно в його значення. Окремий `ALTER FUNCTION`, що зачіпає
 * налаштування чи скидає всі, — теж проблема (fail-closed, як
 * `hasEffectiveEmptySearchPath`): порядку одиниць компілятор не моделює.
 */
export function pinnedSettingProblem(
  unit: Pick<VerbatimUnit, "class" | "schema" | "name" | "tree">,
  units: readonly Pick<VerbatimUnit, "class" | "tree">[]
): PinnedSettingProblem | undefined {
  const fn = createFunction(unit.tree as Node)
  // `null` — опція без фіксованого значення (`FROM CURRENT`, `TO DEFAULT`).
  const folded = new Map<string, string | null>()
  for (const option of fn === undefined ? [] : functionOptions(fn).options) {
    const set =
      option.defname === "set" ? option.arg?.VariableSetStmt : undefined
    if (set === undefined) continue
    if (set.kind === "VAR_RESET_ALL") folded.clear()
    else if (set.kind === "VAR_RESET")
      folded.delete(set.name?.toLowerCase() ?? "")
    else folded.set(set.name?.toLowerCase() ?? "", setValueText(set) ?? null)
  }
  const altered = functionSettingsOf(unit, units).flatMap(
    (settings) => alterFunction(settings.tree)?.actions ?? []
  )
  for (const pinned of PINNED_SESSION_SETTINGS) {
    const key = pinned.name.toLowerCase()
    const alteredHere = altered.some((action) => {
      const set =
        action.DefElem?.defname === "set"
          ? action.DefElem.arg?.VariableSetStmt
          : undefined
      return (
        set !== undefined &&
        (set.kind === "VAR_RESET_ALL" || set.name?.toLowerCase() === key)
      )
    })
    const base = { setting: pinned.name, expected: pinned.value }
    if (alteredHere) return { ...base, problem: "alter" }
    const actual = folded.get(key)
    if (actual === undefined) return { ...base, problem: "missing" }
    if (actual === null) return { ...base, problem: "notFixed" }
    if (actual !== pinned.value) return { ...base, problem: "value", actual }
  }
  return undefined
}

/**
 * Закрита оболонка функції (спека П2 §3, «Дослівний SQL»): мова `sql` чи
 * `plpgsql`, явна волатильність, `SECURITY DEFINER` лише з `SET search_path
 * = ''`. Оболонка — те, що компілятор може перевірити статично: тіло лишається
 * кодом застосунку, а мова C чи неявна `VOLATILE` ховали б від рамки те, що
 * функція робить. Тіло plpgsql має розбиратися і не виконувати динамічний
 * SQL: рядок, зібраний під час виконання, не бачить ні граф залежностей, ні
 * рамка. Парсер plpgsql кличеться лише для `LANGUAGE plpgsql`: на тілі
 * `LANGUAGE sql … BEGIN ATOMIC` він аварійно завершується, і кожне тіло
 * стандарту SQL хибно вважалося б нерозбірним. Не функція (процедура, інший
 * оператор) — `undefined`: оболонка описує лише `CREATE FUNCTION`.
 */
export function closedShellProblem(
  unit: ShellUnit,
  plpgsql: PlpgsqlParser
): ClosedShellProblem | undefined {
  const fn = createFunction(unit.tree)
  if (fn === undefined) return undefined
  const { options, option } = functionOptions(fn)
  const language = functionLanguage(fn)
  if (language !== "sql" && language !== "plpgsql") return "language"
  if (option("volatility") === undefined) return "volatility"
  if (
    option("security")?.Boolean?.boolval === true &&
    !foldedEmptySearchPath(options)
  ) {
    return "searchPath"
  }
  if (language !== "plpgsql") return undefined
  const body = plpgsql(unit.sql)
  if (!body.ok) return "body"
  if (body.fn !== undefined && body.fn.dynamicSqlLines.length > 0) {
    return "dynamicSql"
  }
  return undefined
}

/**
 * Рядок у файлі першого динамічного оператора тіла plpgsql: `unitLine` —
 * рядок першого токена оператора у файлі. Парсер рахує від рядка з
 * відкривним `$тег$`, тож додається зсув тіла в тексті оператора. Тіло в
 * лапках з подвоєнням `''` у тексті не знаходиться — тоді лічба від рядка
 * початку оператора, що лише раніша за істинний.
 */
export function firstDynamicSqlLine(
  unit: ShellUnit,
  unitLine: number,
  plpgsql: PlpgsqlParser
): number | undefined {
  const fn = createFunction(unit.tree)
  if (fn === undefined || functionLanguage(fn) !== "plpgsql") return undefined
  const parsed = plpgsql(unit.sql)
  const first = parsed.ok ? parsed.fn?.dynamicSqlLines[0] : undefined
  if (first === undefined) return undefined
  const body = functionOptions(fn).option("as")?.List?.items?.[0]?.String?.sval
  const at = body === undefined ? -1 : unit.sql.indexOf(body)
  const before = at < 0 ? 0 : unit.sql.slice(0, at).split("\n").length - 1
  return unitLine + before + first - 1
}

/**
 * Запис, що зачіпає налаштування платформи неминуче: ім'я з її префіксом
 * (нечутливе до регістру, як у Postgres), оператор `RESET ALL` (`*`), а також
 * запис у `pg_settings` і `set_config` з нелітеральним іменем: імені там
 * статично не перевірити, і воно може вести в `simetra.*`
 * (`docs/architecture/application-sql.md` «`search_path` і динамічний текст»).
 * `session_replication_role` — теж платформи: `replica` вимикає її тригери
 * (носії, ефекти, механіка, RI), а в сесії пулу — і для чужих команд, тож у
 * боргу він помилка, а не попередження. `search_path` — теж: записаний у тілі,
 * він знімає закріплення шляху пошуку definer-функції.
 */
export function platformWrite(hit: CommandContextHit): boolean {
  const setting = hit.setting?.toLowerCase()
  return (
    hit.form === "settingsTable" ||
    hit.form === "nonLiteral" ||
    setting === "*" ||
    setting === "session_replication_role" ||
    setting === "search_path" ||
    setting?.startsWith(PLATFORM_SETTING_PREFIX) === true
  )
}

/**
 * Функція форми платформи: пара `(schema, name)` після підстановки
 * `defaultSchema`. Призначення `EXECUTE` несе лише функція політики — їх
 * виводять політики-викликачі (спека декларацій функцій §5.8).
 */
export type PlatformFormSource =
  | {
      function: { schema: string; name: string }
      form: StaticPlatformForm
      purposes?: undefined
    }
  | {
      function: { schema: string; name: string }
      form: "policyFunction"
      purposes: readonly GrantPurpose[]
      externalRoles: readonly string[]
    }

/**
 * Форми, які називають метадані: функції множини видів скоупу, обробники
 * підписок і функції значень вимірів доступу, у цьому порядку. Це вхід
 * розпізнавача функцій політик (`policyFunctions`): функцією політики форма
 * метаданих не буває, тож без цього переліку окремо був би цикл.
 */
export function staticFormSources(
  objects: readonly ParsedObject[],
  project: Project | undefined
): PlatformFormSource[] {
  if (project === undefined) return []
  const source = (
    fn: { schema?: string; name: string },
    form: StaticPlatformForm
  ): PlatformFormSource => ({
    function: { schema: fn.schema ?? project.defaultSchema, name: fn.name },
    form,
  })
  return [
    ...project.scopeKinds.flatMap((kind) =>
      typeof kind.setFunction === "string"
        ? []
        : [source(kind.setFunction, "setFunction")]
    ),
    ...objects.flatMap((o) => {
      const spec = KIND_REGISTRY[o.kind].subscription?.(o.data)
      return spec === undefined
        ? []
        : [source(spec.handler, "subscriptionHandler")]
    }),
    ...project.accessDimensions.flatMap((dimension) =>
      "function" in dimension.values
        ? [source(dimension.values.function, "dimension")]
        : []
    ),
  ]
}

/**
 * Функції форм платформи — єдине джерело переліку (спека декларацій функцій
 * §5.3): форми метаданих (`staticFormSources`) і функції політик боргу
 * (§5.8) з результату розпізнавача. Решта переліків — його проєкції
 * (`ruledFunctions`, `platformFormFunctions`, `executeTargets`). Результат
 * `policyFunctions` — обов'язковий аргумент: порожнє типове значення мовчки
 * прийняло б декларацію функції політики. Згенерована функція множини
 * (`membership`) — не дослівна одиниця, тож її тут немає.
 */
export function platformFormSources(
  objects: readonly ParsedObject[],
  project: Project | undefined,
  policies: PolicyFunctions
): PlatformFormSource[] {
  if (project === undefined) return []
  return [
    ...staticFormSources(objects, project),
    ...policies.functions.map((f): PlatformFormSource => ({
      function: f.function,
      form: "policyFunction",
      purposes: f.purposes,
      externalRoles: f.externalRoles,
    })),
  ]
}

/**
 * Ідентичності функцій без аргументів, які оголошують метадані чи
 * розпізнавач функцій політик: обробники підписок, функції множини видів
 * скоупу й функції політик. Усі мають власні правила оболонки (стадія 5,
 * закрита оболонка функції політики), тож не є ні боргом, ні винятком із
 * ратчета.
 */
export function ruledFunctions(
  objects: readonly ParsedObject[],
  project: Project | undefined,
  policies: PolicyFunctions
): ReadonlySet<string> {
  return new Set(
    platformFormSources(objects, project, policies)
      .filter((s) => s.form !== "dimension")
      .map((s) => functionIdentity(s.function.schema, s.function.name, []))
  )
}

/**
 * Файли об'єктів, чий вид має факт `sqlModule: "closed"`: модуль такого
 * об'єкта приймає лише закриті форми. Вид — з `ownerFile` стадії 1, тож
 * перевірка не чекає моделі стадії 3.
 */
export function closedModuleOwners(
  objects: readonly ParsedObject[]
): ReadonlySet<string> {
  return new Set(
    objects
      .filter((o) => KIND_REGISTRY[o.kind].sqlModule === "closed")
      .map((o) => o.file)
  )
}

/**
 * Схема, куди `CREATE EXTENSION` ставить свої об'єкти (опція `SCHEMA`);
 * без неї — `undefined`: розширення стає в першу схему `search_path` сесії,
 * яка статично не відома.
 */
export function extensionSchema(tree: unknown): string | undefined {
  const options = (
    tree as {
      CreateExtensionStmt?: {
        options?: {
          DefElem?: { defname?: string; arg?: { String?: { sval?: string } } }
        }[]
      }
    }
  ).CreateExtensionStmt?.options
  return options?.find((o) => o.DefElem?.defname === "schema")?.DefElem?.arg
    ?.String?.sval
}

/**
 * Виклик, що виконує текст SQL, у функції чи процедурі судить дозвільний
 * перелік тіла (`sql.function-body-statement`,
 * `docs/architecture/application-sql.md` «`search_path` і динамічний текст») —
 * помилкою скрізь, борг включно; тут він дав би другу діагностику того самого
 * виклику. Так само кожен виклик одиниці-виразу (подання, політики, агрегату,
 * тригера: `set_config`, виконання тексту SQL) судить дозвільний перелік
 * виразів (`sql.expression-call-not-allowed`,
 * `docs/architecture/application-sql.md` «Виклики функцій платформи»): тут
 * лишається лише запис у `pg_settings`. Домен — виняток: `DEFAULT` уже вирізано
 * з дерева (`treeBeyondExpressions`), а `CHECK` судить запис сесії, як і
 * раніше.
 */
function judgedElsewhere(
  unit: Pick<VerbatimUnit, "class">,
  hit: CommandContextHit
): boolean {
  if (isExpressionUnit(unit) && unit.class !== "domain")
    return CALL_FORMS.has(hit.form)
  return (
    hit.form === "dynamicText" &&
    (unit.class === "function" || unit.class === "procedure")
  )
}

/** Форми запису сесії, які дає лише виклик функції в виразі. */
const CALL_FORMS: ReadonlySet<CommandContextHit["form"]> = new Set([
  "setConfig",
  "nonLiteral",
  "dynamicText",
])

/**
 * Модуль об'єкта виду з фактом `sqlModule: "closed"` приймає лише функції в
 * закритій оболонці без перевантажень і правила рядка; блоки запиту рухів
 * вирізано до розбору, тож одиницями вони не стають. Решта класів —
 * `sql.statement-not-allowed` з підказкою властивості, що їх заміщує. Модуль
 * `debt` і спільні `sql/` за формою не звужуються: це борг, його ратчет —
 * окремо; правило рядка поза модулем виду — помилка, бо воно належить таблиці
 * об'єкта, а таблиці боргу описані власними полями. Контекст команди
 * (`sql.command-context-write`) судиться інакше: кожна одиниця модулів видів
 * і спільних `sql/`-файлів, обробники підписок і функції множини — будь-де;
 * одиниця боргу (`isDebt` — `debtPredicate` ратчета) — лише платформним
 * префіксом, решта її записів — попередження `sql.debt-session-write`
 * (`docs/architecture/application-sql.md` «`search_path` і динамічний текст»).
 * Виклик функції схеми провайдера поза позитивним переліком судиться формою
 * `dynamicText`. У функції чи процедурі цю форму судить перелік тіла
 * (`judgedElsewhere`).
 */
export function checkSqlModules(
  objects: readonly ParsedObject[],
  units: readonly VerbatimUnit[],
  rowRules: readonly RowRule[],
  isDebt: (unit: VerbatimUnit) => boolean,
  parse: SqlParser,
  plpgsql: PlpgsqlParser,
  declared: readonly DeclaredFunction[],
  calls: ProviderCalls,
  policies: PolicyFunctions
): Diagnostic[] {
  const owners = closedModuleOwners(objects)
  const closed = (unit: { ownerFile?: string }) =>
    unit.ownerFile !== undefined && owners.has(unit.ownerFile)
  // Перевантаження рахуються серед усіх функцій схеми (простір `pg_proc`:
  // функції, процедури, агрегати), а не лише модуля: інакше друга сигнатура
  // в спільному файлі чи процедура з тим самим ім'ям обходила б заборону.
  const functionsByName = new Map<string, number>()
  for (const unit of units) {
    if (!FUNCTION_CLASSES.has(unit.class)) continue
    const key = `${unit.schema}.${unit.name}`
    functionsByName.set(key, (functionsByName.get(key) ?? 0) + 1)
  }
  const found: Diagnostic[] = []
  for (const rule of rowRules) {
    if (closed(rule)) continue
    found.push(
      diagnostic("sql.row-rule-outside-module", rule.file, "", {
        table: `${rule.schema}.${rule.table}`,
        line: rule.line,
      })
    )
  }
  // Кожна одиниця спільних `sql/`-файлів і модулів видів, не лише функції
  // (`docs/architecture/application-sql.md`
  // «`search_path` і динамічний текст»): функція закритого модуля чи обробник
  // може викликати допоміжну функцію спільного файлу, а подання, домен чи
  // політика виконують свій вираз у сесії команди, тож межа довіри охоплює їх
  // усі.
  for (const unit of units) {
    if (closed(unit)) continue
    const writes = commandContextWrite(
      treeBeyondExpressions(unit) as Node,
      unit.sql,
      parse,
      plpgsql,
      calls,
      PROVIDER_OWNER_ROLES
    ).filter((hit) => !judgedElsewhere(unit, hit))
    if (writes.length === 0) continue
    const name = unit.schema === "" ? unit.name : `${unit.schema}.${unit.name}`
    if (!isDebt(unit)) {
      found.push(
        diagnostic("sql.command-context-write", unit.file, "", {
          name,
          form: writes[0]!.form,
        })
      )
      continue
    }
    // Одиниця боргу — модуля прийнятої таблиці чи спільного `sql/`-файлу
    // (`docs/architecture/application-sql.md`
    // «`search_path` і динамічний текст») — судиться контекстом команди м'якше.
    // Платформний префікс несе контекст команди й режим обслуговування прав — у
    // чужому боргу його бути не може, тож запис туди (зокрема `RESET ALL`,
    // запис у `pg_settings` і `set_config` з нелітеральним іменем —
    // `platformWrite`) — помилка. Зміна ролі
    // чи claims може лишатися, доки одиниця — борг: голова кличе лише
    // функції-запити, а запис сесії в них неможливий (`sql.head-not-allowed`,
    // `docs/architecture/application-sql.md` «Голови»), новий же неперелічений
    // борг — `sql.debt-grows`, тож попередження дістає лише прийнятий борг
    // реальної бази, якого голова не кличе. Борг — рівно те, що рахує ратчет
    // (`debtPredicate`): функція в закритій оболонці, обробник і функція
    // множини боргом не бувають, тож їхній запис — помилка вище. Судяться всі
    // записи одиниці: помилка не ховається за попередженням.
    const platform = writes.find(platformWrite)
    const hit = platform ?? writes[0]!
    found.push(
      diagnostic(
        platform === undefined
          ? "sql.debt-session-write"
          : "sql.command-context-write",
        unit.file,
        "",
        {
          name,
          form: hit.form,
          ...(hit.setting === undefined ? {} : { setting: hit.setting }),
          ...(platform === undefined ? {} : { unit: "debt" }),
        }
      )
    )
  }
  // Розширення лише в схемах провайдера (`docs/architecture/application-sql.md`
  // «Розширення»): функція розширення в схемі застосунку перевантажила б
  // функцію моделі з тим самим ім'ям, а збіг імені виклик не рятує (Postgres
  // обирає перевантаження за аргументами). Помилка скрізь, борг включно: тоді в
  // схемах застосунку функцій розширень немає, і збіг з моделлю за `схема.ім'я`
  // надійний.
  const providerSchemas: ReadonlySet<string> = new Set(PROVIDER_SCHEMAS)
  for (const unit of units) {
    if (unit.class !== "extension" || closed(unit)) continue
    const schema = extensionSchema(unit.tree)
    if (schema !== undefined && providerSchemas.has(schema)) continue
    found.push(
      diagnostic("sql.debt-extension-schema", unit.file, "", {
        extension: unit.name,
        ...(schema === undefined ? {} : { schema }),
      })
    )
  }
  for (const unit of units) {
    if (!closed(unit)) continue
    if (unit.class !== "function") {
      found.push(
        diagnostic("sql.statement-not-allowed", unit.file, "", {
          statement: Object.keys(unit.tree as object)[0] ?? "unknown",
          line: unit.line,
          detail: "kindModule",
          class: unit.class,
        })
      )
      continue
    }
    const shellUnit = { tree: unit.tree as Node, sql: unit.sql }
    const problem = closedShellProblem(shellUnit, plpgsql)
    if (problem !== undefined) {
      found.push(closedShellDiagnostic(unit, problem, plpgsql))
    }
    // Контекст команди ставить лише `runCommand`
    // (`docs/architecture/application-sql.md`
    // «`search_path` і динамічний текст»): SQL застосунку виконується посеред
    // оператора команди, і змінений ним контекст побачили б політики наступних
    // рядків. Оболонка, що не пройшла, тіла не гарантує.
    const write =
      problem === undefined
        ? commandContextWrite(
            shellUnit.tree,
            unit.sql,
            parse,
            plpgsql,
            calls,
            PROVIDER_OWNER_ROLES
          ).find((hit) => !judgedElsewhere(unit, hit))
        : undefined
    if (write !== undefined) {
      found.push(
        diagnostic("sql.command-context-write", unit.file, "", {
          name: `${unit.schema}.${unit.name}`,
          form: write.form,
        })
      )
    }
    if ((functionsByName.get(`${unit.schema}.${unit.name}`) ?? 0) > 1) {
      found.push(
        diagnostic("sql.function-overload", unit.file, "", {
          function: `${unit.schema}.${unit.name}`,
          identity: unit.identity,
          line: unit.line,
        })
      )
    }
  }
  // Задекларована функція поза модулем виду теж мусить бути в закритій
  // оболонці (спека декларацій функцій §5.1): декларація дає їй `EXECUTE`
  // ролей застосунку, тож динамічний SQL чи definer без порожнього
  // `search_path` тут — помилка, а не борг. Так само функція політики (§5.8):
  // `EXECUTE` їй виводить платформа, а боргом форма не буває.
  const declaredUnits = new Set([
    ...declared.map((d) => d.unit),
    ...policies.functions.map((f) => f.unit),
  ])
  for (const unit of units) {
    if (closed(unit) || !declaredUnits.has(unit)) continue
    const problem = closedShellProblem(
      { tree: unit.tree as Node, sql: unit.sql },
      plpgsql
    )
    if (problem !== undefined) {
      found.push(closedShellDiagnostic(unit, problem, plpgsql))
    }
  }
  return found
}

function closedShellDiagnostic(
  unit: VerbatimUnit,
  problem: ClosedShellProblem,
  plpgsql: PlpgsqlParser
): Diagnostic {
  // Для динамічного SQL автору потрібен рядок самого оператора, а не
  // початку функції: тіло буває на сотню рядків.
  const line =
    problem === "dynamicSql"
      ? (firstDynamicSqlLine(
          { tree: unit.tree as Node, sql: unit.sql },
          unit.line,
          plpgsql
        ) ?? unit.line)
      : unit.line
  return diagnostic("sql.closed-shell", unit.file, "", {
    function: `${unit.schema}.${unit.name}`,
    line,
    problem,
  })
}
