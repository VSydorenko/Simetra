import type { RegisterKeyContract } from "simetra/compiler"
import { quoteIdent, type CatalogModel } from "simetra/model"
import type { DbConnection, EngineDiagnostic } from "../engine"
import { createdByPlan } from "./carrier-backfill"
import { applyDiagnostic } from "./diagnostic"
import { ApplyDbError, type ApplyDatabase, type ApplyTransaction } from "./port"
import { BACKFILL_SETTINGS, withLocalSettings } from "./settings"
import type { BackfillFacts, PlanStep } from "./steps"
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
  /**
   * Чим рядки назве людині відмова: імена цілі до плану, бо `apply` усе
   * відкочує. Без `show` план порахувати рядків не міг: їх значення дає сам.
   */
  target: { table: string; show?: string }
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

type Table = RegisterCheck["table"]

/** Перевірка до того, як план назвав її в іменах цілі. */
type Unnamed<C> = C extends unknown ? Omit<C, "target"> : never
type Check = Unnamed<RegisterCheck>

const relation = (t: Table): string =>
  `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`

/** Запит, яким людина побачить рядки з відмови: сама відмова значень не несе. */
function registerRowsSql(c: Check): string {
  if (c.count === "untruncated")
    return `SELECT * FROM ${relation(c.table)} WHERE NOT (${c.expression})`
  const columns = c.columns.map(quoteIdent).join(", ")
  // Ключ без жодної наявної колонки: однаковий у кожного рядка.
  return columns === ""
    ? `SELECT * FROM ${relation(c.table)}`
    : `SELECT ${columns}, pg_catalog.count(*) FROM ${relation(c.table)} GROUP BY ${columns} HAVING pg_catalog.count(*) > 1`
}

/** Кількість рядків, що порушують правило. */
export function registerCheckSql(c: Check): string {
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
  check: Check
): Promise<number> {
  const [row] = await tx.query<{ n: string | number }>(registerCheckSql(check))
  if (row === undefined) throw new Error("the register count returned no row")
  return Number(row.n)
}

/** Ціль плану: що в ній є до кроків і під якими іменами. */
export interface RegisterTarget {
  live: CatalogModel
  desired: CatalogModel
  names: {
    table: (t: Table) => Table
    column: (t: Table, column: string) => string
  }
  /**
   * `tableKey` таблиць, чиї рядки судить звірка групи (спека промоції §8.2):
   * план їх не лічить, а сторожі перед обмеженням лишаються.
   */
  judged?: ReadonlySet<string>
}

/**
 * Поле `registers` кроків, які ставлять обмеження ключа на наявній таблиці, і
 * ті самі перевірки в іменах цілі, які план може порахувати до кроків.
 */
export function withRegisterChecks(
  steps: readonly PlanStep[],
  registers: readonly RegisterKeyContract[],
  p: RegisterTarget
): { steps: PlanStep[]; countable: RegisterCheck[] } {
  const created = createdByPlan(steps)
  const existing = registers.filter(
    (r) => !created.tables.has(tableKey(r.table.schema, r.table.name))
  )
  const countable: RegisterCheck[] = []
  const fills = steps.flatMap((step) => step.backfill ?? [])
  const guarded = steps.map((step) => {
    const checks = existing
      .flatMap((r) => checksOf(step, r))
      .map((check) => {
        const live = onLiveTable(check.check, check.on, p, fills)
        const target = {
          table: relation(p.names.table(check.check.table)),
          ...(live === undefined ? {} : { show: registerRowsSql(live) }),
        }
        const { schema, name } = check.check.table
        if (
          live !== undefined &&
          p.judged?.has(tableKey(schema, name)) !== true
        )
          countable.push({ ...live, target })
        return { ...check.check, target }
      })
    return checks.length === 0 ? step : { ...step, registers: checks }
  })
  return { steps: guarded, countable }
}

/** Перевірка в іменах кроку; `on` — умова періоду над колонкою з іншим іменем. */
interface StepCheck {
  check: Check
  on: (column: string) => string
}

