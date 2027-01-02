import { byteOffsets, type SqlParser, reparsedPrint } from "simetra/compiler"
import { quoteIdent, type CatalogModel } from "simetra/model"
import type { DbConnection } from "../engine"
import {
  columnFactKey,
  qualified,
  type ColumnTakers,
  type GroupMove,
  type GroupTable,
  type LiveColumns,
} from "./group-move"
import { readGroupRules, type GroupRule } from "./group-rules-facts"
import { ApplyDbError, type ApplyDatabase, type ApplyTransaction } from "./port"
import { isRetryable } from "./retry"
import { DATA_SETTINGS, withLocalSettings } from "./settings"
import { tableKey } from "./table-key"
import { ordered, temporaryNames } from "./group-names"

/**
 * Повтор старих правил групи (спека промоції §8.1): визначення дослівно стає на
 * порожню таблицю зі старими назвами й новими типами, далі колонки й таблиці
 * дістають нові назви. Форму, яку після того друкує Postgres, порівнює з
 * бажаною суд правил; тут лише факти.
 */

/** Що повторено, у старих назвах. */
export type ReplayedRule =
  | {
      kind: "constraint" | "index" | "trigger"
      schema: string
      table: string
      name: string
    }
  /** `CHECK` однієї ланки домену колонки. */
  | {
      kind: "domain"
      schema: string
      table: string
      column: string
      domain: { schema: string; name: string }
      name: string
    }

/** Форма в нових назвах або SQLSTATE, коли визначення не стало. */
export type ReplayOutcome =
  /** Правило домену — `CHECK` колонки; ім'я об'єкта — старе. */
  | { status: "object"; object: EquivalenceObject }
  /** `pg_get_triggerdef`. */
  | { status: "trigger"; definition: string }
  | { status: "failed"; sqlstate: string }

export interface RuleReplay {
  rule: ReplayedRule
  /**
   * Варіант `k` бере з кожної старої колонки `bare[k]` її `ColumnTakers`, а де
   * такої немає — `bare[0]`. Колонка, якої ніхто не бере, має старий базовий
   * тип і назву відкладеної.
   */
  variants: ReplayOutcome[]
}

export interface ReplayInput {
  move: GroupMove
  /** `readGroupRules` і `readLiveColumns` живої цілі. */
  rules: readonly GroupRule[]
  columns: LiveColumns
  /** `columnTakers` того самого переходу. */
  takers: ReadonlyMap<string, ColumnTakers>
  /** Бажаний каталог: типи й порядок сортування нових колонок. */
  desired: Pick<CatalogModel, "tables">
  parse: SqlParser
}

/** Форма таблиць групи на бажаній тіні — те, з чим порівнюють повтор. */
export interface DesiredRules {
  rules: GroupRule[]
  objects: EquivalenceObject[]
}

export const readDesiredRules = (
  tx: ApplyTransaction,
  move: GroupMove
): Promise<DesiredRules> =>
  withLocalSettings(tx, DATA_SETTINGS, async () => {
    const tables = newNames(move)
    return {
      rules: await readGroupRules(tx, tables),
      objects: await readEquivalenceObjects(tx, tables),
    }
  })

const newNames = (move: GroupMove) =>
  move.tables.map((t) => ({ schema: t.schema, name: t.to }))

/** Одне визначення, готове стати на порожню таблицю. */
interface Definition {
  rule: ReplayedRule
  table: GroupTable
  /** Ім'я об'єкта на копії. */
  name: string
  /** Чи займає ім'я серед відношень схеми: індекс або його обмеження. */
  relation: boolean
  sql: string
}

/**
 * Повтор на копії цілі до кроків групи: кожен варіант — у власній транзакції з
 * відкотом, тож копія лишається такою, якою була.
 */
export async function replayGroupRules(
  scratch: ApplyDatabase,
  clone: DbConnection,
  p: ReplayInput
): Promise<RuleReplay[]> {
  const definitions = definitionsOf(p)
  if (definitions.length === 0) return []
  const variants: ReplayOutcome[][] = []
  const count = Math.max(1, ...[...p.takers.values()].map((t) => t.bare.length))
  for (let k = 0; k < count; k++)
    variants.push(
      await scratch.transaction(clone, "rollback", (tx) =>
        withLocalSettings(tx, DATA_SETTINGS, () =>
          replayVariant(tx, p, definitions, k)
        )
      )
    )
  return definitions.map((d, i) => ({
    rule: d.rule,
    variants: variants.map((v) => v[i]!),
  }))
}

