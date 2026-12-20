import type { DiagnosticRecord } from "simetra/model"
import { describe, expect, it } from "vitest"
import { emitDiagnostic as internal } from "../call-scope"
import { emitDiagnostic } from "../index"

// Р-Ж4-15: публічний `emitDiagnostic` — той самий вихід доставки, що й у
// буфера виклику, а не друга копія: шаблон хоста доставляє лише ним.
describe("emitDiagnostic of simetra/server", () => {
  it("is the one delivery function of call-scope, not a copy", () => {
    expect(emitDiagnostic).toBe(internal)
  })

  it("outside a call scope hands the record to the sink and swallows a failing sink", () => {
    const record: DiagnosticRecord = {
      event: {
        schema: 1,
        eventId: "00000000-0000-4000-8000-000000000001",
        time: "2026-12-20T10:00:00.000Z",
        name: "host.probe",
        severity: "info",
        source: "server",
      },
    }
    const seen: DiagnosticRecord[][] = []
    emitDiagnostic((records) => void seen.push([...records]), record)
    expect(seen).toEqual([[record]])
    expect(() =>
      emitDiagnostic(() => {
        throw new Error("sink down")
      }, record)
    ).not.toThrow()
  })
})
