import {
  HAS_RIGHT_FUNCTION_NAME,
  PLATFORM_SCHEMA,
  RIGHTS_ANY_FUNCTION_NAME,
  RIGHTS_MINE_FUNCTION_NAME,
  conditionLeaves,
  firstInstantOf,
  lastInstantOf,
  periodDates,
  reportRef,
  type CommandError,
  type FilterCondition,
  type MetadataRef,
  type RuntimeCatalog,
} from "simetra/model"
import { refOf } from "./errors"
import {
  ident,
  literal,
  prepareEarliestMoment,
  utcText,
  type ReadStatementRunner,
  type RegisterLevelsQuery,
  type SourceNarrowing,
} from "./read"
import type { LevelsBalance } from "./read-balance"
import {
  recorderColumns,
  turnoversOf,
  type ReportCrossing,
  type ReportPart,
  type ResolvedReport,
} from "./report"

/**
 * Суд і межі звіту в його транзакції, до чисел (спека звітів §5.4 «Період»,
 * §6; ADR-0212): хто відкриває звіт, з яких скоупів він бере дані і на які
 * моменти. Усі оператори йдуть одним знімком транзакції викликача, тож скоупи
 * суду й рядки чисел не розходяться.
 */

/** What the judgment of a report gives to the rest of its transaction. */
export interface ReportAccess {
  /** `transaction_timestamp()`: the «now» of the period and of the result. */
  now: string
  /**
   * The covered scopes: `use` and the right to read the source together, never
   * empty. Absent — the source is not narrowed, its rows are up to RLS.
   */
  scopes?: readonly string[]
}

/** Moments of the period, both included; `null` — an open bound. */
export interface ReportMoments {
  from: string | null
  to: string | null
}

const rightsFunction = (name: string) =>
  `${ident(PLATFORM_SCHEMA)}.${ident(name)}`

const forbidden = (object: MetadataRef): { error: CommandError } => ({
  error: { code: "command.forbidden", object },
})

/**
 * Скоупи, названі у відборах УСІХ частин і всіх їхніх полів, рядків і колонок:
 * лист із носієм, хоч де він стоїть у дереві. Відбір поля читання не звужує, тож
 * названий там скоуп видно лише тут. Один скоуп без `use` відмовляє всьому звіту,
 * до першого числа.
 */
function namedScopes({ source, table, parts }: ResolvedReport): string[] {
  const carrier = table.columns.find((c) => c.column === source.scopeColumn)
  return parts
    .flatMap(({ where, rows, cols }) => [
      where,
      ...[...rows.nodes, ...cols.nodes].flatMap(({ groups }) =>
        groups.map((group) => group.where)
      ),
    ])
    .flatMap((where) =>
      where === undefined ? [] : conditionLeaves<FilterCondition>(where, "")
    )
    .filter(({ leaf }) => leaf.attribute === carrier?.name)
    .flatMap(({ leaf: { value } }) =>
      value === undefined ? [] : Array.isArray(value) ? value : [value]
    )
    .map((id) => String(id).toLowerCase())
}

/**
 * The first statement of a report transaction: judges the right `use`, the
 * scopes and the right to read the source. `command.forbidden` names the report
 * without `use` — also for a scope of the filter without it, whether or not the
 * scope exists — and the register when the source is closed.
 */
export async function judgeReport(
  resolved: ResolvedReport,
  run: ReadStatementRunner
): Promise<ReportAccess | { error: CommandError }> {
  const { report, source, register } = resolved
  const scoped = report.scopeKind !== undefined
  // Лише коли скоуп мають обидва: види скоупу в них однакові — інше відхиляє
  // компілятор (`report.source-scope`).
  const narrowed = scoped && source.scopeColumn !== undefined
  // Скоуплений звіт питає скоупи: `has_right` не каже, в якому він відкритий.
  const use = scoped
    ? `ARRAY(SELECT ${rightsFunction(RIGHTS_ANY_FUNCTION_NAME)}('use', $1))`
    : `ARRAY(SELECT 1 WHERE ${rightsFunction(HAS_RIGHT_FUNCTION_NAME)}('use', $1, 'any', NULL::uuid))`
  // Усі обсяги й рівні: читач за виміром теж читає регістр. Фільтр за
  // об'єктом і дією — бо вихід пари несе й рядки вимог.
  const read = `ARRAY(SELECT DISTINCT m.scope FROM ${rightsFunction(RIGHTS_MINE_FUNCTION_NAME)}('read', $2) m WHERE m.object = $2 AND m.action = 'read')`
  const rows = await run(
    {
      text: `SELECT ${utcText("pg_catalog.transaction_timestamp()")} AS now, pg_catalog.json_build_object('use', ${use}, 'read', ${read})::text AS rights`,
      params: [report.kindLabel, register.kindLabel],
    },
    register
  )
  const { now, rights } = rows[0] as { now: string; rights: string }
  const facts = JSON.parse(rights) as {
    use: (string | number)[]
    read: (string | null)[]
  }
  if (facts.use.length === 0) return forbidden(reportRef(report))
  const readable = (scope: string) =>
    source.publicRead === true || facts.read.includes(scope)
  if (!narrowed) {
    return source.publicRead === true || facts.read.length > 0
      ? { now }
      : forbidden(refOf(register))
  }

  const used = facts.use.map(String)
  const named = namedScopes(resolved)
  // Спершу `use`: інакше скоуп, який людина читає без `use`, відрізнявся б від
  // неіснуючого.
  if (named.some((scope) => !used.includes(scope)))
    return forbidden(reportRef(report))
  const scopes = used.filter(readable)
  if (scopes.length === 0 || !named.every(readable))
    return forbidden(refOf(register))
  return { now, scopes }
}

