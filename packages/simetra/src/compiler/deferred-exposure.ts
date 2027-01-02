import { quoteIdent, type SqlUnitClass } from "simetra/model"
import { compareStrings } from "./diagnostics"
import type { CompiledModel } from "./compile"
import { bindings, triggerTablesOf } from "./operations/promote/sql"
import { formOf } from "./sql/definer-reads"
import { identityKey, unquoteIdent } from "./sql/identity"
import type { SqlParser } from "./sql/parse"
import type { PlpgsqlParser } from "./sql/plpgsql"
import { reachedPaths, relationReads } from "./sql/reads"
import { rewriteFunction } from "./sql/rewrite/function"
import type { RenameMap, TableRename } from "./sql/rewrite/renames"
import { rewriteStatementText } from "./sql/rewrite/statement"
import type { SqlUnit, VerbatimUnit } from "./sql/units"

/** Таблиця моделі з відкладеними колонками (спека промоції §5). */
export interface DeferredColumnsOfTable {
  schema: string
  table: string
  columns: readonly string[]
}

/** Об'єкт, який Postgres прив'язав до відкладеної колонки (`pg_depend`). */
export interface DeferredDependent {
  space: "function" | "relation"
  schema: string
  name: string
  /** Лише функція: ключ підпису (`catalogSignatureKey`). */
  key?: string
  table: string
  column: string
}

/** Об'єкт, право на який питають: `key` — ключ ідентичності одиниці. */
export interface DeferredObject {
  space: DeferredDependent["space"]
  schema: string
  name: string
  key: string
}

/** Місце, де текст застосунку торкається відкладеного. */
export interface DeferredPlace {
  file: string
  line: number
  /**
   * `row` — рядок узято цілим; `column` — названо відкладену колонку;
   * `unproven` — розбір не довів, що читає це місце.
   */
  what: "row" | "column" | "unproven"
}

/** Одиниця застосунку, що сама торкається відкладеного. */
export interface DeferredReader {
  /** Ключ ідентичності: `app.f(uuid)`, `app.v`. */
  object: string
  places: DeferredPlace[]
  /** Таблиці, яких торкається, з готовим переліком колонок моделі. */
  tables: { table: string; columns: string }[]
}

/** Читання правами власника, відкрите ролі поза платформою. */
export interface DeferredExposure {
  object: string
  file: string
  line: number
  roles: string[]
  /** Що досягає відкладеного: шлях від об'єкта й до самого місця. */
  reached: (DeferredReader & { path: string[] })[]
}

const BODIES: ReadonlySet<SqlUnitClass> = new Set(["function", "procedure"])
const VIEWS: ReadonlySet<SqlUnitClass> = new Set(["view", "materializedView"])
const key = (schema: string, name: string) => `${schema}.${name}`

/**
 * Хто поза платформою прочитав би відкладену колонку повз гранти (спека
 * промоції §6): ні грант на колонку, ні перелік колонок платформи не спиняють
 * того, що читає правами власника.
 *
 * Судиться джерело рядка, а не вихід: шляхів назовні з цілого рядка багато
 * (`RETURN NEXT`, OUT-запис, `to_jsonb`), і розбір їх пропускав би. Одиниці без
 * `file` — тіла платформи: вони називають колонки, і тексту для суду не мають.
 * Котрі колонки віддає проміжна ланка шляху, не розбирається: зайва відмова
 * безпечна, пропуск — ні.
 */
