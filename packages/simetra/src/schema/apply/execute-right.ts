/**
 * Дієве право виклику — одне виведення з рядків каталогу для фактів
 * `introspect` (designer) і перепису `EXECUTE` (спека
 * `docs/superpowers/specs/2026-12-25-sql-origin-design.md` §5.1): друга копія
 * розійшлася б із першою мовчки. `has_*_privilege` тут немає навмисно: вони
 * читають кеш каталогу, свіжіший за знімок, і кожен споживач звіряє з ними сам.
 */

/**
 * CTE `reach(role, oid, via)` для `WITH RECURSIVE`: ролі, чиї права роль має
 * без `SET ROLE`; `via` — перше членство на шляху, `NULL` для самої ролі.
 * `roles` — CTE з колонкою `oid`. Членства власника бази в
 * `pg_database_owner` у `pg_auth_members` немає, хоч Postgres його рахує на
 * кожному кроці шляху, тож ребро додано тут.
 */
export const roleReachSql = (
  roles: string
): string => `reach(role, oid, via) AS (
  SELECT r.oid, r.oid, NULL::pg_catalog.oid FROM ${roles} r WHERE r.oid IS NOT NULL
  UNION
  SELECT reach.role, m.roleid, coalesce(reach.via, m.roleid)
  FROM reach JOIN (
    SELECT a.member, a.roleid FROM pg_catalog.pg_auth_members a WHERE a.inherit_option
    UNION ALL
    SELECT d.datdba, o.oid FROM pg_catalog.pg_database d, pg_catalog.pg_roles o
    WHERE d.datname = pg_catalog.current_database() AND o.rolname = 'pg_database_owner'
  ) m ON m.member = reach.oid
)`

/**
 * Записи `acl`, які дають ролі `role` привілей: через `PUBLIC` або одержувача
 * з `reach`. Суперкористувача тут немає: він має право без запису.
 */
export const reachingGrantsSql = (o: {
  acl: string
  privilege: "EXECUTE" | "USAGE"
  role: string
}): string => `SELECT a.grantee, a.grantor FROM pg_catalog.aclexplode(${o.acl}) a
    WHERE a.privilege_type = '${o.privilege}'
      AND (a.grantee = 0 OR a.grantee IN (SELECT oid FROM reach WHERE reach.role = ${o.role}))`
