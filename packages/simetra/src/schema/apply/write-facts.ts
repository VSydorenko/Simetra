/**
 * Факти й відмови запису значень у таблиці цілі — спільні для заповнення
 * перед `SET NOT NULL` і кроків даних. Окремий модуль без `group-*` і
 * `backfill`: його бере й звичайне заповнення, інакше був би цикл імпортів.
 */

import { quoteIdent } from "simetra/model"
import type { DataTable } from "./steps"
import type { RuleCode, DiagnosticParams } from "simetra/compiler"
import { applyDiagnostic } from "./diagnostic"
import type { EngineDiagnostic } from "../engine"
import type { ApplyTransaction } from "./port"
import { tableKey } from "./table-key"

/** Запис промоції й файл, які називають відмови. */
export interface DataOrigin {
  objectId: string
  file: string
}

export const qualified = (schema: string, name: string): string =>
  `${quoteIdent(schema)}.${quoteIdent(name)}`

/**
 * Вимкнення (`on = false`) чи повернення тригерів таблиці в нових іменах,
 * поштучно: `ENABLE TRIGGER` дав би завжди ввімкненому тригеру режим `O`.
 */
export function triggerSql(
  t: Pick<DataTable, "after" | "triggers">,
  on: boolean
): string[] {
  const table = qualified(t.after.schema, t.after.table)
  return t.triggers.map(
    (g) =>
      `ALTER TABLE ${table} ${
        !on ? "DISABLE" : g.enabled === "A" ? "ENABLE ALWAYS" : "ENABLE"
      } TRIGGER ${quoteIdent(g.name)}`
  )
}

export const error = (code: RuleCode, params: DiagnosticParams) =>
  applyDiagnostic(code, "error", params)

/**
 * Хто пише в таблицю цілі (спека промоції §4): крок даних запису промоції
 * чи заповнення перед `SET NOT NULL` (платформна спека §6.6). Передумови й
 * коди відмов у них спільні, а відмова називає свій запис.
 */
export type DataWriter = DataOrigin | "backfill"

/** Параметри, якими відмова називає запис. */
const writerParams = (writer: DataWriter): DiagnosticParams =>
  writer === "backfill"
    ? { write: "backfill" }
    : { objectId: writer.objectId, file: writer.file }

export const unsupported = (
  writer: DataWriter,
  reason: string,
  extra: DiagnosticParams
): EngineDiagnostic =>
  error("plan.promotion-unsupported", {
    ...writerParams(writer),
    reason,
    ...extra,
  })

/**
 * Таблиця запису для спільних фактів (спека промоції §4): вихідне ім'я, id,
 * яким відмова таблиці називає запис, і колонки запису. `column` — ім'я,
 * яке показує відмова; `source` — вихідне ім'я колонки, на яку дивиться
 * вхідний FK (немає — FK не питається).
 */
export interface WriteTable {
  before: { schema: string; table: string }
  step: string
  columns: { step: string; column: string; source?: string }[]
}

/**
 * Факти цілі, спільні для кроків даних промоції й заповнення перед
 * `SET NOT NULL` (спека промоції §4), прочитані в `READ ONLY`. Ключі мап —
 * `tableKey` вихідного імені; `cascading` — id кроків, на колонку яких
 * посилається вхідний FK з `ON UPDATE CASCADE | SET NULL | SET DEFAULT`.
 */
export interface WriteFacts {
  triggers: Map<string, DataTable["triggers"]>
  inherited: string[]
  /** Таблиці з правилом перезапису `UPDATE` (спека промоції §4). */
  ruled: string[]
  tempPrivilege: boolean
  replicationRole: string
  cascading: string[]
}

export const byCodeUnit = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0

const TRIGGERS_SQL = `
select t.tgname::text as name, t.tgenabled::text as enabled
from pg_catalog.pg_trigger t
join pg_catalog.pg_class c on c.oid = t.tgrelid
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where n.nspname = $1 and c.relname = $2
  and not t.tgisinternal and t.tgenabled in ('O', 'A')
`

