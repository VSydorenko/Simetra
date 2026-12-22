import type { AccessPriv, GrantStmt, Node } from "libpg-query"
import {
  KIND_REGISTRY,
  PROVIDER_OWNER_ROLES,
  type PhysicalTable,
} from "simetra/model"
import { ownsTarget } from "../function-execute"
import type { ParsedObject } from "../stages/files"
import type { PlatformFormSource } from "./closed-forms"
import type { DeclaredFunction } from "./declarations"
import { defaultPrivilegeFacts, granteeNames } from "./grant-facts"
import {
  functionIdentity,
  identityKey,
  splitIdentity,
  unitIdentity,
  unquoteIdent,
} from "./identity"
import { grantObjects, type VerbatimUnit } from "./units"

/*
 * Ознака закритої схеми (спека декларацій функцій §5.8, ADR-0194): `USAGE` на
 * неї має лише власник, і нікому іншому він не потрібен. Запит ролі тоді не
 * може назвати функцію схеми, хоч `EXECUTE` на неї роль має. Одна функція на
 * всіх читачів: дві копії переліку розійшлися б, і суддя прийняв би схему, яку
 * інший шар відкриває.
 */

/** Таблиця виду: роль запиту користується нею за правами виду. */
export interface KindTable {
  schema: string
  /** `table:<схема.ім'я>`. */
  identity: string
}

export interface ClosedSchemaInput {
  units: readonly VerbatimUnit[]
  kindTables: readonly KindTable[]
  declared: readonly DeclaredFunction[]
  /** Форми метаданих (`staticFormSources`): їх кличе платформа. */
  forms: readonly PlatformFormSource[]
  /**
   * Ідентичності функцій політик, зокрема відхилених: своєї схеми вони не
   * відкривають. Інакше відмова однієї функції ставала б причиною відмови
   * сусідньої.
   */
  policyFunctions: ReadonlySet<string>
}

/**
 * Таблиці об'єктів видів. Прийнята таблиця сюди не входить: її відкриває лише
 * грант. Енам-типів тут немає: тип у базі має лише прийнятий `PgEnum`, а
 * перерахування виду — текст.
 */
export function kindTablesOf(
  objects: readonly ParsedObject[],
  tables: readonly PhysicalTable[]
): KindTable[] {
  const kinds = new Set(
    objects
      .filter((o) => KIND_REGISTRY[o.kind].sqlModule === "closed")
      .map((o) => o.id)
  )
  return tables
    .filter((t) => "objectId" in t.origin && kinds.has(t.origin.objectId))
    .map((t) => ({
      schema: t.schema,
      identity: unitIdentity("table", t.schema, t.name),
    }))
}

const FUNCTION_OBJECTS: ReadonlySet<string> = new Set([
  "OBJECT_FUNCTION",
  "OBJECT_PROCEDURE",
  "OBJECT_ROUTINE",
])

/** Чи хтось з отримувачів — не власник (`CURRENT_USER` — невідомо хто). */
const toOthers = (grantees: readonly string[]) =>
  grantees.some((role) => role !== PROVIDER_OWNER_ROLES)

/** Чи привілеї схеми містять `USAGE`; порожній перелік — `ALL`. */
const givesUsage = (privileges: readonly Node[] = []) =>
  privileges.length === 0 ||
  privileges.some((node) => {
    const { priv_name: name = "all" } =
      "AccessPriv" in node ? (node.AccessPriv as AccessPriv) : {}
    return name === "usage" || name === "all"
  })

/**
 * Що відкриває схему: ідентичності одиниць і таблиць; порожньо — схема
 * закрита. Порядок операторів не моделюється, тож `REVOKE` гранту не скасовує
 * (fail-closed). Типовий `EXECUTE` для `PUBLIC` на сусідній функції схеми не
 * відкриває: `USAGE` за ним ніхто не дістає.
 */
export function schemaOpeners(
  input: ClosedSchemaInput
): (schema: string) => readonly string[] {
  const { units, declared, forms, policyFunctions } = input
  const openers = new Map<string, Set<string>>()
  const open = (schema: string, by: string) =>
    openers.set(schema, (openers.get(schema) ?? new Set()).add(by))
  // Типові привілеї схем не називають: вони діють на кожну нову схему.
  const everywhere = defaultPrivilegeFacts(units)
    .filter(
      (f) =>
        f.objtype === "OBJECT_SCHEMA" &&
        toOthers(f.grantees) &&
        givesUsage(
          (
            f.unit.tree as {
              AlterDefaultPrivilegesStmt: { action: GrantStmt }
            }
          ).AlterDefaultPrivilegesStmt.action.privileges
        )
    )
    .map((f) => f.unit.identity)
  const own = new Set(
    [...policyFunctions].map((identity) => `function|${identityKey(identity)}`)
  )
  for (const unit of units) {
    const stmt = (unit.tree as { GrantStmt?: GrantStmt }).GrantStmt
    if (stmt?.is_grant !== true || !toOthers(granteeNames(stmt.grantees)))
      continue
    for (const object of grantObjects(unit.name)) {
      const parts = splitIdentity(object, ".").map(unquoteIdent)
      if (stmt.objtype === "OBJECT_SCHEMA") {
        if (givesUsage(stmt.privileges)) open(parts[0]!, unit.identity)
        continue
      }
      // Грант на саму функцію політики судить `sql.generated-grant`.
      if (
        FUNCTION_OBJECTS.has(stmt.objtype ?? "") &&
        ownsTarget(own, `function|${object}`)
      )
        continue
      // Ім'я без схеми — вбудований тип чи об'єкт бази поза схемами.
      if (parts.length > 1) open(parts[0]!, unit.identity)
    }
  }
  for (const { unit, declaration } of declared)
    if (declaration.callers.length > 0 && !policyFunctions.has(unit.identity))
      open(unit.schema, unit.identity)
  // Також без ролі з `EXECUTE`: згенерована функція кличе вимір чи обробник для
  // ролі запиту, а він читає функцію політики тієї самої схеми.
  for (const { function: fn } of forms)
    open(fn.schema, functionIdentity(fn.schema, fn.name, []))
  for (const { schema, identity } of input.kindTables) open(schema, identity)
  return (schema) =>
    // `USAGE` на `public` має `PUBLIC`: її не закрити, хоч би що в ній лежало.
    schema === "public"
      ? ["schema:public"]
      : [...everywhere, ...(openers.get(schema) ?? [])]
}
