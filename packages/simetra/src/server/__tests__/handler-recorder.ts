import type { DiagnosticRecord, DiagnosticSink } from "simetra/model"

/**
 * Приймач-збирач обробника даних: записи в порядку доставки. `causes` — лише
 * причини дефектів (текст винятку живе тільки в `cause`, Р-Ж3-3).
 */
export function handlerRecorder() {
  const records: DiagnosticRecord[] = []
  const diagnostics: DiagnosticSink = (batch) => {
    records.push(...batch)
  }
  return {
    records,
    diagnostics,
    causes: () =>
      records.flatMap((r) => (r.cause === undefined ? [] : [r.cause])),
    events: (name = "data.request") =>
      records.map((r) => r.event).filter((e) => e.name === name),
  }
}

/** Обгортка рантайму, чий `withRequest` віддає ту саму обгортку: підміни не губляться. */
export function viewKeeping<T extends { withRequest: (c: never) => unknown }>(
  runtime: T,
  fake: Partial<T>
): T {
  const double: T = {
    ...runtime,
    ...fake,
    withRequest: () => double,
  }
  return double
}
