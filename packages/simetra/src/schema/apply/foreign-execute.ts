import type { Severity } from "simetra/compiler"
import {
  PLATFORM_ROLES,
  PLATFORM_SCHEMA,
  PROVIDER_API_ROLES,
  PROVIDER_LOGIN_ROLES,
} from "simetra/model"
import type { EngineDiagnostic } from "../engine"
import { applyDiagnostic } from "./diagnostic"
import { reachingGrantsSql, roleReachSql } from "./execute-right"
import { inCatalogPath } from "./fingerprint"
import type { ApplyTransaction } from "./port"

/** Where the effective `EXECUTE` of a subject comes from. */
export type ExecuteSource =
  | "public"
  | "grant"
  | "membership"
  | "pg_database_owner"
  | "owner"
  | "superuser"
  /** The derivation and `has_function_privilege` disagree. */
  | "underived"

/** A subject that can execute a function outside the folder, by one source. */
export interface ForeignFunctionRow {
  kind: "function"
  function: string
  owner: string
  definer: boolean
  subject: string
  source: ExecuteSource
  /** The role the subject is a member of; only for `membership`. */
  via: string | null
  /** The grantor of the entry to revoke; `null` when there is no entry. */
  grantor: string | null
}

/** A range, an operator or a cast: Postgres may call its function unchecked. */
export interface ForeignCallRow {
  kind: "range" | "operator" | "cast"
  object: string
  /** For a cast, the owner of a type: a cast has none, and that role may drop it. */
  owner: string
  function: string
}

/** Every name is schema-qualified and quoted where SQL needs it. */
export type ForeignExecuteRow = ForeignFunctionRow | ForeignCallRow

/** Ролі, під якими йде SQL теки, крім власників і ролі, що застосовує. */
const SUBJECT_ROLES: readonly string[] = [
  ...Object.values(PLATFORM_ROLES),
  ...Object.values(PROVIDER_API_ROLES),
  ...PROVIDER_LOGIN_ROLES,
]

const dependsSql = (catalog: string, oid: string, types: string): string =>
  `EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
    WHERE d.classid = 'pg_catalog.${catalog}'::pg_catalog.regclass
      AND d.objid = ${oid} AND d.deptype IN (${types}))`

const roleSql = (oid: string): string =>
  `(SELECT pg_catalog.quote_ident(x.rolname) FROM pg_catalog.pg_roles x WHERE x.oid = ${oid})`

/**
 * `$1` — схеми межі разом зі схемою платформи, `$2` — `SUBJECT_ROLES`.
 *
 * - Власник члена розширення не суб'єкт: ним зазвичай є суперкористувач, а
 *   SQL теки від нього не йде.
 * - Внутрішню частину іншого об'єкта (`i`, конструктор діапазону) окремо не
 *   відкликають і не переносять, тож функцією поза текою вона не є.
 * - Функції діапазону й оператора судяться без суб'єктів: Postgres кличе їх,
 *   не звіряючи `EXECUTE`. Пара оператора — бо планувальник підставляє її
 *   функцію замість його власної.
 * - Функцію приведення судимо без суб'єктів, бо Postgres не всюди звіряє її
 *   `EXECUTE`. Власник — того з типів, що не вбудований.
 * - Функцію тимчасової схеми, і чужої сесії теж, рахуємо навмисно: прямий виклик
 *   спиняє `USAGE`, але вже розібраний вираз його не звіряє, а `EXECUTE` звіряє.
 */
