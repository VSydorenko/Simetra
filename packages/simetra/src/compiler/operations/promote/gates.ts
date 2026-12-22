import {
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_OWNER_ROLES,
  type MetadataRef,
} from "simetra/model"
import type { CompiledModel } from "../../compile"
import { diagnostic, type Diagnostic } from "../../diagnostics"
import { defaultPrivilegeFacts } from "../../sql/grant-facts"
import type { SqlParser } from "../../sql/parse"
import type { PlpgsqlParser } from "../../sql/plpgsql"
import type { VerbatimUnit } from "../../sql/units"
import {
  defaultPrivilegeTables,
  grantDetail,
  grantedTables,
  qualifiedKindTables,
  writePaths,
  type QualifiedTable,
  type WritePath,
} from "../../sql/write-paths"
import type { PromotedTable } from "./mapping"

/** Таблиця у фізичних іменах до промоції. */
export type { QualifiedTable }

const key = (schema: string, name: string) => `${schema}.${name}`

/**
 * Одиниці з файлом і рядком — їх судить перелічувач; згенеровані (рухи,
 * платформний шар) тексту застосунку не мають.
 */
function locatedUnits(model: CompiledModel): VerbatimUnit[] {
  return model.sqlUnits.filter(
    (u): u is typeof u & VerbatimUnit =>
      u.file !== undefined && u.line !== undefined
  )
}

/**
 * Шляхи запису перелічувача над таблицями промоції: таблиці до промоції ще
 * `CustomTable`, тож «таблиці виду» для нього — самі вони.
 */
function promotedPaths(
  units: readonly VerbatimUnit[],
  tables: readonly QualifiedTable[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): WritePath[] {
  return writePaths(units, {
    kind: qualifiedKindTables(tables),
    parse,
    plpgsql,
  })
}

/**
 * Гейт шляху запису (спека промоції §8, Пр21; ADR-0193): промоція об'єкта, у
 * прийняту таблицю якого пише будь-яка роль, крім ролі, що застосовує, —
 * відмова з іменами ролей. Після промоції таблицю виду пишуть лише команди, а
 * грант прийнятої таблиці `planUnits` вирізає з результату, тож без гейта
 * письменник губив би запис мовчки. Запис відкривають: грант запису
 * (і колонковий, і `TRIGGER`), типові привілеї схеми таблиці від ролі, що
 * застосовує (зворотна генерація не пише явного `GRANT`, коли ACL таблиці
 * дорівнює типовим), і подання без `security_invoker`, яке роль пише. Політика
 * привілею не дає: її письменника називає грант. Це єдине місце, де вирішують,
 * хто письменник: на цілі план лише вимагає, щоб вона дорівнювала цим файлам.
 */
export function writePathProblems(
  model: CompiledModel,
  tables: readonly QualifiedTable[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): Diagnostic[] {
  const unit = new Set(tables.map((t) => key(t.schema, t.name)))
  const located = locatedUnits(model)
  const paths = promotedPaths(located, tables, parse, plpgsql)
  const adp = defaultPrivilegeTables(
    defaultPrivilegeFacts(located),
    (role) => role !== PROVIDER_OWNER_ROLES,
    tables
  )
  // Порядок — порядок одиниць: форми однієї одиниці не розходяться в переліку
  return located.flatMap((sqlUnit) => {
    const entries: {
      table: string
      roles: readonly string[]
      detail: string
    }[] = []
    for (const path of paths.filter((p) => p.unit === sqlUnit)) {
      const { roles } = path
      if (path.form === "grant")
        entries.push(
          ...grantedTables(path, tables, parse).map((t) => ({
            table: key(t.schema, t.name),
            roles,
            detail: grantDetail(sqlUnit, roles),
          }))
        )
      else if (path.form === "view" && unit.has(path.target))
        entries.push({
          table: path.target,
          roles,
          detail: `view ${sqlUnit.schema}.${sqlUnit.name} without security_invoker, writable by ${roles.join(", ")}`,
        })
    }
    for (const { table, roles, detail } of adp.filter(
      (a) => a.unit === sqlUnit
    ))
      entries.push({ table: key(table.schema, table.name), roles, detail })
    return entries.map(({ table, roles, detail }) =>
      diagnostic("promote.write-path", sqlUnit.file, "", {
        table,
        writers: roles.join(", "),
        detail,
        identity: sqlUnit.identity,
        line: sqlUnit.line,
      })
    )
  })
}

/**
 * Правило 4 (спека промоції §9.4): промоція не переносить старий код, що пише
 * промотовану таблицю. Після промоції вона — таблиця виду, і така одиниця
 * дала б `sql.kind-table-verbatim` (Правило 1); гейт називає кожну до змін,
 * тож автор бачить увесь перелік, а не першу відмову компіляції результату.
 * Таблиці виду складаються з промотованих таблиць вручну: `kindTables` їх не
 * дасть, бо до промоції вони ще `CustomTable`.
 */
export function debtWritesProblems(
  model: CompiledModel,
  tables: readonly QualifiedTable[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): Diagnostic[] {
  const unit = new Set(tables.map((t) => key(t.schema, t.name)))
  const located = locatedUnits(model)
  return promotedPaths(located, tables, parse, plpgsql).flatMap((path) =>
    path.form === "functionBody" && unit.has(path.target)
      ? [
          diagnostic("promote.debt-writes-table", path.unit.file, "", {
            identity: path.unit.identity,
            table: path.target,
            statement: path.statement ?? "",
            line: path.unit.line,
          }),
        ]
      : []
  )
}

/**
 * Зовнішній FK колонки на таблицю користувачів провайдера (спека промоції
 * §9.10): промотується лише носій скоупу виду, корінь якого — саме ця
 * таблиця (власник особистих записів). Решта — профіль, членство чи
 * авторство — чекає довідника «Користувачі»: ні мовчазного зняття FK, ні
 * довільного зовнішнього `Ref` у виді.
 */
export function providerUserProblems(
  model: CompiledModel,
  promoted: readonly PromotedTable[]
): Diagnostic[] {
  const users = PROVIDER_IDENTITY_SOURCES.table
  const problems: Diagnostic[] = []
  for (const { object, table, columns } of promoted) {
    const scopeKind = model.project.scopeKinds.find(
      (kind) => kind.name === table.scope
    )
    const root = scopeKind?.root
    const rootIsUsers =
      root !== undefined &&
      "external" in root &&
      root.external.schema === users.schema &&
      root.external.table === users.name
    for (const { index, column, fate } of columns) {
      const references = (table.foreignKeys ?? []).filter(
        (fk) =>
          fk.columns.includes(column.name) &&
          "external" in fk.references &&
          fk.references.external.schema === users.schema &&
          fk.references.external.table === users.name
      )
      if (references.length === 0) continue
      if (fate.to === "scope" && rootIsUsers) continue
      problems.push(
        diagnostic(
          "promote.provider-user-reference",
          object.file,
          `/columns/${index}`,
          { table: object.name, column: column.name }
        )
      )
    }
  }
  return problems
}

/** FK на таблицю користувачів провайдера: його судить гейт, а не файл виду. */
export function referencesProviderUsers(
  references: { external: { schema: string; table: string } } | MetadataRef
): boolean {
  if (!("external" in references)) return false
  const users = PROVIDER_IDENTITY_SOURCES.table
  return (
    references.external.schema === users.schema &&
    references.external.table === users.name
  )
}
