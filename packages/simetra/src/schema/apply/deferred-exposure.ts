import {
  catalogSignatureKey,
  deferredExposure,
  loadPlpgsqlParser,
  type CompiledModel,
  type DeferredDependent,
  type DeferredObject,
  type DeferredReader,
  type SqlParser,
} from "simetra/compiler"
import { PLATFORM_ROLES, quoteIdent } from "simetra/model"
import type { EngineDiagnostic } from "../engine"
import type { DeferredTableColumn } from "./deferred"
import { applyDiagnostic } from "./diagnostic"
import { inCatalogPath, type ObjectRights } from "./fingerprint"
import type { ApplyTransaction } from "./port"

/**
 * Подання чи функція зі стандартним тілом, які Postgres прив'язав до
 * відкладеної колонки. Самого цього не досить: ціле значення рядка ребра на
 * колонку не дає, тож тексти судить компілятор.
 */
const DEPENDENTS_SQL = `
  select distinct x.space, x.schema, x.name, x.signature, t.relname::text as "table", a.attname::text as "column"
  from json_to_recordset($1::json) as held(schema text, name text, col text)
  join pg_namespace s on s.nspname = held.schema
  join pg_class t on t.relnamespace = s.oid and t.relname = held.name
  join pg_attribute a on a.attrelid = t.oid and a.attname = held.col
  join pg_depend d on d.refclassid = 'pg_class'::regclass and d.refobjid = t.oid and d.refobjsubid = a.attnum
  join lateral (
    select 'relation' as space, vn.nspname::text as schema, v.relname::text as name, null::text as signature
    from pg_rewrite r join pg_class v on v.oid = r.ev_class join pg_namespace vn on vn.oid = v.relnamespace
    where d.classid = 'pg_rewrite'::regclass and r.oid = d.objid
    union all
    select 'function', fn.nspname::text, f.proname::text, f.oid::regprocedure::text
    from pg_proc f join pg_namespace fn on fn.oid = f.pronamespace
    where d.classid = 'pg_proc'::regclass and f.oid = d.objid
  ) x on true`

/** Рядок каталогу: підпис — `regprocedure`, у подання його немає. */
export type DeferredDependentRow = Omit<DeferredDependent, "key"> & {
  signature: string | null
}

/** Хто в бажаній тіні прив'язаний до відкладених колонок; без них — без запиту. */
export async function readDeferredDependents(
  tx: ApplyTransaction,
  deferred: readonly DeferredTableColumn[]
): Promise<DeferredDependentRow[]> {
  if (deferred.length === 0) return []
  const rows = await inCatalogPath(tx, DEPENDENTS_SQL, [
    JSON.stringify(
      deferred.map((d) => ({
        schema: d.schema,
        name: d.table,
        col: d.column.name,
      }))
    ),
  ])
  return rows as unknown as DeferredDependentRow[]
}

const CLOSED_ROLES: ReadonlySet<string> = new Set([
  "=owner",
  ...Object.values(PLATFORM_ROLES).map(quoteIdent),
])

/**
 * Отримувачі `EXECUTE` чи `SELECT`, зокрема на колонку подання, крім власника й
 * ролей платформи; членства в ролях не рахуємо. Право функції — за її підписом.
 * Підпис, якого серед прав немає (тип розширення база пише зі схемою, а файл може
 * й без неї), до одного перевантаження не зводиться: тоді — отримувачі всіх із
 * цим ім'ям, а коли немає й імені, об'єкт відкритий. Зайва відмова безпечна,
 * пропуск — ні.
 */
export function readersOf(
  { objects, rights }: ObjectRights,
  parse: SqlParser
): (object: DeferredObject) => string[] {
  const key = (...parts: (string | null | undefined)[]) => JSON.stringify(parts)
  const granted = new Map<string, string[]>()
  for (const r of rights)
    if (r.privilege === "EXECUTE" || r.privilege === "SELECT")
      granted.set(key(r.kind, r.ident), [
        ...(granted.get(key(r.kind, r.ident)) ?? []),
        r.grantee,
      ])
  const bySignature = new Map<string, Set<string>>()
  const byName = new Map<string, Set<string>>()
  for (const o of objects) {
    if (o.kind !== "function" && o.kind !== "relation" && o.kind !== "column")
      continue
    const roles = (granted.get(key(o.kind, o.ident)) ?? [])
      .filter((role) => !CLOSED_ROLES.has(role))
      .map((role) => (role === "public" ? "PUBLIC" : role))
    const add = (to: Map<string, Set<string>>, at: string) =>
      to.set(at, new Set([...(to.get(at) ?? []), ...roles]))
    add(
      byName,
      key(o.kind === "function" ? "function" : "relation", o.schema, o.name)
    )
    const signature =
      o.kind === "function" ? catalogSignatureKey(o.ident, parse) : undefined
    if (signature !== undefined) add(bySignature, signature)
  }
  return (object) => [
    ...((object.space === "function"
      ? bySignature.get(object.key)
      : undefined) ??
      byName.get(key(object.space, object.schema, object.name)) ?? [
        "an unknown role",
      ]),
  ]
}

const WHAT = {
  row: "whole row",
  column: "old column",
  unproven: "not proven",
} as const
const places = (r: DeferredReader): string =>
  r.places.map((x) => `${x.file}:${x.line} ${WHAT[x.what]}`).join(", ")
const columns = (readers: readonly DeferredReader[]): string =>
  [
    ...new Set(
      readers.flatMap((r) => r.tables.map((t) => `${t.table}: ${t.columns}`))
    ),
  ].join("\n")

/**
 * Суд відкладених колонок на кожному плані, доки вони є (спека промоції §6):
 * відмова на кожен об'єкт, крізь який їх прочитала б роль поза платформою, і
 * одне попередження про решту.
 */
export async function deferredExposureDiagnostics(p: {
  model: CompiledModel
  deferred: readonly DeferredTableColumn[]
  rights: ObjectRights
  dependents: readonly DeferredDependentRow[]
  parse: SqlParser
}): Promise<EngineDiagnostic[]> {
  if (p.deferred.length === 0) return []
  const tables = new Map<
    string,
    { schema: string; table: string; columns: string[] }
  >()
  for (const { schema, table, column } of p.deferred) {
    const at = JSON.stringify([schema, table])
    const held = tables.get(at) ?? { schema, table, columns: [] }
    held.columns.push(column.name)
    tables.set(at, held)
  }
  const { exposed, others } = deferredExposure({
    model: p.model,
    deferred: [...tables.values()],
    readers: readersOf(p.rights, p.parse),
    dependents: p.dependents.map(({ signature, ...d }) => {
      const key =
        signature === null ? undefined : catalogSignatureKey(signature, p.parse)
      return { ...d, ...(key === undefined ? {} : { key }) }
    }),
    parse: p.parse,
    plpgsql: await loadPlpgsqlParser(),
  })
  return [
    ...exposed.map((e) =>
      applyDiagnostic("plan.deferred-exposed", "error", {
        object: e.object,
        file: e.file,
        line: e.line,
        roles: e.roles.join(", "),
        places: e.reached
          .map((r) => `${r.path.join(" -> ")}: ${places(r)}`)
          .join("\n"),
        columns: columns(e.reached),
      })
    ),
    ...(others.length === 0
      ? []
      : [
          applyDiagnostic("plan.deferred-read", "warning", {
            count: others.length,
            places: others.map((r) => `${r.object}: ${places(r)}`).join("\n"),
            columns: columns(others),
          }),
        ]),
  ]
}