/**
 * Тригери користувача таблиці, які запис вимикає: не внутрішні (FK
 * працюють) і ввімкнені (`O`) чи завжди ввімкнені (`A`); за іменем у
 * порядку кодових одиниць. Той самий запит раннер звіряє перед вимкненням.
 */
export async function readUserTriggers(
  tx: ApplyTransaction,
  table: { schema: string; table: string }
): Promise<DataTable["triggers"]> {
  const rows = await tx.query<{ name: string; enabled: "O" | "A" }>(
    TRIGGERS_SQL,
    [table.schema, table.table]
  )
  return rows
    .map((r) => ({ name: r.name, enabled: r.enabled }))
    .sort((a, b) => byCodeUnit(a.name, b.name))
}

const INHERITED_SQL = `
select x.schema, x.name,
  pg_catalog.format('%s.%s', pg_catalog.quote_ident(hn.nspname), pg_catalog.quote_ident(hc.relname)) as child,
  hc.oid is not null as "hasChild"
from pg_catalog.json_to_recordset($1::pg_catalog.json) as x(schema text, name text)
join pg_catalog.pg_namespace n on n.nspname = x.schema
join pg_catalog.pg_class c on c.relnamespace = n.oid and c.relname = x.name
left join pg_catalog.pg_inherits h on h.inhparent = c.oid
left join pg_catalog.pg_class hc on hc.oid = h.inhrelid
left join pg_catalog.pg_namespace hn on hn.oid = hc.relnamespace
where c.relkind = 'p' or h.inhrelid is not null
`

/**
 * Таблиці з нащадками за успадкуванням чи партиціями й самі нащадки, у будь-якій
 * схемі; партиціонована без партицій — порожній перелік. Ключ — `tableKey`.
 * Один читач для кроків даних, заповнення й промоції.
 */
export async function readDescendants(
  tx: ApplyTransaction,
  tables: readonly { schema: string; name: string }[]
): Promise<Map<string, string[]>> {
  const rows = await tx.query<{
    schema: string
    name: string
    child: string
    hasChild: boolean
  }>(INHERITED_SQL, [
    JSON.stringify(tables.map((t) => ({ schema: t.schema, name: t.name }))),
  ])
  const found = new Map<string, string[]>()
  for (const row of rows) {
    const key = tableKey(row.schema, row.name)
    found.set(key, [
      ...(found.get(key) ?? []),
      ...(row.hasChild ? [row.child] : []),
    ])
  }
  for (const children of found.values()) children.sort(byCodeUnit)
  return found
}

// Будь-яке правило `UPDATE` — і `ALSO`, і `INSTEAD`: запис мусить бути саме
// тим `UPDATE`, чий лічильник звіряється з обчисленим (спека промоції §4)
const RULED_SQL = `
select x.schema, x.name
from pg_catalog.json_to_recordset($1::pg_catalog.json) as x(schema text, name text)
join pg_catalog.pg_namespace n on n.nspname = x.schema
join pg_catalog.pg_class c on c.relnamespace = n.oid and c.relname = x.name
where exists (
  select 1 from pg_catalog.pg_rewrite r where r.ev_class = c.oid and r.ev_type = '2')
`

const CASCADING_SQL = `
select distinct x.step
from pg_catalog.json_to_recordset($1::pg_catalog.json)
  as x(step text, schema text, "table" text, "column" text)
join pg_catalog.pg_namespace n on n.nspname = x.schema
join pg_catalog.pg_class c on c.relnamespace = n.oid and c.relname = x."table"
join pg_catalog.pg_attribute a
  on a.attrelid = c.oid and a.attname = x."column" and not a.attisdropped
join pg_catalog.pg_constraint k
  on k.contype = 'f' and k.confrelid = c.oid and a.attnum = any (k.confkey)
 and k.confupdtype in ('c', 'n', 'd')
`

const SESSION_SQL = `
select pg_catalog.has_database_privilege(pg_catalog.current_database(), 'TEMP') as temp,
  pg_catalog.current_setting('session_replication_role') as role
`

/** Чи має роль право `TEMP` і режим реплікації сесії: їх просить запис значень. */
export async function readWriteSession(
  tx: ApplyTransaction
): Promise<{ temp: boolean; role: string }> {
  const [session] = await tx.query<{ temp: boolean; role: string }>(SESSION_SQL)
  if (session === undefined)
    throw new Error("the session facts returned no row")
  return session
}

