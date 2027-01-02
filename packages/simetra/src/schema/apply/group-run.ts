import { quoteIdent } from "simetra/model"
import type { EngineDiagnostic } from "../engine"
import {
  AttemptStop,
  freeTempName,
  requireOriginReplication,
  retryable,
  stop,
  type Mark,
  type TableRows,
} from "./attempt"
import { applyDiagnostic } from "./diagnostic"
import {
  fillTable,
  groupStepSettings,
  writtenTables,
  type GroupMove,
} from "./group-move"
import { stayingColumns, type KeptRows } from "./group-preservation"
import {
  isRowFailure,
  LOSS_KINDS,
  type GroupRows,
  type InfoCheck,
  type RowCheck,
  type RowCount,
  type RowFinding,
  type RowFindings,
  type RowInfo,
} from "./group-rows"
import { ApplyDbError, type ApplyTransaction } from "./port"
import { countOf, lossTokens } from "./rehearsal"
import { DATA_SETTINGS, withLocalSettings } from "./settings"
import type { PlanStep } from "./steps"

/**
 * Судження й доказ рядків групи в транзакції застосування (спека промоції
 * §7.2, §8.2): обчислення, звірка, збереження й тексти відмов без значень.
 */

/** Рядки таблиць групи до кроків, у старих назвах. */
export const countGroupRows = (
  tx: ApplyTransaction,
  move: GroupMove
): Promise<TableRows[]> =>
  withLocalSettings(tx, DATA_SETTINGS, async () => {
    const out: TableRows[] = []
    for (const t of move.tables) {
      const [row] = await tx.query<{ rows: string | number }>(
        `SELECT pg_catalog.count(*) AS rows FROM ${quoteIdent(t.schema)}.${quoteIdent(t.from)}`
      )
      if (row === undefined) throw new Error("the row count returned no row")
      out.push({ schema: t.schema, table: t.from, rows: countOf(row.rows) })
    }
    return out
  })

/** Скільки прикладів рядків несе одна перевірка репетиції. */
const ROW_EXAMPLES = 20

export const countsOnly = (f: RowFindings["findings"][number]): RowCount => ({
  kind: f.kind,
  schema: f.schema,
  table: f.table,
  columns: f.columns,
  ...(f.rule === undefined ? {} : { rule: f.rule }),
  rows: f.rows,
})

/**
 * Обчислення значень групи й звірка майбутніх рядків (спека промоції §8.2), до
 * першої зміни бази. Репетиція називає всі вади разом із прикладами рядків;
 * застосування читає лише кількості. Вада, яку треба виправити, спиняє обидва
 * режими, а втрата без згоди — лише застосування. `unmeasured` — те саме
 * з'єднання повз вимірювач, ним ідуть запити «до відома»: застосування їх не
 * робить, і зупинка за звітом вийшла б завелика (спека промоції §8.4).
 */
export async function judgeGroup(
  tx: ApplyTransaction,
  group: {
    move: GroupMove
    rows: GroupRows
    /** Кроки обчислення: по одному на `writtenTables`. */
    steps: readonly PlanStep[]
    counts: readonly TableRows[]
  },
  o: { mode: string; allow: readonly string[] },
  phase: Mark,
  unmeasured: ApplyTransaction
): Promise<RowFindings> {
  const rehearse = o.mode === "rehearse"
  const fell = await computeGroup(tx, group, rehearse, phase)
  phase("rows")
  const findings = await judgeRows(tx, group.rows.checks, rehearse)
  const blocking = findings.filter(
    (f) =>
      !(LOSS_KINDS as readonly string[]).includes(f.kind) ||
      (!rehearse && lossTokens(f).some((token) => !o.allow.includes(token)))
  )
  const rows: RowFindings = {
    notChecked: group.counts
      .filter((t) => t.rows === 0)
      .map(({ schema, table }) => ({ schema, table })),
    findings,
    info: rehearse ? await readInfo(unmeasured, group.rows.info) : [],
  }
  if (blocking.length > 0)
    throw new AttemptStop(
      "refused",
      [
        applyDiagnostic("apply.promotion-rows", "error", {
          items: blocking
            .map(
              (f) =>
                `${f.kind} ${f.schema}.${f.table} (${f.columns.join(", ")})${f.rule === undefined ? "" : ` ${f.rule}`}: ${f.rows}`
            )
            .join("; "),
        }),
      ],
      rehearse ? rows : undefined
    )
  // Значення по одному рядку кроків групи не замінюють: обчислення впало
  if (fell !== undefined) throw fell
  return rows
}

/**
 * Кроки обчислення групи. Падіння на рядку застосування спиняє, а репетиція
 * обчислює рядки по одному й повертає відмову, на яку розраховує викликач.
 */
