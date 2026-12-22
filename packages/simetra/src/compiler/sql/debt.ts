import type { Node } from "libpg-query"
import {
  KIND_REGISTRY,
  PLATFORM_LOGIN_ROLES,
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
  SUPABASE_NAMES,
  SQL_DEBT_FILE,
  type Project,
} from "simetra/model"
import { compareStrings, diagnostic, type Diagnostic } from "../diagnostics"
import type { ParsedObject } from "../stages/files"
import { closedShellProblem, ruledFunctions } from "./closed-forms"
import type { ProviderCalls } from "./command-context"
import {
  bodyStatementProblem,
  modelViews,
  type ModelView,
} from "./function-body"
import type { KindTables } from "./kind-tables"
import type { SqlParser } from "./parse"
import type { DeclaredFunction } from "./declarations"
import type { PlpgsqlParser } from "./plpgsql"
import type { PolicyFunctions } from "./policy-functions"
import type { VerbatimUnit } from "./units"
import { writePaths } from "./write-paths"

/**
 * Ідентичності одиниць боргу (спека П2 §8.6), відсортовані:
 * дослівна одиниця модуля виду з фактом `sqlModule: "debt"` чи спільного
 * `sql/`, що не є функцією в закритій оболонці. Функція в оболонці боргом не є
 * ніде: це цільова форма, а не виняток. Динамічний SQL чи нерозбірне тіло
 * plpgsql виводить функцію з оболонки, тож вона стає боргом. Модуль виду 1С
 * сюди не входить — у ньому решта класів уже помилка, а не борг. Одиниця
 * зламаного власника (його немає серед об'єктів) вид не має, тож і боргом не
 * рахується: причину назвав сам власник. Обробник підписки, функція множини
 * скоупу й функція політики (спека декларацій функцій §5.8) боргом не бувають
 * теж (спека П2 §3): їхню оболонку перевіряють власні
 * правила стадії 5, і `sql.debt-grows` лише сховав би конкретнішу діагностику.
 * Дослівна політика чи тригер на таблиці виду боргом не бувають теж
 * (`docs/architecture/application-sql.md` «Хто судить і коли»): це помилка
 * `sql.kind-table-verbatim` у будь-якому файлі, тож підказка «внести в борг»
 * вела б не туди, а запис у переліку — застарілий. Так само функція чи
 * процедура, тіло якої пише таблицю виду (Правило 1, та сама помилка з формою
 * `functionBody`) чи виконує оператор поза дозвільним переліком
 * (`sql.function-body-statement`). Задекларована функція (`declared`) боргом не
 * буває теж (спека декларацій функцій §5.3): поза закритою оболонкою вона —
 * `sql.closed-shell`, а не запис ратчета. Грант таблиці `CustomTable` зовнішній
 * ролі (`declaredGrant`, рішення Р-20) — оголошення, не борг.
 */
export function debtUnits(
  units: readonly VerbatimUnit[],
  objects: readonly ParsedObject[],
  project: Project | undefined,
  kindTables: KindTables,
  parse: SqlParser,
  plpgsql: PlpgsqlParser,
  declared: readonly DeclaredFunction[],
  calls: ProviderCalls,
  policies: PolicyFunctions
): string[] {
  const isDebt = debtPredicate(
    objects,
    project,
    kindTables,
    parse,
    plpgsql,
    modelViews(units),
    units,
    declared,
    calls,
    policies
  )
  return [...new Set(units.filter(isDebt).map((unit) => unit.identity))].sort(
    compareStrings
  )
}

/**
 * Чи одиниця — борг (спека П2 §8.6): одне правило для ратчета
 * й для судження запису сесії боргу (`checkSqlModules`,
 * `docs/architecture/application-sql.md` «`search_path` і динамічний текст»),
 * щоб попередження не діставала одиниця, якої ратчет боргом не рахує. `views` —
 * подання моделі: через них DML досягає таблиці виду, і їх оновлює `REFRESH`.
 */
export function debtPredicate(
  objects: readonly ParsedObject[],
  project: Project | undefined,
  kindTables: KindTables,
  parse: SqlParser,
  plpgsql: PlpgsqlParser,
  views: readonly ModelView[],
  units: readonly VerbatimUnit[],
  declared: readonly DeclaredFunction[],
  calls: ProviderCalls,
  policies: PolicyFunctions
): (unit: VerbatimUnit) => boolean {
  const debtOwners = new Set(
    objects
      .filter((o) => KIND_REGISTRY[o.kind].sqlModule === "debt")
      .map((o) => o.file)
  )
  const ruled = ruledFunctions(objects, project, policies)
  const declaredUnits = new Set(declared.map((d) => d.unit))
  // Одиниця з помилкою Правила 1 — будь-якого шляху запису — боргом не є.
  const writing = new Set(
    writePaths(units, {
      kind: kindTables,
      parse,
      plpgsql,
    }).map((path) => path.unit)
  )
  return (unit) =>
    (unit.ownerFile === undefined || debtOwners.has(unit.ownerFile)) &&
    !(unit.class === "function" && ruled.has(unit.identity)) &&
    !declaredUnits.has(unit) &&
    !declaredGrant(unit, kindTables) &&
    !writing.has(unit) &&
    bodyStatementProblem(unit, parse, plpgsql, views, calls) === undefined &&
    !(
      unit.class === "function" &&
      closedShellProblem(
        { tree: unit.tree as Node, sql: unit.sql },
        plpgsql
      ) === undefined
    )
}