export function deferredExposure(p: {
  model: Pick<CompiledModel, "sqlUnits" | "objects" | "physical" | "project">
  deferred: readonly DeferredColumnsOfTable[]
  /** Отримувачі права на об'єкт бажаної тіні, крім власника й ролей платформи. */
  readers: (object: DeferredObject) => readonly string[]
  dependents: readonly DeferredDependent[]
  parse: SqlParser
  plpgsql: PlpgsqlParser
}): { exposed: DeferredExposure[]; others: DeferredReader[] } {
  if (p.deferred.length === 0) return { exposed: [], others: [] }
  const units = p.model.sqlUnits.map((u): VerbatimUnit => ({
    ...u,
    file: u.file ?? "",
    line: u.line ?? 0,
  }))
  const own = units.filter((u) => u.file !== "")
  const direct = directReaders({ ...p, own, units })
  const exposed: DeferredExposure[] = []
  const named = new Set<string>()
  for (const unit of own) {
    if (formOf(unit, units, new Set()) === undefined) continue
    const roles = p.readers(objectOf(unit))
    if (roles.length === 0) continue
    const reached = [
      { unit, path: [unit] },
      ...reachedPaths(unit, units, p.parse, p.plpgsql),
    ].flatMap((r) => {
      const reader = direct.get(r.unit.identity)
      if (reader === undefined) return []
      named.add(r.unit.identity)
      return [{ ...reader, path: r.path.map((u) => identityKey(u.identity)) }]
    })
    if (reached.length === 0) continue
    exposed.push({
      object: identityKey(unit.identity),
      file: unit.file,
      line: unit.line,
      roles: [...roles].sort(compareStrings),
      reached,
    })
  }
  return {
    exposed,
    others: [...direct].flatMap(([identity, reader]) =>
      named.has(identity) ? [] : [reader]
    ),
  }
}

const spaceOf = (unit: Pick<SqlUnit, "class">): DeferredDependent["space"] =>
  VIEWS.has(unit.class) ? "relation" : "function"

const objectOf = (unit: VerbatimUnit): DeferredObject => ({
  space: spaceOf(unit),
  schema: unit.schema,
  name: unit.name,
  key: identityKey(unit.identity),
})

/** Одиниці, що торкаються відкладеного самі: за текстом чи за `pg_depend`. */
function directReaders(p: {
  model: Pick<CompiledModel, "objects" | "physical" | "project">
  own: readonly VerbatimUnit[]
  units: readonly VerbatimUnit[]
  deferred: readonly DeferredColumnsOfTable[]
  dependents: readonly DeferredDependent[]
  parse: SqlParser
  plpgsql: PlpgsqlParser
}): Map<string, DeferredReader> {
  const { parse } = p
  const held = new Map(
    p.deferred.map((d) => [key(d.schema, d.table), d.columns])
  )
  const modelColumns = new Map(
    p.model.physical.tables.map((t) => [
      key(t.schema, t.name),
      t.columns.map((c) => c.name),
    ])
  )
  const map: RenameMap = {
    sourceOnly: true,
    tables: p.deferred.map((d) => ({
      schema: d.schema,
      from: d.table,
      to: d.table,
      columns: new Map(),
      columnsAfter: new Set(modelColumns.get(key(d.schema, d.table)) ?? []),
    })),
    // Разом із відкладеними: без них голе ім'я такої колонки було б просто
    // невідомим і мовчало
    knownTables: new Map(
      [...modelColumns].map(([name, columns]) => [
        name,
        [...columns, ...(held.get(name) ?? [])],
      ])
    ),
  }
  const names = new Set(p.deferred.flatMap((d) => d.columns))
  const bound = bindings(p.model, p.own, parse)
  // Підпис, якого серед одиниць немає (тип розширення пишеться інакше), до
  // одного перевантаження не зводиться: тоді залежність — кожного з цим ім'ям
  const keys = new Set(p.units.map((u) => identityKey(u.identity)))
  const found = new Map<string, DeferredReader>()
  for (const unit of p.own) {
    const body = BODIES.has(unit.class)
    if (!body && !VIEWS.has(unit.class)) continue
    const tables = bound.get(unit.identity)
    const { problems, rows } = body
      ? functionFindings(unit, map, triggerTablesOf(tables, map), p)
      : viewFindings(unit, map, parse)
    const places: DeferredPlace[] = [
      ...rows.map((at) => ({ at, what: "row" as const })),
      ...problems.map((at) => ({
        at,
        what: namesColumn(unit.sql, at, names)
          ? ("column" as const)
          : ("unproven" as const),
      })),
    ].map(({ at, what }) => ({
      file: unit.file,
      line: unit.line + at.line - 1,
      what,
    }))
    const depends = p.dependents.filter(
      (d) =>
        d.space === spaceOf(unit) &&
        d.schema === unit.schema &&
        d.name === unit.name &&
        (d.key === undefined ||
          !keys.has(d.key) ||
          d.key === identityKey(unit.identity))
    )
    if (places.length === 0 && depends.length > 0)
      places.push({ file: unit.file, line: unit.line, what: "column" })
    if (places.length === 0) continue
    const touched = touchedTables([...rows, ...problems], depends, {
      ...p,
      unit,
    })
    found.set(unit.identity, {
      object: identityKey(unit.identity),
      places: [
        ...new Map(places.map((x) => [`${x.line} ${x.what}`, x])).values(),
      ].sort((a, b) => a.line - b.line || compareStrings(a.what, b.what)),
      tables: touched.map((d) => ({
        table: key(quoteIdent(d.schema), quoteIdent(d.table)),
        columns: (modelColumns.get(key(d.schema, d.table)) ?? [])
          .map(quoteIdent)
          .join(", "),
      })),
    })
  }
  return found
}

