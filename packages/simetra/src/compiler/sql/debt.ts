import type { GrantStmt, Node } from "libpg-query"
import {
  KIND_REGISTRY,
  PROVIDER_SCHEMAS,
  SQL_DEBT_FILE,
  type CustomTable,
  type Project,
} from "simetra/model"
import { compareStrings, diagnostic, type Diagnostic } from "../diagnostics"
import { grantTargetKeys } from "../function-execute"
import type { ParsedObject } from "../stages/files"
import { isDeclaredTable } from "../stages/model"
import { closedShellProblem, ruledFunctions } from "./closed-forms"
import type { ProviderCalls } from "./command-context"
import { declaredExpressions } from "./custom-table-sql"
import { defaultSequences } from "./expression-calls"
import { externalGrant } from "./external-roles"
import {
  bodyStatementProblem,
  modelViews,
  type ModelView,
} from "./function-body"
import { identityKey } from "./identity"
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
 * `sql.closed-shell`, а не запис ратчета. Поіменний грант зовнішній ролі на
 * об'єкт застосунку (`declaredGrant`, ADR-0160) — оголошення, не борг.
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
  const grantable = grantTargets(objects, project, kindTables, units, parse)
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
    !declaredGrant(unit, grantable, parse) &&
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

/** Об'єкти застосунку, права на які оголошує застосунок, за класом цілі. */
interface GrantTargets {
  /** Таблиці прийнятих об'єктів і подання моделі: `схема.ім'я`. */
  relations: ReadonlySet<string>
  /** Функції моделі: ключ `function|<сигнатура>` (`grantTargetKeys`). */
  functions: ReadonlySet<string>
  /** Послідовності з `nextval` у `DEFAULT` колонки прийнятої таблиці. */
  sequences: ReadonlySet<string>
  schemas: ReadonlySet<string>
}

function grantTargets(
  objects: readonly ParsedObject[],
  project: Project | undefined,
  tables: KindTables,
  units: readonly VerbatimUnit[],
  parse: SqlParser
): GrantTargets {
  const owned = units.filter(
    (u) => u.class === "function" || u.class === "view"
  )
  const relations = new Set([
    ...(tables.declaredTables ?? []),
    ...owned
      .filter((u) => u.class === "view")
      .map((u) => `${u.schema}.${u.name}`),
  ])
  const provider: ReadonlySet<string> = new Set(PROVIDER_SCHEMAS)
  return {
    relations,
    functions: new Set(
      owned
        .filter((u) => u.class === "function")
        .map((u) => `function|${identityKey(u.identity)}`)
    ),
    sequences: new Set(
      objects.filter(isDeclaredTable).flatMap((o) =>
        declaredExpressions(o.data as CustomTable).flatMap((e) => {
          if (e.column !== true) return []
          const parsed = parse(`SELECT (${e.text})`)
          return parsed.ok
            ? defaultSequences(
                parsed.statements.map((s) => s.stmt),
                parse
              ).flatMap((s) => s ?? [])
            : []
        })
      )
    ),
    schemas: new Set(
      [
        ...(project === undefined ? [] : [project.defaultSchema]),
        ...(tables.declaredSchemas ?? []),
        ...owned.map((u) => u.schema),
      ].filter((schema) => !provider.has(schema))
    ),
  }
}

/** Чи кожен привілей оператора — з `allowed`; `ALL` — лише коли його названо. */
function onlyPrivileges(grant: GrantStmt, allowed: readonly string[]): boolean {
  const names = (grant.privileges ?? []).map((node) =>
    "AccessPriv" in node ? (node.AccessPriv.priv_name ?? "all") : "all"
  )
  return (names.length === 0 ? ["all"] : names).every((n) =>
    allowed.includes(n)
  )
}

/**
 * Права на об'єкт застосунку оголошує застосунок, на об'єкт платформи —
 * виводить платформа (ADR-0160). Тож поіменний грант зовнішній ролі
 * (`externalGrant`) — оголошення, а не борг, коли кожна ціль — об'єкт
 * застосунку, названий зі схемою:
 *
 * - прийнята таблиця (зокрема колонки) чи подання моделі — будь-які привілеї;
 * - функція моделі з сигнатурою — `EXECUTE`;
 * - послідовність колонки прийнятої таблиці — `USAGE`, `SELECT` (`UPDATE` дав
 *   би `setval`);
 * - схема застосунку — лише `USAGE`: `CREATE` дав би чужі об'єкти в межі плану.
 *
 * Решта лишається боргом чи відмовою. Чи сміє зовнішня роль виконати саме цю
 * функцію, судять `sql.definer-caller-unchecked` і `sql.generated-grant`, запис
 * у таблицю виду — Правило 1.
 */
function declaredGrant(
  unit: VerbatimUnit,
  targets: GrantTargets,
  parse: SqlParser
): boolean {
  const grant = externalGrant(unit)
  if (grant === undefined) return false
  const objects = grant.objects ?? []
  const relations = (allowed: ReadonlySet<string>) =>
    objects.every((o) => {
      const rv = "RangeVar" in o ? o.RangeVar : undefined
      return (
        rv?.schemaname !== undefined &&
        rv.catalogname === undefined &&
        allowed.has(`${rv.schemaname}.${rv.relname}`)
      )
    })
  switch (grant.objtype) {
    case "OBJECT_TABLE":
      return relations(targets.relations)
    case "OBJECT_SEQUENCE":
      return (
        onlyPrivileges(grant, ["usage", "select"]) &&
        relations(targets.sequences)
      )
    case "OBJECT_FUNCTION": {
      const keys = grantTargetKeys(unit, parse)
      return (
        onlyPrivileges(grant, ["execute", "all"]) &&
        keys.length === objects.length &&
        objects.every(
          (o) =>
            "ObjectWithArgs" in o &&
            (o.ObjectWithArgs.objname ?? []).length === 2 &&
            o.ObjectWithArgs.args_unspecified !== true
        ) &&
        keys.every((key) => targets.functions.has(key))
      )
    }
    case "OBJECT_SCHEMA":
      return (
        onlyPrivileges(grant, ["usage"]) &&
        objects.every(
          (o) => "String" in o && targets.schemas.has(o.String.sval ?? "")
        )
      )
    default:
      return false
  }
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
