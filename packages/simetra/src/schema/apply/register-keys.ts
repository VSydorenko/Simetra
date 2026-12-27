import type { RegisterKeyContract } from "simetra/compiler"
import { quoteIdent, type CatalogModel } from "simetra/model"
import type { EngineDiagnostic } from "../engine"
import { createdByPlan } from "./carrier-backfill"
import { applyDiagnostic } from "./diagnostic"
import type { ApplyTransaction } from "./port"
import type { PlanStep } from "./steps"
import { tableKey } from "./table-key"

/**
 * Рядки регістра відомостей, на яких упав би `CHECK` періоду чи `UNIQUE` ключа
 * запису (`docs/architecture/registers.md` «Зміна періодичності»). Рахує план на
 * цілі й раннер перед кроком: обмеження тримає правило саме, а лічба дає
 * зрозумілу відмову замість сирого `23514` чи `23505`.
 */
export type RegisterCheck = {
  table: { schema: string; name: string }
  /** Рядки пише проведення: від цього залежить вихід. */
  subordinate: boolean
} & (
  | {
      count: "untruncated"
      column: string
      expression: string
      periodicity: string
      timezone: string
    }
  | { count: "duplicates"; columns: string[] }
)

const relation = (t: RegisterCheck["table"]): string =>
  `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`

/** Запит, яким людина побачить рядки з відмови: сама відмова значень не несе. */
export function registerRowsSql(c: RegisterCheck): string {
  if (c.count === "untruncated")
    return `SELECT * FROM ${relation(c.table)} WHERE NOT (${c.expression})`
  const columns = c.columns.map(quoteIdent).join(", ")
  // Ключ без жодної наявної колонки: однаковий у кожного рядка.
  return columns === ""
    ? `SELECT * FROM ${relation(c.table)}`
    : `SELECT ${columns}, pg_catalog.count(*) FROM ${relation(c.table)} GROUP BY ${columns} HAVING pg_catalog.count(*) > 1`
}

/** Кількість рядків, що порушують правило. */
export function registerCheckSql(c: RegisterCheck): string {
  if (c.count === "untruncated")
    return `SELECT pg_catalog.count(*) AS n FROM ${relation(c.table)} WHERE NOT (${c.expression})`
  // `PARTITION BY` порівнює `NULL` як рівні — так само, як ключ запису.
  const key =
    c.columns.length === 0
      ? ""
      : `PARTITION BY ${c.columns.map(quoteIdent).join(", ")}`
  return `SELECT pg_catalog.count(*) AS n FROM (SELECT pg_catalog.count(*) OVER (${key}) AS same FROM ${relation(c.table)}) AS k WHERE k.same > 1`
}

/** Рахує під `BACKFILL_SETTINGS`, які ставить викликач. */
export async function countRegisterCheck(
  tx: ApplyTransaction,
  check: RegisterCheck
): Promise<number> {
  const [row] = await tx.query<{ n: string | number }>(registerCheckSql(check))
  if (row === undefined) throw new Error("the register count returned no row")
  return Number(row.n)
}

/** Поле `registers` кроків, які ставлять обмеження ключа на наявній таблиці. */
export function withRegisterChecks(
  steps: readonly PlanStep[],
  registers: readonly RegisterKeyContract[]
): PlanStep[] {
  const created = createdByPlan(steps)
  const existing = registers.filter(
    (r) => !created.tables.has(tableKey(r.table.schema, r.table.name))
  )
  return steps.map((step) => {
    const places = (table: RegisterCheck["table"], name: string): boolean =>
      step.produced.some(
        (r) =>
          r.kind === "constraint" &&
          r.schema === table.schema &&
          r.table === table.name &&
          r.name === name
      )
    const checks = existing.flatMap((r): RegisterCheck[] => {
      const table = { schema: r.table.schema, name: r.table.name }
      const { subordinate, period, key } = r
      return [
        ...(period !== undefined && places(table, period.constraint)
          ? [
              {
                table,
                subordinate,
                count: "untruncated" as const,
                column: period.column,
                expression: period.expression,
                periodicity: period.periodicity,
                timezone: period.timezone,
              },
            ]
          : []),
        ...(key !== undefined && places(table, key.constraint)
          ? [
              {
                table,
                subordinate,
                count: "duplicates" as const,
                columns: key.columns,
              },
            ]
          : []),
      ]
    })
    return checks.length === 0 ? step : { ...step, registers: checks }
  })
}

/**
 * Перевірка, яку план може порахувати на цілі до кроків. Колонки, якої там ще
 * немає, ключ не враховує: крок дасть їй одне значення на всі рядки. Період,
 * якого немає чи який змінює тип, рахує лише раннер — перед самим кроком.
 */
export function onLiveTable(
  check: RegisterCheck,
  p: {
    live: CatalogModel
    desired: CatalogModel
    names: {
      table: (t: RegisterCheck["table"]) => RegisterCheck["table"]
      column: (t: RegisterCheck["table"], column: string) => string
    }
  }
): RegisterCheck | undefined {
  const find = (model: CatalogModel, t: RegisterCheck["table"]) =>
    model.tables.find((x) => x.schema === t.schema && x.name === t.name)
  const table = p.names.table(check.table)
  const live = find(p.live, table)
  if (live === undefined) return undefined
  const typeOf = (columns: typeof live.columns | undefined, name: string) =>
    columns?.find((c) => c.name === name)?.type
  if (check.count === "duplicates")
    return {
      ...check,
      table,
      columns: check.columns
        .map((c) => p.names.column(check.table, c))
        .filter((c) => typeOf(live.columns, c) !== undefined),
    }
  const column = p.names.column(check.table, check.column)
  const type = typeOf(live.columns, column)
  // Вираз — в іменах кроків, тож перейменовану колонку рахує теж раннер.
  return column !== check.column ||
    type === undefined ||
    type !== typeOf(find(p.desired, check.table)?.columns, check.column)
    ? undefined
    : { ...check, table }
}

/** Параметри відмови, однакові для плану й `apply`. */
export function registerCheckParams(c: RegisterCheck, rows: number) {
  return {
    table: relation(c.table),
    rows,
    show: registerRowsSql(c),
    ...(c.subordinate ? { detail: "subordinate" } : {}),
    ...(c.count === "untruncated"
      ? { periodicity: c.periodicity, timezone: c.timezone }
      : { column: c.columns.map(quoteIdent).join(", ") }),
  }
}

export const registerRefusal = (
  check: RegisterCheck,
  rows: number
): EngineDiagnostic =>
  applyDiagnostic(
    check.count === "untruncated"
      ? "plan.register-period-untruncated"
      : "plan.register-key-duplicates",
    "error",
    registerCheckParams(check, rows)
  )

/** Чи колонка — період регістра, якого до плану не було. */
export const addsRegisterPeriod = (
  registers: readonly RegisterKeyContract[],
  table: { schema: string; name: string },
  column: string
): RegisterKeyContract | undefined =>
  registers.find(
    (r) =>
      r.period?.column === column &&
      r.table.schema === table.schema &&
      r.table.name === table.name
  )
