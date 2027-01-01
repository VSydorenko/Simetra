import type { EngineDiagnostic } from "../engine"
import { applyDiagnostic } from "./diagnostic"
import type { RowFindings } from "./group-rows"
import { ApplyDbError, type ApplyTransaction } from "./port"
import type { RehearsalPhase } from "./rehearsal"
import { isRetryable } from "./retry"

/** Спільне для частин однієї спроби застосування: зупинка, фаза, сторожі сесії. */

/**
 * Зупинка спроби з діагностиками. Порт відкочує лише на винятку, тож кожна
 * відмова чи збій після `BEGIN` летить із `fn` цим винятком, а раннер ловить
 * його поза транзакцією.
 */
export class AttemptStop extends Error {
  constructor(
    readonly status: "refused" | "failed",
    readonly diagnostics: EngineDiagnostic[],
    readonly rows?: RowFindings
  ) {
    super(diagnostics.map((d) => d.message).join("; "))
    this.name = "AttemptStop"
  }
}

export const stop = (
  status: "refused" | "failed",
  code: Parameters<typeof applyDiagnostic>[0],
  params: Record<string, string | number> = {}
): AttemptStop =>
  new AttemptStop(status, [applyDiagnostic(code, "error", params)])

/**
 * Конфлікт блокувань (`lock_timeout`, deadlock) — єдине, на чому повторюється
 * спроба. Збій серіалізації (`40001`) перевірки тіл лише прокидають далі, а не
 * записують помилкою функції; під `READ COMMITTED` порту він не виникає, тож
 * раннер прокидає його сирим, як будь-яку іншу помилку бази.
 */
export const retryable = (error: unknown): boolean =>
  isRetryable(error) &&
  !(error instanceof ApplyDbError && error.sqlstate === "40001")

/**
 * Позначка фази репетиції: `step` — id наступного оператора. Поза
 * репетицією нічого не робить.
 */
export type Mark = (phase: RehearsalPhase, step?: string) => void

/** Рядки таблиці одиниці чи групи в старих іменах. */
export type TableRows = { schema: string; table: string; rows: number }

/**
 * За пулером на backend може лишитися сесійна тимчасова таблиця попереднього
 * клієнта з тим самим іменем: CTAS дав би сирий `42P07`, а читання
 * `pg_temp.<ім'я>` — чужі рядки.
 */
export async function freeTempName(
  tx: ApplyTransaction,
  name: string
): Promise<void> {
  const [slot] = await tx.query<{ taken: boolean }>(
    "SELECT pg_catalog.to_regclass($1) IS NOT NULL AS taken",
    [name]
  )
  if (slot === undefined) throw new Error("to_regclass returned no row")
  if (slot.taken) throw stop("refused", "apply.temp-name-taken", { name })
}

/**
 * Режим реплікації транзакції — лише `origin` (спека промоції
 * §7.2): у `replica` не спрацювали б ні внутрішні тригери FK (запис даних
 * обійшов би перевірку посилань), ні тригери носіїв (крок копій записав би
 * значення без перевиведення). План це вже бачив, але налаштування бази чи
 * ролі могло змінитися після нього, тож гарантія — тут.
 */
export async function requireOriginReplication(
  tx: ApplyTransaction
): Promise<void> {
  const [session] = await tx.query<{ role: string }>(
    "SELECT pg_catalog.current_setting('session_replication_role') AS role"
  )
  if (session === undefined) throw new Error("current_setting returned no row")
  if (session.role !== "origin")
    throw stop("refused", "apply.replication-role", { value: session.role })
}
