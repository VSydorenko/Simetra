import type { GrantStmt, Node } from "libpg-query"
import {
  PLATFORM_LOGIN_ROLES,
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
  SUPABASE_NAMES,
} from "simetra/model"
import type { VerbatimUnit } from "./units"

/**
 * Ролі платформи, провайдера й Supabase: їхні права веде платформа, тож грант
 * їм — не оголошення. Гранти ролям Supabase несе прийнятий SQL, і вони
 * лишаються боргом.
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
 * Чи `role` — іменована роль поза платформою (ADR-0160): логін чи роль
 * оператора. `PUBLIC` і порожнє ім'я (`CURRENT_USER`) ролі не називають, а
 * префікс `pg_` сервер резервує для передвизначених ролей.
 */
export function isExternalRole(role: string): boolean {
  return (
    role !== "" &&
    role !== "PUBLIC" &&
    !NON_EXTERNAL_ROLES.has(role) &&
    !role.startsWith("pg_")
  )
}

/**
 * `GRANT` закритої форми оголошення: поіменні цілі, кожен отримувач — зовнішня
 * роль, без `WITH GRANT OPTION`, `GRANTED BY` і `ALL … IN SCHEMA`. Чи цілі
 * належать застосунку, судить викликач. Інший оператор — `undefined`.
 */
export function externalGrant(
  unit: Pick<VerbatimUnit, "class" | "tree">
): GrantStmt | undefined {
  if (unit.class !== "grant") return undefined
  const stmt = unit.tree as Node
  if (!("GrantStmt" in stmt)) return undefined
  const grant = stmt.GrantStmt
  const grantees = grant.grantees ?? []
  return grant.is_grant === true &&
    grant.targtype === "ACL_TARGET_OBJECT" &&
    grant.grant_option !== true &&
    grant.grantor === undefined &&
    (grant.objects ?? []).length > 0 &&
    grantees.length > 0 &&
    grantees.every((g) => {
      const spec = "RoleSpec" in g ? g.RoleSpec : undefined
      return (
        spec?.roletype === "ROLESPEC_CSTRING" &&
        isExternalRole(spec.rolename ?? "")
      )
    })
    ? grant
    : undefined
}
