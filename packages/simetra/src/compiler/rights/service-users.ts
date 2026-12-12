import { PLATFORM_SCHEMA, SERVICE_USER_KINDS, quoteIdent } from "simetra/model"
import { qualified, type QualifiedName, type UsersContract } from "../contracts"
import { sqlLiteral } from "../stages/model"

// Листовий модуль правил службових користувачів (спека М9 §5.2, спека прав
// §7): один предикат на кожне правило, щоб читачі джерел, тригери ефектів і
// функції прав не мали другої форми «службовий» чи «рівень провізії».

/**
 * Незмінний факт рівня провізії службового користувача (спека М9 §5.2): рядок
 * пише лише `simetra.principal_provision`, грантів ролям немає.
 */
export const SERVICE_USERS_TABLE = {
  schema: PLATFORM_SCHEMA,
  name: "service_users",
} as const satisfies QualifiedName

/** Перелік службових видів для `IN (…)` — зі сталої T0, а не літералами. */
export function serviceKindsSql(): string {
  return SERVICE_USER_KINDS.map(sqlLiteral).join(", ")
}

/**
 * Рівень, на якому рядок дає членство чи призначення: скоуп виду (вид і
 * скоуп — SQL-вирази) чи глобальний. Джерело нескоупленого контейнера —
 * глобальний рівень (спека прав §4.6).
 */
export type ServiceLevel =
  { scopeKindId: string; scope: string } | { global: true }

export const GLOBAL_SERVICE_LEVEL: ServiceLevel = { global: true }

/** Чи `user` (SQL-вираз) — службовий користувач «Користувачів». */
export function isServiceUserSql(
  users: Pick<UsersContract, "table" | "keyColumn" | "kindColumn">,
  user: string
): string {
  const key = `su.${quoteIdent(users.keyColumn)}`
  return `EXISTS (SELECT 1 FROM ${qualified(users.table)} su WHERE ${key} = ${user} AND su.${quoteIdent(users.kindColumn)} IN (${serviceKindsSql()}))`
}

/**
 * Фільтр рядка прийнятого джерела за користувачем `user` (Р-ПМ1-13): не
 * службовий користувач проходить завжди; службовий — лише з рядком факту
 * рівня `level`. Без рядка факту (fail-closed) чи без самої таблиці факту
 * (`factTable: false` — у проєкті немає системних «Призначень ролей») рядок
 * службового користувача не дає нічого. Без «Користувачів» службових
 * користувачів немає — фільтра теж.
 */
export function serviceLevelFilter(
  users: Pick<UsersContract, "table" | "keyColumn" | "kindColumn"> | undefined,
  factTable: boolean,
  user: string,
  level: ServiceLevel
): string | undefined {
  if (users === undefined) return undefined
  if (!factTable) return `NOT ${isServiceUserSql(users, user)}`
  const at =
    "global" in level
      ? "f.scope_kind_id IS NULL"
      : `f.scope_kind_id = ${level.scopeKindId} AND f.scope = ${level.scope}`
  return `NOT (${isServiceUserSql(users, user)} AND NOT EXISTS (SELECT 1 FROM ${qualified(SERVICE_USERS_TABLE)} f WHERE f.user_id = ${user} AND ${at}))`
}

/**
 * Чи є в проєкті таблиця факту: її дає `rightsAdminTables` для проєкту з
 * «Користувачами» й системними «Призначеннями ролей».
 */
export function hasServiceUsersTable(contracts: {
  users?: unknown
  rightsCatalogs: readonly unknown[]
}): boolean {
  return contracts.users !== undefined && contracts.rightsCatalogs.length > 0
}
