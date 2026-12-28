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
  type ReadStatementRunner,
  type RegisterLevelsQuery,
  type SourceNarrowing,
} from "./read"
import type { LevelsBalance } from "./read-balance"
import type { ResolvedReport } from "./report"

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

// Текст не залежить від поясу й `DateStyle` сесії. Функції — зі схемою: точніше
// за типами перевантаження в `public` інакше підмінило б суд.
const utcText = (moment: string) =>
  `pg_catalog.to_char(${moment} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

const forbidden = (object: MetadataRef): { error: CommandError } => ({
  error: { code: "command.forbidden", object },
})

/** Скоупи, названі у відборі: лист із носієм, хоч де він стоїть у дереві. */
function namedScopes({ source, table, where }: ResolvedReport): string[] {
  if (where === undefined) return []
  const carrier = table.columns.find((c) => c.column === source.scopeColumn)
  return [...conditionLeaves<FilterCondition>(where, "")]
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

/**
 * The source of the report numbers for `prepareRegisterLevels`: the virtual
 * table over the moments, the filters of the person and, beside them, the
 * covered scopes. A report cut in time reads the turnovers by period, and its
 * balances start from a second read, under the same filters and scopes.
 */
export function reportSource(
  {
    register,
    source,
    table,
    where: filters,
    time,
    balance,
    document,
  }: ResolvedReport,
  { scopes }: ReportAccess,
  { from, to }: ReportMoments
): Pick<RegisterLevelsQuery, "register" | "source" | "where" | "narrow"> & {
  opening?: LevelsBalance["source"]
} {
  // Документ, за яким звужено залишок, рядків не відсіває: рухи до нього —
  // залишок на початок. Самі обороти відсіває, як кожен відбір.
  const where = balance && document !== undefined ? document.rest : filters
  const narrow: SourceNarrowing | undefined =
    scopes === undefined
      ? undefined
      : { column: source.scopeColumn!, ids: scopes }
  return {
    register: refOf(register),
    source: (time === undefined
      ? { virtualTable: table.kind, from, to }
      : {
          virtualTable: time.table.kind,
          from,
          to,
          periodicity: time.periodicity,
        }) as RegisterLevelsQuery["source"],
    // До відкритого початку рухів немає, тож і читати нічого.
    ...(time === undefined || !balance || from === null
      ? {}
      : {
          opening: {
            virtualTable: table.kind,
            from,
            to: from,
          } as LevelsBalance["source"],
        }),
    ...(where === undefined ? {} : { where }),
    ...(narrow === undefined ? {} : { narrow }),
  }
}
