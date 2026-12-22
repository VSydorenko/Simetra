import {
  PLATFORM_SCHEMA,
  SERVICE_USER_KINDS,
  USER_KINDS,
  quoteIdent,
  type PhysicalSnapshot,
  type PRINCIPAL_KEY_KINDS,
  type ServiceUserKind,
} from "simetra/model"
import { qualified, type QualifiedName, type UsersContract } from "../contracts"
import { sqlLiteral } from "../stages/model"

// Листовий модуль правил службових користувачів (спека М9 §5.2,
// `docs/architecture/rights-administration.md`
// «Ролі, дельти й рядки членства»): один предикат на кожне правило, щоб читачі
// джерел, тригери ефектів і функції прав не мали другої форми «службовий» чи
// «рівень провізії».

/**
 * Незмінний факт рівня провізії службового користувача (спека М9 §5.2): рядок
 * пише лише `simetra.principal_provision`, грантів ролям немає.
 */
export const SERVICE_USERS_TABLE = {
  schema: PLATFORM_SCHEMA,
  name: "service_users",
} as const satisfies QualifiedName

/**
 * Сховище ключів принципала (спека ключів §5.3): лише `sha256` ключа, без
 * грантів ролям; пишуть лише функції платформи від власника, читає гілка
 * принципала `current_user_id()`.
 */
export const PRINCIPAL_KEYS_TABLE = {
  schema: PLATFORM_SCHEMA,
  name: "principal_keys",
} as const satisfies QualifiedName

/** Перелік службових видів для `IN (…)` — зі сталої T0, а не літералами. */
export function serviceKindsSql(): string {
  return SERVICE_USER_KINDS.map(sqlLiteral).join(", ")
}

/**
 * Перелік видів людської гілки `current_user_id()` для `IN (…)` (спека ключів
 * §5.4): решта видів T0 поза службовими — `human` і `agent`.
 */
export function humanKindsSql(): string {
  return USER_KINDS.filter(
    (kind) => !(SERVICE_USER_KINDS as readonly string[]).includes(kind)
  )
    .map(sqlLiteral)
    .join(", ")
}

/**
 * Рівень, на якому рядок дає членство чи призначення: скоуп виду (вид і
 * скоуп — SQL-вирази; `member` — ще й сам рядок, коли судить правило
 * членства) чи глобальний. Джерело нескоупленого контейнера — глобальний
 * рівень (`docs/architecture/rights-administration.md`
 * «Системні об'єкти прав»).
 */
export type ServiceLevel =
  { scopeKindId: string; scope: string; member?: string } | { global: true }

export const GLOBAL_SERVICE_LEVEL: ServiceLevel = { global: true }

/**
 * Whether `user` (an SQL expression) is a service user of the Users catalog.
 * `kinds` — an SQL `text[]` expression of the service kinds (a statement
 * parameter of `SERVICE_USER_KINDS`, for T2); by default the kinds are
 * literals of the same T0 constant.
 */
export function isServiceUserSql(
  users: Pick<UsersContract, "table" | "keyColumn" | "kindColumn">,
  user: string,
  kinds?: string
): string {
  const kind = `su.${quoteIdent(users.kindColumn)}`
  return userOfKindSql(
    users,
    user,
    kinds === undefined
      ? `${kind} IN (${serviceKindsSql()})`
      : `${kind} = ANY (${kinds})`
  )
}

/**
 * Whether `user` (an SQL expression) is a machine principal of the Users
 * catalog — the predicate of the holder policy `keyIssuer`
 * (`docs/architecture/rights-administration.md` «Носії», principal keys spec
 * §5.3).
 */
export function isMachineUserSql(
  users: Pick<UsersContract, "table" | "keyColumn" | "kindColumn">,
  user: string
): string {
  const machine: ServiceUserKind = "machine"
  return userOfKindSql(
    users,
    user,
    `su.${quoteIdent(users.kindColumn)} = ${sqlLiteral(machine)}`
  )
}

function userOfKindSql(
  users: Pick<UsersContract, "table" | "keyColumn" | "kindColumn">,
  user: string,
  match: string
): string {
  const key = `su.${quoteIdent(users.keyColumn)}`
  return `EXISTS (SELECT 1 FROM ${qualified(users.table)} su WHERE ${key} = ${user} AND ${match})`
}

