import type { DiagnosticSink } from "simetra/model"

/**
 * The default sink of T3: every `warn` and `error` event as one JSON line on
 * `console.error`, without the operator cause.
 */
export const defaultSink: DiagnosticSink = (records) => {
  for (const { event } of records) {
    if (event.severity === "warn" || event.severity === "error") {
      console.error(JSON.stringify(event))
    }
  }
}