const CENSUS_SQL = `
WITH RECURSIVE nsp AS (
  SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = ANY ($1::text[])
), subjects AS (
  SELECT r.oid, r.rolsuper FROM pg_catalog.pg_roles r
  WHERE r.rolname = ANY ($2::text[])
    OR r.rolname = current_user
    OR r.oid IN (SELECT c.relowner FROM pg_catalog.pg_class c
      WHERE c.relnamespace IN (SELECT oid FROM nsp) AND c.relkind IN ('r', 'p', 'f', 'v', 'm')
        AND NOT ${dependsSql("pg_class", "c.oid", "'e'")})
    OR r.oid IN (SELECT o.proowner FROM pg_catalog.pg_proc o
      WHERE o.pronamespace IN (SELECT oid FROM nsp)
        AND NOT ${dependsSql("pg_proc", "o.oid", "'e'")})
), ${roleReachSql("subjects")}, outside AS (
  SELECT p.oid, p.oid::pg_catalog.regprocedure::text AS name, p.proowner, p.prosecdef,
         coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner)) AS acl
  FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.oid NOT IN (SELECT oid FROM nsp)
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND NOT ${dependsSql("pg_proc", "p.oid", "'e', 'i'")}
), judged AS (
  SELECT f.oid AS function, s.oid AS subject, s.rolsuper,
         s.rolsuper OR EXISTS (${reachingGrantsSql({ acl: "f.acl", privilege: "EXECUTE", role: "s.oid" })}) AS derived,
         coalesce(pg_catalog.has_function_privilege(s.oid, f.oid, 'EXECUTE'), false) AS observed
  FROM outside f CROSS JOIN subjects s
), function_rows AS (
  SELECT DISTINCT 'function' AS kind, f.name AS function, ${roleSql("f.proowner")} AS owner,
    f.prosecdef AS definer, ${roleSql("j.subject")} AS subject,
    CASE
      WHEN j.derived <> j.observed THEN 'underived'
      WHEN j.rolsuper THEN 'superuser'
      WHEN g.grantee = 0 THEN 'public'
      WHEN g.grantee = j.subject AND g.grantee = f.proowner THEN 'owner'
      WHEN g.grantee = j.subject THEN 'grant'
      WHEN g.grantee = b.oid THEN 'pg_database_owner'
      ELSE 'membership'
    END AS source,
    ${roleSql("m.roleid")} AS via,
    ${roleSql("coalesce(m.grantor, g.grantor)")} AS grantor
  FROM judged j
  JOIN outside f ON f.oid = j.function
  JOIN pg_catalog.pg_roles b ON b.rolname = 'pg_database_owner'
  LEFT JOIN LATERAL (${reachingGrantsSql({ acl: "f.acl", privilege: "EXECUTE", role: "j.subject" })}) g
    ON j.derived AND j.observed AND NOT j.rolsuper
  LEFT JOIN reach v ON v.role = j.subject AND v.oid = g.grantee AND g.grantee NOT IN (j.subject, b.oid)
  LEFT JOIN pg_catalog.pg_auth_members m
    ON m.member = j.subject AND m.roleid = v.via AND m.inherit_option
  WHERE j.derived OR j.observed
), range_rows AS (
  SELECT 'range' AS kind, t.oid::pg_catalog.regtype::text AS object, ${roleSql("t.typowner")} AS owner,
         f.name AS function
  FROM pg_catalog.pg_range r JOIN pg_catalog.pg_type t ON t.oid = r.rngtypid
  JOIN outside f ON f.oid IN (r.rngsubdiff, r.rngcanonical)
), operator_rows AS (
  SELECT 'operator' AS kind, o.oid::pg_catalog.regoperator::text AS object, ${roleSql("o.oprowner")} AS owner,
         f.name AS function
  FROM pg_catalog.pg_operator o
  LEFT JOIN pg_catalog.pg_operator c ON c.oid = o.oprcom
  LEFT JOIN pg_catalog.pg_operator n ON n.oid = o.oprnegate
  JOIN outside f ON f.oid IN (o.oprrest, o.oprjoin, o.oprcode, c.oprcode, n.oprcode)
  WHERE o.oprrest <> 0 OR o.oprjoin <> 0
), cast_rows AS (
  SELECT 'cast' AS kind,
         pg_catalog.format('(%s AS %s)', s.oid::pg_catalog.regtype, t.oid::pg_catalog.regtype) AS object,
         ${roleSql("CASE WHEN s.typnamespace = 'pg_catalog'::pg_catalog.regnamespace THEN t.typowner ELSE s.typowner END")} AS owner,
         f.name AS function
  FROM pg_catalog.pg_cast c JOIN outside f ON f.oid = c.castfunc
  JOIN pg_catalog.pg_type s ON s.oid = c.castsource
  JOIN pg_catalog.pg_type t ON t.oid = c.casttarget
)
SELECT x.row FROM (
  SELECT pg_catalog.to_jsonb(q) AS row FROM function_rows q
  UNION ALL SELECT pg_catalog.to_jsonb(q) FROM range_rows q
  UNION ALL SELECT pg_catalog.to_jsonb(q) FROM operator_rows q
  UNION ALL SELECT pg_catalog.to_jsonb(q) FROM cast_rows q
) x
ORDER BY coalesce(x.row->>'object', x.row->>'function') COLLATE "C", x.row::text COLLATE "C"`

/**
 * The census of `EXECUTE`: everything outside the folder that the SQL of the
 * folder could run. `schemas` are the schemas of the boundary; the platform
 * schema is added here. Reads the catalog only; a failed read throws.
 */
export async function foreignExecute(
  tx: ApplyTransaction,
  schemas: readonly string[]
): Promise<ForeignExecuteRow[]> {
  const rows = await inCatalogPath(tx, CENSUS_SQL, [
    [...schemas, PLATFORM_SCHEMA],
    SUBJECT_ROLES,
  ])
  return rows.map((r) => r.row as ForeignExecuteRow)
}

/** Символи, що ділять рядок тексту або ховають його частину. */
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/gu

const escaped = (name: string): string =>
  name.replace(
    CONTROL,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  )

const escapedRow = <T extends ForeignExecuteRow>(row: T): T =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]: [string, unknown]) => [
      key,
      typeof value === "string" ? escaped(value) : value,
    ])
  ) as unknown as T

