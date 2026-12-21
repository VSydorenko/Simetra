import type { AccessPriv, GrantStmt, Node, RoleSpec } from "libpg-query"
import { grantTargetKeys } from "../function-execute"
import type { SqlParser } from "./parse"
import type { VerbatimUnit } from "./units"

export const PUBLIC = "PUBLIC"

/** Дослівний `GRANT`/`REVOKE` на функцію чи відношення. */
export interface GrantFact {
  keys: readonly string[]
  grant: boolean
  /** `REVOKE GRANT OPTION FOR` — сам привілей лишається. */
  optionOnly: boolean
  /** Отримувачі: `PUBLIC` чи ім'я ролі. */
  roles: ReadonlySet<string>
  /** Привілеї; порожньо — `ALL`. `columns` — лише на колонки. */
  privileges: readonly { name: string; columns: boolean }[]
}

interface GrantTree {
  is_grant?: boolean
  grant_option?: boolean
  grantees?: { RoleSpec?: { roletype?: string; rolename?: string } }[]
  privileges?: { AccessPriv?: { priv_name?: string; cols?: unknown[] } }[]
}

export function grantFacts(
  units: readonly VerbatimUnit[],
  parse: SqlParser
): GrantFact[] {
  return units.flatMap((unit) => {
    const stmt = (unit.tree as { GrantStmt?: GrantTree }).GrantStmt
    const keys = grantTargetKeys(unit, parse)
    if (stmt === undefined || keys.length === 0) return []
    const grant = stmt.is_grant === true
    return [
      {
        keys,
        grant,
        optionOnly: !grant && stmt.grant_option === true,
        roles: new Set(
          (stmt.grantees ?? []).flatMap(({ RoleSpec: spec }) =>
            spec?.roletype === "ROLESPEC_PUBLIC"
              ? [PUBLIC]
              : spec?.roletype === "ROLESPEC_CSTRING" &&
                  spec.rolename !== undefined
                ? [spec.rolename]
                : []
          )
        ),
        privileges: (stmt.privileges ?? []).map(({ AccessPriv: priv }) => ({
          name: priv?.priv_name ?? "all",
          columns: (priv?.cols ?? []).length > 0,
        })),
      },
    ]
  })
}

/**
 * Привілеї запису (`ALL` їх містить): грант будь-якого з них відкриває запис.
 * `trigger` — бо його власник створює тригер `BEFORE`, що змінює `NEW` чужого
 * запису (спека прав §6.1).
 */
export const WRITE_PRIVILEGES: ReadonlySet<string> = new Set([
  "insert",
  "update",
  "delete",
  "truncate",
  "trigger",
])

/**
 * Привілеї, відкликання яких прибирає запис крізь подання: Postgres пише
 * крізь автооновлюване подання лише операторами `INSERT`/`UPDATE`/`DELETE`,
 * тож роль без жодного з них шляху не має, а з одним — має.
 */
const VIEW_WRITE_PRIVILEGES = ["insert", "update", "delete"] as const

/** Вид привілею для `privilegedRoles`: `write` — будь-який привілей запису. */
export type GrantedPrivilege = "execute" | "select" | "write"

/** Ціль привілею: ключі гранту (`grantTargetKeys`) і схема відношення. */
export interface PrivilegeTarget {
  matches: (key: string) => boolean
  /** Схема відношення: за нею читається ADP застосунку `IN SCHEMA`. */
  schema: string
}

/**
 * Хто може мати привілей (платформна спека §6.7): одне правило для кожної ролі
 * з `roles` — ролі API чи ролі команд, без ярусів. `PUBLIC` — без явного
 * відкликання від `PUBLIC` чи з явним грантом йому (Postgres дає `PUBLIC`
 * `EXECUTE` функцій); будь-яка інша роль — через `PUBLIC` або явним грантом
 * їй. Типових привілеїв провайдера в моделі немає (на `postgres` їх не дають
 * ні пресет, ні кластер), тож «доки не відкликано» діє лише для `select`
 * з ADP застосунку `IN SCHEMA` на `TABLES` з `SELECT` чи `ALL`: його
 * отримувач має привілей на відношеннях схеми, доки його не відкликано
 * поіменно (ADP дає привілей при створенні, пізніший `REVOKE` знімає).
 * Порядок операторів не моделюється (грант перемагає): для попередження
 * надлишок безпечніший за пропуск. Відкликання лише на колонки чи лише права
 * передачі привілею не прибирає.
 *
 * Привілей `write` (спека прав §6.1): таблиці й подання, на відміну від
 * функцій, `PUBLIC` типових привілеїв не мають — `PUBLIC` пише лише явним
 * грантом; відкликання запису — коли відкликано кожен із `INSERT`, `UPDATE`,
 * `DELETE` (`ALL` — усі). ADP запису читає `writers`: воно перемагає
 * відкликання.
 */
