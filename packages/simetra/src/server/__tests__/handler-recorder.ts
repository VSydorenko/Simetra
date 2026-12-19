import type { DiagnosticRecord, DiagnosticSink } from "simetra/model"
import { fullSink, recordsOf } from "./diagnostics-support"

/**
 * Приймач-збирач обробника даних поверх `fullSink` + `recordsOf`: кожна подія
 * проходить схему. `causes` — лише причини дефектів (текст винятку живе тільки
 * в `cause`, Р-Ж3-3). `records` — живий вигляд: читається в момент звернення.
 */
export function handlerRecorder() {
  const sink = fullSink()
  return {
    get records(): DiagnosticRecord[] {
      return recordsOf(sink)
    },
    diagnostics: sink as DiagnosticSink,
    causes: () =>
      recordsOf(sink).flatMap((r) => (r.cause === undefined ? [] : [r.cause])),
    events: (name = "data.request") =>
      recordsOf(sink)
        .map((r) => r.event)
        .filter((e) => e.name === name),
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