/**
 * Таблиці, чий перелік колонок дати до місць: з самих знахідок і залежностей, а
 * для місця, де розбір таблиці не назвав, — з відношень одиниці. Не назвало
 * нічого — усі: без переліку порада не мала б що вставити.
 */
function touchedTables(
  found: readonly At[],
  depends: readonly DeferredDependent[],
  p: {
    unit: VerbatimUnit
    units: readonly VerbatimUnit[]
    deferred: readonly DeferredColumnsOfTable[]
    parse: SqlParser
    plpgsql: PlpgsqlParser
  }
): readonly DeferredColumnsOfTable[] {
  const reads = found.some((x) => (x.tables ?? []).length === 0)
    ? relationReads(p.unit, p.units, p.parse, p.plpgsql)
    : []
  const touched = p.deferred.filter(
    (d) =>
      found.some((x) =>
        x.tables?.some((t) => t.schema === d.schema && t.from === d.table)
      ) ||
      depends.some((x) => x.schema === d.schema && x.table === d.table) ||
      reads.some(
        (r) =>
          r.name === d.table &&
          (r.schema === undefined || r.schema === d.schema)
      )
  )
  return touched.length > 0 ? touched : p.deferred
}

interface At {
  line: number
  column: number
  tables?: readonly TableRename[]
}

function functionFindings(
  unit: VerbatimUnit,
  map: RenameMap,
  triggerTables: ReturnType<typeof triggerTablesOf>,
  p: { parse: SqlParser; plpgsql: PlpgsqlParser }
): { problems: At[]; rows: At[] } {
  const r = rewriteFunction(unit.sql, {
    parse: p.parse,
    plpgsql: p.plpgsql,
    map,
    triggerTables,
    labels: [],
  })
  return { problems: r.problems, rows: r.contractChanges }
}

function viewFindings(
  unit: VerbatimUnit,
  map: RenameMap,
  parse: SqlParser
): { problems: At[]; rows: At[] } {
  // Імена подання зв'язано з `search_path` сесії, що його створює: голе ім'я
  // таблиці з відкладеним тут не доведене
  const r = rewriteStatementText(unit.sql, parse, map, {
    variables: new Set(),
    records: new Map(),
    labels: [],
  })
  const at = (x: { offset: number; tables?: At["tables"] }): At => {
    const before = unit.sql.slice(0, x.offset).split("\n")
    return {
      line: before.length,
      column: before.at(-1)!.length + 1,
      ...(x.tables === undefined ? {} : { tables: x.tables }),
    }
  }
  return { problems: r.problems.map(at), rows: r.contractChanges.map(at) }
}

/** Чи ланцюжок імен на цьому місці називає відкладену колонку. */
function namesColumn(
  sql: string,
  { line, column }: At,
  names: ReadonlySet<string>
): boolean {
  const text = sql.split("\n")[line - 1]?.slice(column - 1) ?? ""
  const chain = /^(?:"(?:[^"]|"")*"|[\w$.])+/.exec(text)?.[0] ?? ""
  return chain.split(".").some((part) => names.has(unquoteIdent(part)))
}