const byCodeUnit = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0

/**
 * Обмеження, унікальні індекси й тригери, далі `CHECK` доменів. Зовнішні ключі,
 * первинний ключ і властивості колонок судяться за фактами, а неунікальний
 * індекс правилом не є.
 */
function definitionsOf(p: ReplayInput): Definition[] {
  const tables = new Map(
    p.move.tables.map((t) => [tableKey(t.schema, t.from), t])
  )
  const out: Definition[] = []
  for (const r of p.rules) {
    const table = tables.get(tableKey(r.schema, r.table))
    if (table === undefined) continue
    const { kind, schema, name } = r
    if (kind === "constraint")
      out.push({
        rule: { kind, schema, table: r.table, name },
        table,
        name,
        relation: r.facts.type !== "c",
        sql: constraintSql(table, name, r.facts.definition),
      })
    else if (kind === "trigger" || (kind === "index" && r.facts.unique))
      out.push({
        rule: { kind, schema, table: r.table, name },
        table,
        name,
        relation: kind === "index",
        sql: r.facts.definition,
      })
  }
  // Ім'я `CHECK` домену своє, а на таблиці могло б збігтися з її власним
  const temporary = temporaryNames(new Set(p.rules.map((r) => r.name)))
  for (const table of p.move.tables)
    for (const { from: column } of [...table.kept, ...table.deferred])
      for (const link of columnOf(p, table, column).domains ?? [])
        for (const check of link.checks) {
          const name = temporary()
          out.push({
            rule: {
              kind: "domain",
              schema: table.schema,
              table: table.from,
              column,
              domain: { schema: link.schema, name: link.name },
              name: check.name,
            },
            table,
            name,
            relation: false,
            sql: constraintSql(
              table,
              name,
              domainCheckOfColumn(check.definition, column, p.parse)
            ),
          })
        }
  const order = ({ rule: r }: Definition) =>
    JSON.stringify([r.kind, r.schema, r.table, r.name])
  // Сортування стійке: ланки однієї колонки лишаються від зовнішньої
  return out.sort((a, b) => byCodeUnit(order(a), order(b)))
}

function columnOf(p: ReplayInput, t: GroupTable, column: string) {
  const fact = p.columns.get(columnFactKey(t.schema, t.from, column))
  // Факти прочитано для кожної колонки групи: відсутня — зламаний конвеєр
  if (fact === undefined)
    throw new Error(`rule replay: no live column ${t.from}.${column}`)
  return fact
}

/**
 * `NOT VALID` — частина тексту, а не умови правила: нові записи таке обмеження
 * тримає, а бажане завжди перевірене.
 */
const constraintSql = (t: GroupTable, name: string, definition: string) =>
  `ALTER TABLE ${qualified(t.schema, t.from)} ADD CONSTRAINT ${quoteIdent(name)} ${definition.replace(/ NOT VALID$/, "")}`

/**
 * `CHECK` домену як `CHECK` колонки. Місце `VALUE` каже дерево: те саме слово
 * може стояти в літералі.
 */
function domainCheckOfColumn(
  definition: string,
  column: string,
  parse: SqlParser
): string {
  const head = "ALTER TABLE t ADD CONSTRAINT c "
  const parsed = parse(head + definition)
  if (!parsed.ok)
    throw new Error(`domain check cannot be parsed: ${definition}`)
  const bytes: number[] = []
  const walk = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return
    if ("ColumnRef" in node) {
      const { location } = node.ColumnRef as { location?: number }
      // Інших колонок `CHECK` домену не має
      if (location === undefined)
        throw new Error(`domain check has no column position: ${definition}`)
      bytes.push(location)
      return
    }
    for (const value of Object.values(node)) walk(value)
  }
  walk(parsed.statements[0]?.stmt)
  const toIndex = byteOffsets(head + definition)
  let out = ""
  let from = head.length
  for (const at of bytes.map(toIndex).sort((a, b) => a - b)) {
    out += (head + definition).slice(from, at) + quoteIdent(column)
    from = at + "VALUE".length
  }
  return out + (head + definition).slice(from)
}

/** Колонка порожньої таблиці одного варіанта. */
interface ReplayColumn {
  from: string
  to: string
  type: string
  collation?: { schema?: string; name: string }
}

