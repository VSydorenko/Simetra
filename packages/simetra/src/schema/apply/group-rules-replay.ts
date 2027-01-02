import { byteOffsets, type SqlParser } from "simetra/compiler"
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
import {
  ordered,
  readEquivalenceObjects,
  temporaryNames,
  type EquivalenceObject,
} from "./promotion"
import { isRetryable } from "./retry"
import { DATA_SETTINGS, withLocalSettings } from "./settings"
import { tableKey } from "./table-key"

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