/**
 * Ролі платформи, провайдера й Supabase: їх грант на таблицю — не оголошення.
 * Гранти ролям Supabase несе прийнятий SQL, і вони лишаються боргом.
 */
const NON_EXTERNAL_ROLES: ReadonlySet<string> = new Set<string>([
  ...Object.values(PLATFORM_ROLES),
  ...Object.values(PLATFORM_LOGIN_ROLES),
  ...Object.values(PROVIDER_API_ROLES),
  ...PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
  ...SUPABASE_NAMES.apiRoles,
  ...SUPABASE_NAMES.loginRoles,
  SUPABASE_NAMES.ownerRole,
])

/**
 * Грант зовнішній ролі на таблицю `CustomTable` — оголошення, а не борг (Р-20;
 * прецедент — оголошені функції): таблицю описано файлом, її читач поза
 * платформою — факт застосунку, який у борг не годиться, бо той лише
 * зменшується. Закрита форма: `GRANT <привілеї>[ (колонки)] ON TABLE
 * <схема.таблиця> TO <роль>[, …]`, кожна ціль — таблиця прийнятого об'єкта,
 * кожен отримувач — іменована роль поза платформою й API провайдера. Поза
 * формою: `REVOKE`, `WITH GRANT OPTION`, `GRANTED BY`, `ALL … IN SCHEMA`,
 * інший об'єкт, таблиця виду (Правило 1), `PUBLIC` і `CURRENT_USER`,
 * некваліфіковане ім'я (рендер `search_path` не задає, тож ціль неоднозначна).
 * Усе це лишається боргом чи відмовою, як і було.
 */
function declaredGrant(unit: VerbatimUnit, tables: KindTables): boolean {
  if (unit.class !== "grant" || tables.declaredTables === undefined)
    return false
  const stmt = unit.tree as Node
  if (!("GrantStmt" in stmt)) return false
  const grant = stmt.GrantStmt
  if (
    grant.is_grant !== true ||
    grant.objtype !== "OBJECT_TABLE" ||
    grant.targtype !== "ACL_TARGET_OBJECT" ||
    grant.grant_option === true ||
    grant.grantor !== undefined
  )
    return false
  const objects = grant.objects ?? []
  const grantees = grant.grantees ?? []
  return (
    objects.length > 0 &&
    grantees.length > 0 &&
    objects.every((o) => {
      const rv = "RangeVar" in o ? o.RangeVar : undefined
      return (
        rv?.schemaname !== undefined &&
        rv.catalogname === undefined &&
        tables.declaredTables!.has(`${rv.schemaname}.${rv.relname}`)
      )
    }) &&
    grantees.every((g) => {
      const spec = "RoleSpec" in g ? g.RoleSpec : undefined
      return (
        spec?.roletype === "ROLESPEC_CSTRING" &&
        spec.rolename !== undefined &&
        !NON_EXTERNAL_ROLES.has(spec.rolename) &&
        // Передвизначені ролі Postgres (`pg_*`) — не зовнішні: імена з цим
        // префіксом сервер резервує
        !spec.rolename.startsWith("pg_")
      )
    })
  )
}

/**
 * Ратчет боргу в обидва боки. Одиниця боргу, якої немає в `sql-debt.json`, —
 * `sql.debt-grows` у місці самої одиниці: перелік пише лише `introspect`, тож
 * новий борг не з'являється мовчки ні новим оператором у спільному файлі, ні
 * переносом оператора з модуля виду в `sql/`. Запис, що вже не є боргом
 * (одиниці немає або вона тепер у закритій формі), — `sql.debt-stale` у місці
 * запису: інакше перелік лишався б білим списком імен, під який згодом можна
 * повернути будь-яке тіло. Застарілий — рівно те, що прибирає `fix`. Коли
 * `.sql` не розібрано, одиниці неповні, і застарілість не судиться: інакше
 * справжні записи виглядали б застарілими. Дві групи окремо: застарілий запис
 * описує лише перелік, тож не мусить закривати подальші стадії.
 */
export function checkDebt(
  units: readonly VerbatimUnit[],
  objects: readonly ParsedObject[],
  project: Project | undefined,
  kindTables: KindTables,
  listed: readonly string[],
  unitsComplete: boolean,
  parse: SqlParser,
  plpgsql: PlpgsqlParser,
  declared: readonly DeclaredFunction[],
  calls: ProviderCalls,
  policies: PolicyFunctions
): { grows: Diagnostic[]; stale: Diagnostic[] } {
  const accepted = new Set(listed)
  const isDebt = debtPredicate(
    objects,
    project,
    kindTables,
    parse,
    plpgsql,
    modelViews(units),
    units,
    declared,
    calls,
    policies
  )
  const debt = units.filter(isDebt)
  const grows = debt
    .filter((unit) => !accepted.has(unit.identity))
    .map((unit) =>
      diagnostic("sql.debt-grows", unit.file, "", {
        identity: unit.identity,
        line: unit.line,
      })
    )
  if (!unitsComplete) return { grows, stale: [] }
  const current = new Set(debt.map((unit) => unit.identity))
  const stale = listed.flatMap((identity, index) =>
    current.has(identity)
      ? []
      : [
          diagnostic("sql.debt-stale", SQL_DEBT_FILE, `/units/${index}`, {
            identity,
          }),
        ]
  )
  return { grows, stale }
}