async function computeGroup(
  tx: ApplyTransaction,
  group: { move: GroupMove; rows: GroupRows; steps: readonly PlanStep[] },
  rehearse: boolean,
  phase: Mark
): Promise<AttemptStop | undefined> {
  if (group.steps.length === 0) return undefined
  await requireOriginReplication(tx)
  const written = writtenTables(group.move)
  for (const [n] of written.entries())
    await freeTempName(tx, `pg_temp.${fillTable(n)}`)
  const fellOn = (step: PlanStep, error: ApplyDbError): AttemptStop =>
    stop("failed", "apply.step-failed", {
      step: step.id,
      sqlstate: error.sqlstate ?? "unknown",
      error: error.message,
    })
  if (rehearse) await tx.query("SAVEPOINT simetra_group_values")
  for (const [n, step] of group.steps.entries())
    try {
      await withLocalSettings(tx, groupStepSettings(step), () => {
        phase("group", step.id)
        return tx.query(step.sql)
      })
    } catch (error) {
      if (!(error instanceof ApplyDbError) || retryable(error)) throw error
      if (!isRowFailure(error)) throw fellOn(step, error)
      const t = written[n]!
      if (!rehearse)
        throw stop("refused", "apply.promotion-rows", {
          items: `unfit ${t.schema}.${t.from} (SQLSTATE ${error.sqlstate ?? "unknown"})`,
        })
      // Відкат повертає й налаштування, які зняв би `withLocalSettings`
      await tx.query("ROLLBACK TO SAVEPOINT simetra_group_values")
      phase("rows")
      await withLocalSettings(tx, groupStepSettings(step), async () => {
        for (const sql of group.rows.byRow)
          try {
            await tx.query(sql)
          } catch (again) {
            if (!(again instanceof ApplyDbError) || retryable(again))
              throw again
            throw fellOn(step, again)
          }
      })
      return fellOn(step, error)
    }
  return undefined
}

/** Звірка: кількості, а на репетиції ще й перші рядки за ключем. */
async function judgeRows(
  tx: ApplyTransaction,
  checks: readonly RowCheck[],
  examples: boolean
): Promise<RowFindings["findings"]> {
  const found = new Map<RowCheck, RowFindings["findings"][number]>()
  // Налаштування — раз на вид запиту, а не на кожну перевірку
  for (const data of ["compute", "write"] as const)
    await withLocalSettings(tx, groupStepSettings({ data }), async () => {
      for (const c of checks.filter((x) => x.data === data)) {
        const rows = await checkQuery(tx, c, examples)
        const total = countOf(rows[0]?.total ?? 0)
        if (total === 0) continue
        found.set(c, {
          kind: c.kind,
          schema: c.table.schema,
          table: c.table.name,
          columns: c.columns,
          ...(c.rule === undefined ? {} : { rule: c.rule }),
          ...(c.period === undefined ? {} : { period: c.period }),
          ...(c.length === undefined ? {} : { length: c.length }),
          rows: total,
          examples: examples ? examplesOf(rows) : [],
        })
      }
    })
  return checks.flatMap((c) => found.get(c) ?? [])
}

/**
 * «До відома»: рядків без нуля. Збій запиту не сміє спинити перехід, якому він
 * нічого не забороняє, тож кожен — у своїй точці збереження.
 */
const readInfo = (
  tx: ApplyTransaction,
  checks: readonly InfoCheck[]
): Promise<RowInfo[]> =>
  withLocalSettings(tx, DATA_SETTINGS, async () => {
    const out: RowInfo[] = []
    for (const { kind, table, columns, owner, sql } of checks) {
      const answer = (
        rows: RowInfo["rows"],
        examples: RowFinding[]
      ): RowInfo => ({
        kind,
        schema: table.schema,
        table: table.name,
        columns,
        ...(owner === undefined ? {} : { owner }),
        rows,
        examples,
      })
      await tx.query("SAVEPOINT simetra_info")
      try {
        const rows = await tx.query<CheckRow>(withExamples(sql))
        const total = countOf(rows[0]?.total ?? 0)
        if (total > 0) out.push(answer(total, examplesOf(rows)))
      } catch (error) {
        if (!(error instanceof ApplyDbError) || retryable(error)) throw error
        await tx.query("ROLLBACK TO SAVEPOINT simetra_info")
        out.push(answer({ failed: error.sqlstate ?? "unknown" }, []))
      }
      await tx.query("RELEASE SAVEPOINT simetra_info")
    }
    return out
  })

type CheckRow = { total: string | number } & Partial<RowFinding>

/**
 * Значення об'єкта — текстом бази: крізь числа JavaScript довге `numeric` і
 * `bigint` понад 2^53 показали б не те значення й ключ іншого рядка. Порядок
 * прикладів лишається за `jsonb`, тобто числовий.
 */