function columnsOf(
  p: ReplayInput,
  t: GroupTable,
  variant: number
): ReplayColumn[] {
  const now = p.desired.tables.find(
    (d) => d.schema === t.schema && d.name === t.to
  )
  const deferred = new Map(t.deferred.map((c) => [c.from, c]))
  return [...t.kept, ...t.deferred].map(({ from }) => {
    const bare = p.takers.get(columnFactKey(t.schema, t.from, from))?.bare ?? []
    const to = bare[variant] ?? bare[0]
    if (to !== undefined) {
      const column = now?.columns.find((c) => c.name === to)
      if (column === undefined)
        throw new Error(`rule replay: no desired column ${t.to}.${to}`)
      return {
        from,
        to,
        type: column.type,
        ...(column.collation === undefined
          ? {}
          : { collation: column.collation }),
      }
    }
    const old = deferred.get(from)!
    const { collation } = columnOf(p, t, from)
    return {
      from,
      to: old.to,
      type: old.type,
      ...(collation === undefined ? {} : { collation }),
    }
  })
}

async function replayVariant(
  tx: ApplyTransaction,
  p: ReplayInput,
  definitions: readonly Definition[],
  variant: number
): Promise<ReplayOutcome[]> {
  const { tables } = p.move
  // Спершу зняти й створити всі: визначення однієї таблиці може називати тип
  // рядка іншої, а ім'я індексу — стояти в її старій таблиці
  for (const t of tables)
    await tx.query(`DROP TABLE ${qualified(t.schema, t.from)} CASCADE`)
  for (const t of tables)
    await tx.query(`CREATE TABLE ${qualified(t.schema, t.from)} ()`)
  const columns = new Map(tables.map((t) => [t, columnsOf(p, t, variant)]))
  for (const [t, own] of columns)
    await tx.query(
      `ALTER TABLE ${qualified(t.schema, t.from)} ${own
        .map(
          (c) =>
            `ADD COLUMN ${quoteIdent(c.from)} ${c.type}${c.collation === undefined ? "" : ` COLLATE ${qualified(c.collation.schema ?? "pg_catalog", c.collation.name)}`}`
        )
        .join(", ")}`
    )

  const failures: (string | undefined)[] = []
  for (const d of definitions) failures.push(await refusal(tx, d.sql))

  for (const [t, own] of columns)
    for (const r of ordered(
      own,
      temporaryNames(new Set(own.flatMap((c) => [c.from, c.to])))
    ))
      await tx.query(
        `ALTER TABLE ${qualified(t.schema, t.from)} RENAME COLUMN ${quoteIdent(r.from)} TO ${quoteIdent(r.to)}`
      )
  const asides = await renameTables(
    tx,
    tables,
    definitions.filter((_, i) => failures[i] === undefined)
  )

  const objects = new Map(
    (await readEquivalenceObjects(tx, newNames(p.move))).map((o) => [
      JSON.stringify([o.kind, o.schema, o.table, o.name]),
      o,
    ])
  )
  const triggers = new Map(
    (await readGroupRules(tx, newNames(p.move))).flatMap((r) =>
      r.kind === "trigger"
        ? [[JSON.stringify([r.schema, r.table, r.name]), r.facts] as const]
        : []
    )
  )
  return definitions.map((d, i): ReplayOutcome => {
    const sqlstate = failures[i]
    if (sqlstate !== undefined) return { status: "failed", sqlstate }
    const { schema, to } = d.table
    const name = asides.get(d) ?? d.name
    if (d.rule.kind === "trigger") {
      const trigger = triggers.get(JSON.stringify([schema, to, name]))
      if (trigger !== undefined)
        return { status: "trigger", definition: trigger.definition }
    } else {
      const kind = d.rule.kind === "index" ? "index" : "constraint"
      const object = objects.get(JSON.stringify([kind, schema, to, name]))
      if (object !== undefined)
        return { status: "object", object: { ...object, name: d.rule.name } }
    }
    throw new Error(`rule replay: ${d.sql} left no object`)
  })
}

/** Збій середовища, а не відповідь про визначення: його не вгадують. */
const isOperational = (error: ApplyDbError): boolean =>
  isRetryable(error) || /^(53|57|58|XX)/.test(error.sqlstate ?? "XX")

/**
 * SQLSTATE визначення, яке не стало. Точка збереження — на кожне окремо: одна на
 * всі забрала б і ті, що стали.
 */
