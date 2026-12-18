import {
  causeOf,
  diagnosticEventSchema,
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
 * Запис у зіставній формі (Р-368-16): ім'я, спроба й причина; `eventId`,
 * `callId`, `time` випадкові й не порівнюються.
 */
export interface Shape {
  name: string
  attempt?: number
  cause?: { kind: string; message: string }
}

const shapeOf = ({ event, cause }: DiagnosticRecord): Shape => {
  diagnosticEventSchema.parse(event)
  return {
    name: event.name,
    ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
    ...(cause === undefined
      ? {}
      : { cause: { kind: cause.kind, message: cause.message } }),
  }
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

/** `runtime.database-error` спроби `attempt` з причиною з `error`. */
export const databaseError = (error: unknown, attempt = 1) =>
  shape("runtime.database-error", { attempt, error })

/** `runtime.hook-error` спроби `attempt` з причиною з `error`. */
export const hookError = (error: unknown, attempt = 1) =>
  shape("runtime.hook-error", { attempt, error })

/**
 * Аномалія спроби `attempt`: `runtime.database-error`, причина — виняток
 * (текст задає місце, що її виявило).
 */
export const anomaly = (attempt = 1): Shape => ({
  name: "runtime.database-error",
  attempt,
  cause: expect.objectContaining({ kind: "exception" }) as Shape["cause"],
})

/** Виняток хука чи зловживання `ctx` спроби `attempt`: причина — виняток. */
export const hookFailure = (attempt = 1): Shape => ({
  name: "runtime.hook-error",
  attempt,
  cause: expect.objectContaining({ kind: "exception" }) as Shape["cause"],
})
