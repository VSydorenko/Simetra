import {
  causeOf,
  type DiagnosticEvent,
  type DiagnosticSink,
} from "simetra/model"
import { diagnosticEventBase, emitDiagnostic } from "simetra/server"

/**
 * Подія ядра: лише ім'я й рівень, без значень; кинуте значення — у причині
 * для оператора. Простір `host.`: процес, пул і ключі належать host-у.
 */
export function emitHostEvent(
  sink: DiagnosticSink,
  name: `host.agent-oauth-${string}`,
  severity: DiagnosticEvent["severity"],
  error?: unknown
): void {
  const event = { ...diagnosticEventBase(), name, severity }
  emitDiagnostic(
    sink,
    error === undefined ? { event } : { event, cause: causeOf(error) }
  )
}