function checksOf(step: PlanStep, r: RegisterKeyContract): StepCheck[] {
  const table = { schema: r.table.schema, name: r.table.name }
  const { subordinate, period, key } = r
  const places = (name: string): boolean =>
    step.produced.some(
      (o) =>
        o.kind === "constraint" &&
        o.schema === table.schema &&
        o.table === table.name &&
        o.name === name
    )
  const checks: StepCheck[] = []
  if (period !== undefined && places(period.constraint))
    checks.push({
      check: {
        table,
        subordinate,
        count: "untruncated",
        column: period.column,
        expression: period.expression,
        periodicity: period.periodicity,
        timezone: period.timezone,
      },
      on: period.on,
    })
  if (key !== undefined && places(key.constraint))
    checks.push({
      check: { table, subordinate, count: "duplicates", columns: key.columns },
      on: (column) => column,
    })
  return checks
}

/**
 * Перевірка, яку план може порахувати на цілі до кроків. Решту рахує лише
 * раннер, перед самим обмеженням: default, який дістане нова чи порожня
 * колонка (він буває різним у кожного рядка), і період, що змінює тип. Нову колонку без default ключ не
 * враховує: вона порожня в усіх рядків. Кроків даних промоції тут не буває:
 * вони адресують рядки одноколонковим первинним ключем, а прийняту таблицю з
 * таким ключем план у регістр відомостей не пускає.
 */
function onLiveTable(
  check: Check,
  on: StepCheck["on"],
  p: RegisterTarget,
  fills: readonly Pick<BackfillFacts, "table" | "column">[]
): Check | undefined {
  const find = (model: CatalogModel, t: Table) =>
    model.tables.find((x) => x.schema === t.schema && x.name === t.name)
  const table = p.names.table(check.table)
  const live = find(p.live, table)
  const desired = find(p.desired, check.table)
  if (live === undefined || desired === undefined) return undefined
  const columns = check.count === "duplicates" ? check.columns : [check.column]
  const read = columns.map((name) => {
    const before = p.names.column(check.table, name)
    return {
      name: before,
      live: live.columns.find((c) => c.name === before),
      desired: desired.columns.find((c) => c.name === name),
      filled: fills.some(
        (f) =>
          f.column === name &&
          f.table.schema === check.table.schema &&
          f.table.name === check.table.name
      ),
    }
  })
  if (
    read.some(
      (c) =>
        c.filled || (c.live === undefined && c.desired?.default !== undefined)
    )
  )
    return undefined
  if (check.count === "duplicates")
    return {
      ...check,
      table,
      columns: read.flatMap((c) => (c.live === undefined ? [] : [c.name])),
    }
  const [period] = read
  return period?.live === undefined || period.live.type !== period.desired?.type
    ? undefined
    : { ...check, table, column: period.name, expression: on(period.name) }
}

/** Параметри відмови, однакові для плану й `apply`. */
export function registerCheckParams(c: RegisterCheck, rows: number) {
  return {
    table: c.target.table,
    rows,
    ...(c.target.show === undefined ? {} : { show: c.target.show }),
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

/**
 * Рядки цілі, на яких упало б обмеження ключа запису регістра, — відмови плану.
 * Без таких кроків ціль не читається.
 */
export async function registerRefusals(
  reader: ApplyDatabase,
  target: DbConnection,
  checks: readonly RegisterCheck[]
): Promise<EngineDiagnostic[]> {
  if (checks.length === 0) return []
  return reader.transaction(target, "rollback", async (tx) => {
    let current: RegisterCheck | undefined
    try {
      return await withLocalSettings(tx, BACKFILL_SETTINGS, async () => {
        const refusals: EngineDiagnostic[] = []
        for (const check of checks) {
          current = check
          const rows = await countRegisterCheck(tx, check)
          if (rows > 0) refusals.push(registerRefusal(check, rows))
        }
        return refusals
      })
    } catch (error) {
      if (!(error instanceof ApplyDbError) || current === undefined) throw error
      return [
        applyDiagnostic("plan.register-count-failed", "error", {
          table: current.target.table,
          sqlstate: error.sqlstate ?? "unknown",
          error: error.message,
        }),
      ]
    }
  })
}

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