export function privilegedRoles(
  target: PrivilegeTarget,
  privilege: GrantedPrivilege,
  grants: readonly GrantFact[],
  roles: readonly string[],
  adp: readonly DefaultPrivilegeFact[] = []
): string[] {
  const names = (p: GrantedPrivilege): readonly string[] =>
    p === "write" ? [...WRITE_PRIVILEGES] : [p]
  const covers = (fact: GrantFact, wanted: readonly string[]) =>
    fact.privileges.length === 0 ||
    fact.privileges.some(
      (p) =>
        (wanted.includes(p.name) || p.name === "all") &&
        (fact.grant || !p.columns)
    )
  const facts = grants.filter((f) => f.keys.some(target.matches))
  const granted = (role: string) =>
    facts.some(
      (f) => f.grant && f.roles.has(role) && covers(f, names(privilege))
    )
  const needed = privilege === "write" ? VIEW_WRITE_PRIVILEGES : [privilege]
  const revoked = (role: string) =>
    needed.every((p) =>
      facts.some(
        (f) => !f.grant && !f.optionOnly && f.roles.has(role) && covers(f, [p])
      )
    )
  const publicHas =
    granted(PUBLIC) || (privilege !== "write" && !revoked(PUBLIC))
  const fromAdp = (role: string) =>
    privilege === "select" &&
    adp.some(
      (f) =>
        f.select &&
        f.schemas.includes(target.schema) &&
        f.grantees.includes(role)
    ) &&
    !revoked(role)
  return [
    ...(publicHas ? [PUBLIC] : []),
    ...roles.filter((role) => publicHas || granted(role) || fromAdp(role)),
  ]
}

/** Отримувачі гранту: `PUBLIC`, ім'я ролі чи ключове слово (`CURRENT_USER`…). */
export function granteeNames(grantees: readonly Node[] | undefined): string[] {
  return (grantees ?? []).flatMap((n) => {
    if (!("RoleSpec" in n)) return []
    const spec = n.RoleSpec as RoleSpec
    if (spec.roletype === "ROLESPEC_PUBLIC") return [PUBLIC]
    if (spec.roletype === "ROLESPEC_CSTRING") return [spec.rolename ?? ""]
    return [spec.roletype?.replace("ROLESPEC_", "") ?? ""]
  })
}

export const writesOf = (privileges: readonly Node[]) =>
  privileges.length === 0 ||
  privileges.some((node) => {
    const priv = "AccessPriv" in node ? (node.AccessPriv as AccessPriv) : {}
    const name = priv.priv_name ?? "all"
    return name === "all" || WRITE_PRIVILEGES.has(name)
  })

const readsOf = (privileges: readonly Node[]) =>
  privileges.length === 0 ||
  privileges.some((node) => {
    const name =
      ("AccessPriv" in node ? (node.AccessPriv as AccessPriv) : {}).priv_name ??
      "all"
    return name === "all" || name === "select"
  })

/** `ALTER DEFAULT PRIVILEGES … GRANT` застосунку: що, кому, де. */
export interface DefaultPrivilegeFact {
  unit: VerbatimUnit
  objtype: string
  /** Схеми `IN SCHEMA`; порожньо — глобальне ADP. */
  schemas: readonly string[]
  /** `FOR ROLE`: імена; `undefined` — не названо. */
  forRoles: readonly string[] | undefined
  grantees: readonly string[]
  grantOption: boolean
  /** Привілей запису на `TABLES`. */
  write: boolean
  /** `SELECT` чи `ALL` на `TABLES`. */
  select: boolean
}

interface DefaultPrivilegesTree {
  options?: { DefElem?: { defname?: string; arg?: Node } }[]
  action?: GrantStmt
}

export function defaultPrivilegeFacts(
  units: readonly VerbatimUnit[]
): DefaultPrivilegeFact[] {
  return units.flatMap((unit) => {
    const stmt = (
      unit.tree as { AlterDefaultPrivilegesStmt?: DefaultPrivilegesTree }
    ).AlterDefaultPrivilegesStmt
    if (
      unit.class !== "defaultPrivileges" ||
      stmt?.action === undefined ||
      stmt.action.is_grant !== true
    )
      return []
    const items = (name: string): Node[] | undefined => {
      const arg = (stmt.options ?? []).find((o) => o.DefElem?.defname === name)
        ?.DefElem?.arg
      return arg !== undefined && "List" in arg
        ? (arg.List.items ?? [])
        : undefined
    }
    const roles = items("roles")
    return [
      {
        unit,
        objtype: stmt.action.objtype ?? "",
        schemas: (items("schemas") ?? []).map((n) =>
          "String" in n ? (n.String.sval ?? "") : ""
        ),
        forRoles: roles === undefined ? undefined : granteeNames(roles),
        grantees: granteeNames(stmt.action.grantees),
        grantOption: stmt.action.grant_option === true,
        write:
          stmt.action.objtype === "OBJECT_TABLE" &&
          writesOf(stmt.action.privileges ?? []),
        select:
          stmt.action.objtype === "OBJECT_TABLE" &&
          readsOf(stmt.action.privileges ?? []),
      },
    ]
  })
}
