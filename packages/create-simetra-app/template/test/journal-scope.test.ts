import type { DiagnosticRecord } from "simetra/model"
import { diagnosticEventBase } from "simetra/server"
import { describe, expect, it, vi } from "vitest"
import { inCall } from "../../../simetra/src/server/call-scope"
import { createJournal } from "../src/server/journal"

// Р-Ж4-15: `host()` — виробник поза T3: усередині області виклику його запис
// іде в буфер області й виходить пакетом разом з `runtime.call`; приймач
// журналу (тут — рядок stdout) у цей час не кличеться.
describe("host() inside a runtime call scope", () => {
  it("waits for the packet of the call and does not reach the journal sink directly", async () => {
    const write = vi.fn()
    const { host } = createJournal({ env: {}, write })
    const outer = vi.fn<(records: readonly DiagnosticRecord[]) => void>()
    await inCall(
      outer,
      async () => {
        host("host.probe", "info", { code: "command.invalid" })
        expect(outer).not.toHaveBeenCalled()
      },
      { method: "read" }
    )
    expect(write).not.toHaveBeenCalled()
    expect(outer).toHaveBeenCalledTimes(1)
    expect(outer.mock.calls[0]![0].map(({ event }) => event.name)).toEqual([
      "host.probe",
      "runtime.call",
    ])
  })

  // Р-Ж4-17: основа одна — `host.*` і `runtime.call` мають однакові ключі основи
  it("carries the same base as runtime.call", async () => {
    const { host } = createJournal({ env: {}, write: vi.fn() })
    const outer = vi.fn<(records: readonly DiagnosticRecord[]) => void>()
    await inCall(outer, async () => host("host.probe", "info"), {
      method: "read",
    })
    const [probe, completion] = outer.mock.calls[0]![0].map(
      ({ event }) => event
    )
    const base = Object.keys(
      diagnosticEventBase({ requestId: completion!.requestId })
    )
    expect(Object.keys(probe!)).toEqual(
      expect.arrayContaining(base.filter((key) => key !== "requestId"))
    )
    expect(Object.keys(completion!)).toEqual(expect.arrayContaining(base))
    expect(probe).toMatchObject({ schema: 1, source: "server" })
  })
})