/**
 * Спільні факти запису (спека промоції §4); викликач відкриває транзакцію
 * `READ ONLY` на цілі. Нова передумова, додана тут, діє для обох записів.
 */
export async function readWriteFacts(
  tx: ApplyTransaction,
  tables: readonly WriteTable[]
): Promise<WriteFacts> {
  const triggers = new Map<string, DataTable["triggers"]>()
  for (const t of tables)
    triggers.set(
      tableKey(t.before.schema, t.before.table),
      await readUserTriggers(tx, t.before)
    )

  const names = JSON.stringify(
    tables.map((t) => ({ schema: t.before.schema, name: t.before.table }))
  )
  const tablesOf = async (sql: string): Promise<string[]> =>
    (await tx.query<{ schema: string; name: string }>(sql, [names]))
      .map((r) => tableKey(r.schema, r.name))
      .sort(byCodeUnit)
  const inherited = [
    ...(
      await readDescendants(
        tx,
        tables.map((t) => ({ schema: t.before.schema, name: t.before.table }))
      )
    ).keys(),
  ].sort(byCodeUnit)
  const ruled = await tablesOf(RULED_SQL)

  const targets = tables.flatMap((t) =>
    t.columns.flatMap((c) =>
      c.source === undefined
        ? []
        : [
            {
              step: c.step,
              schema: t.before.schema,
              table: t.before.table,
              column: c.source,
            },
          ]
    )
  )
  const cascading =
    targets.length === 0
      ? []
      : (
          await tx.query<{ step: string }>(CASCADING_SQL, [
            JSON.stringify(targets),
          ])
        )
          .map((r) => r.step)
          .sort(byCodeUnit)

  const session = await readWriteSession(tx)
  return {
    triggers,
    inherited,
    ruled,
    tempPrivilege: session.temp,
    replicationRole: session.role,
    cascading,
  }
}

/** Таблиці з нащадками, партиціоновані чи з правилом `UPDATE`. */
export const refusedTables = (facts: WriteFacts): Set<string> =>
  new Set([...facts.inherited, ...facts.ruled])

/**
 * Відмови зі спільних фактів запису (спека промоції §4): таблиця з
 * нащадками, партиціонована чи з правилом `UPDATE`, вхідний FK з каскадом
 * оновлення на колонку запису й `session_replication_role` не `origin`.
 * Обидва записи відмовляють тут тими самими кодами.
 */
export function writeFactRefusals(
  tables: readonly WriteTable[],
  facts: WriteFacts,
  writer: DataWriter
): EngineDiagnostic[] {
  if (tables.length === 0) return []
  const out: EngineDiagnostic[] = []
  const inherited = new Set(facts.inherited)
  const refused = refusedTables(facts)
  const cascading = new Set(facts.cascading)
  for (const t of tables) {
    const table = qualified(t.before.schema, t.before.table)
    const key = tableKey(t.before.schema, t.before.table)
    if (refused.has(key)) {
      out.push(
        unsupported(writer, "dataStepTable", {
          step: t.step,
          table,
          ...(inherited.has(key) ? {} : { detail: "rule" }),
        })
      )
      continue
    }
    for (const c of t.columns)
      if (cascading.has(c.step))
        out.push(
          unsupported(writer, "dataStepReferenced", {
            step: c.step,
            table,
            column: quoteIdent(c.column),
          })
        )
  }
  if (facts.replicationRole !== "origin")
    out.push(
      error("plan.replication-role", {
        value: facts.replicationRole,
        ...(writer === "backfill" ? { write: "backfill" } : {}),
      })
    )
  return out
}

/** Функція виразу питається як функція каталогу: голе ім'я чи `pg_catalog`. */
export const isCatalog = (schema: string | undefined): boolean =>
  schema === undefined || schema === "pg_catalog"

export const functionName = (f: { schema?: string; name: string }): string =>
  f.schema === undefined ? quoteIdent(f.name) : qualified(f.schema, f.name)
