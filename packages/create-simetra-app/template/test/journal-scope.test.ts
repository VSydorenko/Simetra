import { describe, expect, it, vi } from "vitest"

// Р-Ж4-15 через публічний шов: `emitDiagnostic` — єдиний вихід доставки, а
// поведінку буфера області виклику вже доводять тести T3. Тут перевіряється,
// що виробник шаблону доставляє лише ним і сам приймач не кличе.
vi.mock("simetra/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("simetra/server")>()),
  emitDiagnostic: vi.fn(),
}))

const { emitDiagnostic } = await import("simetra/server")
const { createJournal } = await import("../src/server/journal")

describe("the template producers deliver through emitDiagnostic (Р-Ж4-15)", () => {
  it("host() hands its record to emitDiagnostic with the journal sink and does not call the sink itself", () => {
    const write = vi.fn()
    const journal = createJournal({ env: {}, write })
    vi.mocked(emitDiagnostic).mockClear()
    journal.host("host.probe", "info", { code: "command.invalid" })
    expect(emitDiagnostic).toHaveBeenCalledTimes(1)
    const [sink, record] = vi.mocked(emitDiagnostic).mock.calls[0]!
    expect(sink).toBe(journal.sink)
    expect(record.event).toMatchObject({ name: "host.probe", source: "server" })
    // emitDiagnostic замінено: якщо виробник кличе приймач сам, `write` бачив би рядок
    expect(write).not.toHaveBeenCalled()
  })

  it("journal.full-mode at start goes the same way", () => {
    const write = vi.fn()
    vi.mocked(emitDiagnostic).mockClear()
    const journal = createJournal({ env: { SIMETRA_JOURNAL_FULL: "1" }, write })
    expect(emitDiagnostic).toHaveBeenCalledTimes(1)
    const [sink, record] = vi.mocked(emitDiagnostic).mock.calls[0]!
    expect(sink).toBe(journal.sink)
    expect(record.event.name).toBe("journal.full-mode")
    expect(write).not.toHaveBeenCalled()
  })
})