async function refusal(
  tx: ApplyTransaction,
  sql: string
): Promise<string | undefined> {
  await tx.query("SAVEPOINT simetra_rule")
  try {
    await tx.query(sql)
  } catch (error) {
    if (!(error instanceof ApplyDbError) || isOperational(error)) throw error
    await tx.query("ROLLBACK TO SAVEPOINT simetra_rule")
    await tx.query("RELEASE SAVEPOINT simetra_rule")
    return error.sqlstate
  }
  await tx.query("RELEASE SAVEPOINT simetra_rule")
  return undefined
}

/**
 * Нові назви таблиць: їх друкує визначення тригера. Індекс повтору, що тримає
 * таку назву, відходить на тимчасову; повертає ці назви.
 */
async function renameTables(
  tx: ApplyTransaction,
  tables: readonly GroupTable[],
  standing: readonly Definition[]
): Promise<Map<Definition, string>> {
  const asides = new Map<Definition, string>()
  for (const schema of new Set(tables.map((t) => t.schema))) {
    const own = tables.filter((t) => t.schema === schema)
    const held = standing.filter((d) => d.relation && d.table.schema === schema)
    // Перейменування індексу перейменовує й обмеження, тож зайняті й назви `CHECK`
    const temporary = temporaryNames(
      new Set([
        ...own.flatMap((t) => [t.from, t.to]),
        ...standing.map((d) => d.name),
      ])
    )
    for (const d of held) {
      if (!own.some((t) => t.to === d.name)) continue
      const aside = temporary()
      await tx.query(
        `ALTER INDEX ${qualified(schema, d.name)} RENAME TO ${quoteIdent(aside)}`
      )
      asides.set(d, aside)
    }
    for (const r of ordered(own, temporary))
      await tx.query(
        `ALTER TABLE ${qualified(schema, r.from)} RENAME TO ${quoteIdent(r.to)}`
      )
  }
  return asides
}

/**
 * Обмеження, окремий індекс чи послідовність таблиці одиниці з канонічною
 * формою без імені (спека промоції §5). Об'єкти копії й тіні з рівним
 * ключем еквівалентні: ім'я тіні копія отримує перейменуванням, а не
 * DROP+CREATE двигуна.
 */
export interface EquivalenceObject {
  kind: "constraint" | "index" | "sequence"
  schema: string
  /** Таблиця об'єкта; для послідовності — таблиця колонки-власника. */
  table: string
  name: string
  /**
   * `JSON.stringify` частин форми без імені. Обмеження — `[contype,
   * pg_get_constraintdef]`; індекс — частини, з яких складено визначення;
   * послідовність — `[колонка-власник, чи DEFAULT колонки вживає саме її]`.
   */
  key: string
  /** `indisvalid && indisready` / `convalidated`; послідовність — завжди. */
  valid: boolean
}

/**
 * Ключі одним запитом. Окремий індекс — не носій обмеження: носій іде разом
 * зі своїм обмеженням, а унікальне обмеження й унікальний індекс — різні
 * види ключа. `pg_get_indexdef(oid)` цілком містить ім'я, тож ключ індексу
 * складено з частин; `indnkeyatts` розрізняє `UNIQUE (a) INCLUDE (b)` і
 * `UNIQUE (a, b)`. `pg_get_indexdef(oid, k, …)` для ключової колонки не
 * містить класу операторів, а `(a text_pattern_ops)` і `(a)` — різні індекси,
 * тож класи (`indclass`) — окремою частиною, і так само параметри класу
 * (`attoptions` ключових колонок індексу, PG13+: `tsvector_ops (siglen = 32)`
 * і `(siglen = 64)` — різні індекси). Класи й колляції — іменами: копія
 * й тінь — різні бази, OID користувацьких об'єктів у них різні. Ім'я класу
 * не каже, чи він типовий для типу колонки, а форма `covered` (спека
 * промоції §8) покриває лише індекс з типовими класами, тож типовість
 * (`opcdefault`) — останньою окремою частиною. Послідовність — лише в схемі своєї
 * таблиці: крок перейменування адресує її схемою таблиці.
 */