const asText = (object: string): string =>
  `(SELECT coalesce(pg_catalog.jsonb_object_agg(e.key, e.value), '{}') FROM pg_catalog.jsonb_each_text(${object}) AS e)`

const withExamples = (sql: string): string =>
  `SELECT ${asText("s.key")} AS key, ${asText("s.was")} AS was, pg_catalog.count(*) OVER () AS total FROM (${sql}) AS s ORDER BY s.key LIMIT ${ROW_EXAMPLES}`

const examplesOf = (rows: readonly CheckRow[]): RowFinding[] =>
  rows.map(({ key, was }) => ({ key: key!, was: was! }))

/** Порівняння може впасти на самих даних; текст бази тоді несе значення. */
async function checkQuery(
  tx: ApplyTransaction,
  c: RowCheck,
  examples: boolean
): Promise<CheckRow[]> {
  try {
    return await tx.query<CheckRow>(
      examples
        ? withExamples(c.sql)
        : `SELECT pg_catalog.count(*) AS total FROM (${c.sql}) AS s`
    )
  } catch (error) {
    if (!(error instanceof ApplyDbError) || retryable(error)) throw error
    throw stop("failed", "apply.promotion-check-failed", {
      kind: c.kind,
      table: `${c.table.schema}.${c.table.name}`,
      columns: c.columns.join(", "),
      ...(c.rule === undefined ? {} : { rule: c.rule }),
      sqlstate: error.sqlstate ?? "unknown",
    })
  }
}

const groupTable = (t: GroupMove["tables"][number], side: "from" | "to") =>
  `${t.schema}.${t[side]}`

/** Старі ключі (а на репетиції й значення) — у тимчасові таблиці. */
export const keepGroupRows = (
  tx: ApplyTransaction,
  kept: readonly KeptRows[]
): Promise<void> =>
  withLocalSettings(tx, DATA_SETTINGS, async () => {
    for (const { table, create } of kept) {
      if (create === undefined) continue
      await freeTempName(tx, create.name)
      await groupMeasure(tx, groupTable(table, "from"), "before", create.sql)
    }
  })

/** Жоден рядок групи не зник, не з'явився й не підмінений. */
export const proveGroupRows = (
  tx: ApplyTransaction,
  kept: readonly KeptRows[]
): Promise<TableRows[]> =>
  withLocalSettings(tx, DATA_SETTINGS, async () => {
    const out: TableRows[] = []
    for (const k of kept) {
      const table = groupTable(k.table, "to")
      const measured = (sql: string) => groupMeasure(tx, table, "after", sql)
      const [keys] = await measured(k.keys)
      const [was, now, lost, added] = [
        keys?.was,
        keys?.now,
        keys?.lost,
        keys?.added,
      ].map(countOf) as [number, number, number, number]
      if (was !== now || lost > 0 || added > 0)
        throw stop("failed", "apply.preservation-failed", {
          table,
          rows: `${was} → ${now}`,
          lost,
          added,
        })
      if (k.values !== undefined) {
        const [values] = await measured(k.values)
        const changed = stayingColumns(k.table).find(
          (_, c) => countOf(values?.[`c${c}`]) > 0
        )
        if (changed !== undefined)
          throw stop("failed", "apply.preservation-failed", {
            table,
            column: changed.to,
          })
      }
      out.push({ schema: k.table.schema, table: k.table.from, rows: now })
    }
    return out
  })

async function groupMeasure(
  tx: ApplyTransaction,
  table: string,
  side: "before" | "after",
  sql: string
): Promise<Record<string, unknown>[]> {
  try {
    return await tx.query(sql)
  } catch (error) {
    if (!(error instanceof ApplyDbError) || retryable(error)) throw error
    throw stop("failed", "apply.preservation-measure-failed", {
      table,
      side,
      sqlstate: error.sqlstate ?? "unknown",
      error: error.message,
    })
  }
}

/**
 * Класи SQLSTATE, чий текст називає об'єкти бази, а не значення: форма, права,
 * залежності й збої сервера. Класу `23` тут немає: його звичайно ставить і
 * власний `RAISE` тригера застосунку, а той цитує рядок.
 */
const NAMES_ONLY = /^(0A|2B|25|40|42|53|55|57)/

/**
 * Відмова плану з групою без значень рядків (спека промоції §8.4): текст бази
 * (`22P02` цитує значення) і ключі сторожів не виходять жодним шляхом.
 */
export function withoutValues(d: EngineDiagnostic): EngineDiagnostic {
  const { sqlstate, error, keys } = d.params
  const hidden = {
    ...(error === undefined || NAMES_ONLY.test(String(sqlstate))
      ? {}
      : { error: "the text may hold row values and is not shown" }),
    ...(keys === undefined ? {} : { keys: "not shown" }),
  }
  return Object.keys(hidden).length === 0
    ? d
    : applyDiagnostic(d.code, d.severity, { ...d.params, ...hidden })
}