/** Унікальні рядки `lines`, по одному на рядок тексту. */
const block = (lines: readonly string[]): string =>
  [...new Set(lines)].join("\n")

/** `REVOKE` від власника мовчки не зняв би гранту, виданого іншою роллю. */
const revokeSql = (row: ForeignFunctionRow, grantee: string): string => {
  const revoke = `REVOKE EXECUTE ON ROUTINE ${row.function} FROM ${grantee};`
  return row.grantor === row.owner
    ? revoke
    : `SET ROLE ${row.grantor}; ${revoke} RESET ROLE;`
}

/**
 * One refusal for the whole census, or `undefined` when it is empty. The
 * commands are grouped by the way out; a group with nothing to do is empty.
 */
export function foreignExecuteDiagnostic(
  rows: readonly ForeignExecuteRow[],
  severity: Severity
): EngineDiagnostic | undefined {
  if (rows.length === 0) return undefined
  // Назву вибирає той, хто створив об'єкт: з переносом рядка вона поділила б
  // команду, і окремий її рядок був би чужою командою. Тож назви в тексті
  // екрановано, а команди для такого рядка перепису немає
  const shown = rows.map(escapedRow)
  const ready = rows.filter(
    (r) =>
      !Object.values(r).some((v) => typeof v === "string" && v !== escaped(v))
  )
  // Назви й слова SQL однакові для кожної мови, тож перелік збирається тут
  const objects = new Map<string, Set<string>>()
  for (const r of shown) {
    const [object, reason] =
      r.kind === "function"
        ? [
            `${r.function} OWNER ${r.owner}${r.definer ? " SECURITY DEFINER" : ""}`,
            `${r.subject} (${r.source.toUpperCase()}${r.via === null ? "" : ` ${r.via}`})`,
          ]
        : [`${r.object} OWNER ${r.owner}`, r.function]
    const key = `${r.kind.toUpperCase()} ${object}`
    objects.set(key, (objects.get(key) ?? new Set()).add(reason))
  }
  const of = (source: ExecuteSource, from = ready) =>
    from.filter(
      (r): r is ForeignFunctionRow =>
        r.kind === "function" && r.source === source
    )
  const objectsOf = (kind: ForeignCallRow["kind"], from = ready) =>
    from.flatMap((r) => (r.kind === kind ? [r.object] : []))
  // Функцію самої `pg_database_owner` власник бази має як власник: `REVOKE` у
  // неї забрав би право й замінювати функцію
  const byDatabaseOwner = of("pg_database_owner")
  const owned = (from = ready) => [
    ...of("owner", from),
    ...of("pg_database_owner", from).filter(
      (r) => r.owner === "pg_database_owner"
    ),
  ]
  /** Група рядка друкує команду, а не лише назви. */
  const commanded = (r: ForeignExecuteRow) =>
    r.kind === "function"
      ? r.source !== "superuser" && r.source !== "underived"
      : r.kind !== "range"
  return applyDiagnostic("plan.foreign-function-executable", severity, {
    count: objects.size,
    objects: block(
      [...objects].map(([key, reasons]) => `${key}: ${[...reasons].join(", ")}`)
    ),
    public: block(
      of("public").flatMap((r) => [
        `GRANT EXECUTE ON ROUTINE ${r.function} TO <role of that program>;`,
        revokeSql(r, "PUBLIC"),
      ])
    ),
    grants: block([
      ...of("grant").map((r) => revokeSql(r, r.subject)),
      ...byDatabaseOwner
        .filter((r) => r.owner !== "pg_database_owner")
        .map((r) => revokeSql(r, "pg_database_owner")),
    ]),
    // Повний `REVOKE` відмовив би, коли роль передала членство далі
    memberships: block(
      of("membership").map(
        (r) =>
          `REVOKE INHERIT OPTION FOR ${r.via} FROM ${r.subject} GRANTED BY ${r.grantor};`
      )
    ),
    owners: block(
      owned().map((r) => `ALTER ROUTINE ${r.function} OWNER TO <new owner>;`)
    ),
    definers: block(
      owned(shown)
        .filter((r) => r.definer)
        .map((r) => r.function)
    ),
    superusers: block(of("superuser", shown).map((r) => r.subject)),
    underived: block(of("underived", shown).map((r) => r.function)),
    ranges: block(objectsOf("range", shown)),
    operators: block(
      objectsOf("operator").map(
        (o) => `ALTER OPERATOR ${o} SET (RESTRICT = NONE, JOIN = NONE);`
      )
    ),
    casts: block(objectsOf("cast").map((o) => `DROP CAST ${o};`)),
    manual: block(
      shown
        .filter((r, i) => commanded(r) && !ready.includes(rows[i]!))
        .map((r) => (r.kind === "function" ? r.function : r.object))
    ),
  })
}