const EQUIVALENCE_SQL = `
with t as (
  select c.oid, n.oid as nsp, x.schema, x.name as tbl
  from json_to_recordset($1::json) as x(schema text, name text)
  join pg_namespace n on n.nspname = x.schema
  join pg_class c on c.relnamespace = n.oid and c.relname = x.name
   and c.relkind in ('r', 'p')
)
select 'constraint' as kind, t.schema, t.tbl as "table", k.conname as name,
  json_build_array(k.contype, pg_get_constraintdef(k.oid)) as parts,
  k.convalidated as valid
from t join pg_constraint k on k.conrelid = t.oid
where k.contype in ('p', 'u', 'c', 'x', 'f')
union all
select 'index', t.schema, t.tbl, ic.relname,
  json_build_array(
    am.amname, i.indisunique, i.indnullsnotdistinct, i.indnkeyatts,
    (select json_agg(pg_get_indexdef(i.indexrelid, k, false) order by k)
       from generate_series(1, i.indnatts::int) as k),
    i.indoption::int2[],
    (select json_agg(quote_ident(on_.nspname) || '.' || quote_ident(oc.opcname)
                     order by u.ord)
       from unnest(i.indclass::oid[]) with ordinality as u(cls, ord)
       join pg_opclass oc on oc.oid = u.cls
       join pg_namespace on_ on on_.oid = oc.opcnamespace),
    (select json_agg(a.attoptions order by a.attnum)
       from pg_attribute a
       where a.attrelid = i.indexrelid and a.attnum between 1 and i.indnkeyatts),
    (select json_agg(case when u.coll = 0 then null
                     else quote_ident(cn.nspname) || '.' || quote_ident(co.collname) end
                     order by u.ord)
       from unnest(i.indcollation::oid[]) with ordinality as u(coll, ord)
       left join pg_collation co on co.oid = u.coll
       left join pg_namespace cn on cn.oid = co.collnamespace),
    pg_get_expr(i.indpred, i.indrelid),
    ic.reloptions,
    (select json_agg(oc.opcdefault order by u.ord)
       from unnest(i.indclass::oid[]) with ordinality as u(cls, ord)
       join pg_opclass oc on oc.oid = u.cls)),
  i.indisvalid and i.indisready
from t join pg_index i on i.indrelid = t.oid
join pg_class ic on ic.oid = i.indexrelid
join pg_am am on am.oid = ic.relam
where not exists (
  select from pg_constraint k
  where k.conindid = i.indexrelid and k.conrelid = i.indrelid
    and k.contype in ('p', 'u', 'x'))
union all
select 'sequence', t.schema, t.tbl, s.relname,
  json_build_array(a.attname, exists (
    select from pg_attrdef ad
    join pg_depend dd on dd.classid = 'pg_attrdef'::regclass
     and dd.objid = ad.oid and dd.refclassid = 'pg_class'::regclass
     and dd.refobjid = s.oid
    where ad.adrelid = t.oid and ad.adnum = a.attnum)),
  true
from t join pg_depend d on d.classid = 'pg_class'::regclass
 and d.refclassid = 'pg_class'::regclass and d.refobjid = t.oid
 and d.deptype in ('a', 'i')
join pg_class s on s.oid = d.objid and s.relkind = 'S' and s.relnamespace = t.nsp
join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
`

const KINDS = new Set<string>(["constraint", "index", "sequence"])

/**
 * Об'єкти еквівалентності таблиць `tables` (у поточних іменах бази). Запит у
 * точці збереження під `search_path = pg_catalog, pg_temp`, як відбиток:
 * `pg_get_*` кваліфікують імена схемою незалежно від сесії, а `search_path`
 * транзакції лишається незмінним.
 */
export async function readEquivalenceObjects(
  tx: ApplyTransaction,
  tables: readonly { schema: string; name: string }[]
): Promise<EquivalenceObject[]> {
  await tx.query("SAVEPOINT simetra_equivalence")
  await tx.query(
    "select set_config('search_path', 'pg_catalog, pg_temp', true)"
  )
  const rows = await tx.query(EQUIVALENCE_SQL, [
    JSON.stringify(tables.map((t) => ({ schema: t.schema, name: t.name }))),
  ])
  await tx.query("ROLLBACK TO SAVEPOINT simetra_equivalence")
  await tx.query("RELEASE SAVEPOINT simetra_equivalence")
  return rows.map((r) => {
    const { kind, schema, table, name, parts, valid } = r
    if (
      typeof kind !== "string" ||
      !KINDS.has(kind) ||
      typeof schema !== "string" ||
      typeof table !== "string" ||
      typeof name !== "string" ||
      typeof valid !== "boolean"
    )
      throw new Error("equivalence row has an unexpected shape")
    return {
      kind: kind as EquivalenceObject["kind"],
      schema,
      table,
      name,
      // Копія й тінь — різні бази: друк виразу зводиться до однієї
      // форми в обох (`reparsedPrint`)
      key: JSON.stringify(parts, (_, part: unknown) =>
        typeof part === "string" ? reparsedPrint(part) : part
      ),
      valid,
    }
  })
}
