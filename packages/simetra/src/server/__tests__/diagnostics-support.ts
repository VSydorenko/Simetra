import {
  causeOf,
  diagnosticEventSchema,
  sqlstateOf,
  type DiagnosticEvent,
  type DiagnosticRecord,
} from "simetra/model"
import { expect, vi } from "vitest"

/**
 * Приймач журналу тестів: кожен пакет — один виклик `vi.fn`, і кожна подія
 * пакета проходить схему T0 (невалідна подія — кидок у тесті, а не в
 * приймачі, чиї збої рантайм поглинає).
 */
export const recordingSink = () =>
  vi.fn<(records: readonly DiagnosticRecord[]) => void>()

type Sink = ReturnType<typeof recordingSink>

/** Причина в зіставній формі: вид і текст (стек залежить від місця створення). */
export const causeShape = (value: unknown) => {
  const cause = causeOf(value)
  return { kind: cause.kind, message: cause.message }
}

/**
 * Запис у зіставній формі (Р-368-16): ім'я, спроба, поля, які заповнює
 * оболонка (`database`, `object`, `phase`), і причина; `eventId`, `callId`,
 * `time` випадкові й не порівнюються.
 */
export interface Shape {
  name: string
  attempt?: number
  database?: DiagnosticEvent["database"]
  object?: string
  phase?: number
  cause?: { kind: string; message: string }
}

const shapeOf = ({ event, cause }: DiagnosticRecord): Shape => {
  diagnosticEventSchema.parse(event)
  const { name, attempt, database, object, phase } = event
  return {
    name,
    ...(attempt === undefined ? {} : { attempt }),
    ...(database === undefined ? {} : { database }),
    ...(object === undefined ? {} : { object }),
    ...(phase === undefined ? {} : { phase }),
    ...(cause === undefined
      ? {}
      : { cause: { kind: cause.kind, message: cause.message } }),
  }
}

const textOf = (value: unknown, key: string): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined
  const field: unknown = (value as Record<string, unknown>)[key]
  return typeof field === "string" ? field : undefined
}

/**
 * Група `database`, якої чекаємо від кинутого значення: SQLSTATE (предикат
 * T0) і рядкові ідентифікатори — незалежно від будівника T3.
 */
export const databaseGroupOf = (raw: unknown): DiagnosticEvent["database"] => {
  const group: Record<string, string> = {}
  const sqlstate = sqlstateOf(raw)
  if (sqlstate !== undefined) group.sqlstate = sqlstate
  for (const key of ["schema", "table", "column", "constraint"]) {
    const value = textOf(raw, key)
    if (value !== undefined) group[key] = value
  }
  return group
}

/** Пакети приймача: кожен — записи одного виклику, у зіставній формі. */
export const batchesOf = (sink: Sink): Shape[][] =>
  sink.mock.calls.map(([records]) => records.map(shapeOf))

/** Усі записи приймача підряд, у зіставній формі. */
export const shapesOf = (sink: Sink): Shape[] => batchesOf(sink).flat()

/** Усі записи приймача як є (подія пройшла схему). */
export const recordsOf = (sink: Sink): DiagnosticRecord[] =>
  sink.mock.calls.flatMap(([records]) => {
    for (const { event } of records) diagnosticEventSchema.parse(event)
    return [...records]
  })

/** Очікуваний запис: ім'я, спроба (якщо є) і причина з кинутого значення. */
export const shape = (
  name: string,
  options: { attempt?: number; error?: unknown } = {}
): Shape => ({
  name,
  ...(options.attempt === undefined ? {} : { attempt: options.attempt }),
  ...("error" in options ? { cause: causeShape(options.error) } : {}),
})

/**
 * `runtime.database-error` спроби `attempt`: група `database` з кинутого
 * значення, причина з нього ж.
 */
export const databaseError = (error: unknown, attempt = 1): Shape => ({
  ...shape("runtime.database-error", { attempt, error }),
  database: databaseGroupOf(error),
})

/** Об'єкт і номер фази хука: точні значення перевіряє окремий тест хуків. */
type HookPlace = { object?: string; phase?: number }
const placeOf = ({ object, phase }: HookPlace) => ({
  object: object ?? (expect.any(String) as string),
  phase: phase ?? (expect.any(Number) as number),
})

/** `runtime.hook-error` спроби `attempt` з причиною з `error`. */
export const hookError = (
  error: unknown,
  attempt = 1,
  place: HookPlace = {}
): Shape => ({
  ...shape("runtime.hook-error", { attempt, error }),
  ...placeOf(place),
})

/**
 * Аномалія спроби `attempt`: `runtime.database-error`, причина — виняток
 * (текст задає місце, що її виявило).
 */
export const anomaly = (attempt = 1): Shape => ({
  name: "runtime.database-error",
  attempt,
  database: {},
  cause: expect.objectContaining({ kind: "exception" }) as Shape["cause"],
})

/** Виняток хука чи зловживання `ctx` спроби `attempt`: причина — виняток. */
export const hookFailure = (attempt = 1, place: HookPlace = {}): Shape => ({
  name: "runtime.hook-error",
  attempt,
  ...placeOf(place),
  cause: expect.objectContaining({ kind: "exception" }) as Shape["cause"],
})