/**
 * The moments of the report period, computed by the database in the time zone
 * of the project: the first instant of `from` and the last microsecond of `to`.
 * A named period is counted from the time of the transaction.
 */
export async function reportMoments(
  catalog: RuntimeCatalog,
  { settings, register }: ResolvedReport,
  { now }: ReportAccess,
  run: ReadStatementRunner
): Promise<ReportMoments> {
  const { from, to } = periodDates(settings.period, catalog.timezone, now)
  const zone = literal(catalog.timezone)
  const rows = await run(
    {
      text: `SELECT ${utcText(firstInstantOf("$1::date", zone))} AS "from", ${utcText(lastInstantOf("$2::date", zone))} AS "to"`,
      params: [from, to],
    },
    register
  )
  return rows[0] as unknown as ReportMoments
}

type HeldDocument = Pick<NonNullable<ReportPart["document"]>, "label" | "id">

/**
 * Where the documents the parts are held to stand in time, by the document:
 * the earliest movement in the period among those the reader sees, whatever
 * else the report filters by; `null` — there is none. The moments stay on the
 * server: a cell shows only what follows from them.
 */
export type DocumentMoments = ReadonlyMap<string, string | null>

const documentKey = ({ label, id }: HeldDocument) =>
  `${label} ${id.toLowerCase()}`

/** The moment of a document {@link documentMoments} has read. */
export function momentOf(
  documents: DocumentMoments,
  document: HeldDocument
): string | null {
  const moment = documents.get(documentKey(document))
  // Без моменту залишок мовчки рахувався б, ніби документа у відрізку немає.
  if (moment === undefined) throw new Error("the moment of a document not read")
  return moment
}

/** Звуження джерела до охоплених скоупів: одне для кожного читання звіту. */
const narrowOf = (
  { source }: Pick<ResolvedReport, "source">,
  { scopes }: ReportAccess
): { narrow?: SourceNarrowing } =>
  scopes === undefined
    ? {}
    : { narrow: { column: source.scopeColumn!, ids: scopes } }

/**
 * Reads the moment of each document that holds a part with a balance, once a
 * document: at most one short statement a part, before the numbers. Only the
 * document itself is filtered by: a filter of a cell, added by a drill down,
 * would move the document and give another balance.
 */
export async function documentMoments(
  catalog: RuntimeCatalog,
  resolved: ResolvedReport,
  access: ReportAccess,
  { from, to }: ReportMoments,
  run: ReadStatementRunner
): Promise<DocumentMoments> {
  const { register, parts } = resolved
  const documents = new Map(
    parts.flatMap(({ balance, document }) =>
      balance && document !== undefined
        ? [[documentKey(document), document] as const]
        : []
    )
  )
  const out = new Map<string, string | null>()
  if (documents.size === 0) return out
  const { attribute, moment } = recorderColumns(resolved)
  for (const [key, { type, id }] of documents) {
    const prepared = prepareEarliestMoment(catalog, {
      register: refOf(register),
      source: {
        virtualTable: "turnoversByPeriod",
        from,
        to,
        periodicity: "recorder",
      },
      where: { attribute, op: "eq", value: { type, id } },
      ...narrowOf(resolved, access),
      moment,
    })
    // Документ і регістр уже звірено з каталогом до бази.
    if ("error" in prepared)
      throw new Error("the read of the moment of a document was refused")
    const [row] = await run(prepared.statement, prepared.object)
    out.set(key, (row as { moment: string | null }).moment)
  }
  return out
}

/**
 * The source of the report numbers for `prepareRegisterLevels`: the turnovers
 * over the moments, the filters of the person and, beside them, the covered
 * scopes. A report that shows a balance reads `closing` too, under the same
 * filters and scopes.
 */
export function reportSource(
  resolved: ReportCrossing,
  access: ReportAccess,
  { from, to }: ReportMoments
): Pick<RegisterLevelsQuery, "register" | "source" | "where" | "narrow"> & {
  closing?: LevelsBalance["source"]
} {
  const { register, where: filters, balance, document } = resolved
  const { table, periodicity } = turnoversOf(resolved)
  // Документ, за яким звужено залишок, рядків не відсіває: рухи до нього —
  // залишок на початок, а рухи після нього треба відняти від залишку на
  // кінець. Самі обороти відсіває, як кожен відбір.
  const where = balance && document !== undefined ? document.rest : filters
  return {
    register: refOf(register),
    source: {
      virtualTable: table.kind,
      from,
      to,
      ...(periodicity === undefined ? {} : { periodicity }),
    } as RegisterLevelsQuery["source"],
    ...(balance
      ? { closing: { virtualTable: "balance" as const, at: to, start: from } }
      : {}),
    ...(where === undefined ? {} : { where }),
    ...narrowOf(resolved, access),
  }
}