/**
 * Предикат рівня факту — один для правила членства, правила рівня глобальних
 * «Призначень ролей» і фільтра рядків прийнятих джерел (Р-ПМ1-13): не
 * службовий користувач `user` проходить завжди; службовий — лише з рядком
 * факту рівня `level`. Без рядка факту (fail-closed) чи без самої таблиці
 * факту (`factTable: false`) службовий користувач не проходить. Без
 * «Користувачів» службових користувачів немає — предиката теж.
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
      : `f.scope_kind_id = ${level.scopeKindId} AND f.scope = ${level.scope}${level.member === undefined ? "" : ` AND f.member = ${level.member}`}`
  return `NOT (${isServiceUserSql(users, user)} AND NOT EXISTS (SELECT 1 FROM ${qualified(SERVICE_USERS_TABLE)} f WHERE f.user_id = ${user} AND ${at}))`
}

/**
 * Чи є таблиця факту в знімку — одне джерело для генераторів T1 і для T2, що
 * судить і застосовану модель, де таблиці ще могло не бути. Таблицю дає
 * `rightsAdminTables` з походженням `serviceUsers`.
 */
export function hasServiceUsersTable(
  physical: Pick<PhysicalSnapshot, "tables">
): boolean {
  return physical.tables.some((table) => table.origin.part === "serviceUsers")
}

/** Живий ключ рядка `alias` (спека ключів §5.3): не відкликаний і не сплилий. */
export function liveKeyConditions(alias: string): string[] {
  return [`${alias}.revoked_at IS NULL`, `${alias}.expires_at > now()`]
}

/**
 * Рядок ключа сесії принципала-машини (спека ключів §5.4): `SELECT k.user_id`
 * живого постійного ключа з хешем `hash` (SQL-вираз `bytea`) дійсного
 * користувача `machine`. Одне джерело для машинної гілки `current_user_id()`
 * і `simetra.principal_session`; `extra` — умови викликача (порівняння `sub`).
 */
export function machineKeyUserLines(
  users: LiveMachineUsers,
  hash: string,
  extra: readonly string[]
): string[] {
  const permanent: (typeof PRINCIPAL_KEY_KINDS)[number] = "permanent"
  return [
    "SELECT k.user_id",
    `FROM ${qualified(PRINCIPAL_KEYS_TABLE)} k`,
    `JOIN ${qualified(users.table)} u ON u.${quoteIdent(users.keyColumn)} = k.user_id`,
    `WHERE k.secret_hash = ${hash}`,
    ...[
      `k.kind = ${sqlLiteral(permanent)}`,
      ...liveKeyConditions("k"),
      ...extra,
      ...liveMachineConditions(users, "u"),
    ].map((condition) => `  AND ${condition}`),
  ]
}

type LiveMachineUsers = Pick<
  UsersContract,
  "table" | "keyColumn" | "kindColumn" | "invalidColumn"
>

/**
 * Рядок `alias` «Користувачів» — дійсний принципал-машина (спека ключів
 * §5.3, §5.4): вид `machine` і не `invalid`. Одне правило для машинної гілки
 * `current_user_id()`, сесії принципала, видачі й входу.
 */
function liveMachineConditions(users: LiveMachineUsers, alias: string) {
  const machine: ServiceUserKind = "machine"
  return [
    `${alias}.${quoteIdent(users.kindColumn)} = ${sqlLiteral(machine)}`,
    `NOT ${alias}.${quoteIdent(users.invalidColumn)}`,
  ]
}

/**
 * Whether `user` (an SQL expression) is a live machine principal of the
 * Users catalog: of kind `machine` and not invalid (principal keys spec
 * §5.3) — the same rule as the session branch of `current_user_id()`.
 */
export function isLiveMachineUserSql(
  users: LiveMachineUsers,
  user: string
): string {
  return `EXISTS (SELECT 1 FROM ${qualified(users.table)} u WHERE ${[
    `u.${quoteIdent(users.keyColumn)} = ${user}`,
    ...liveMachineConditions(users, "u"),
  ].join(" AND ")})`
}
