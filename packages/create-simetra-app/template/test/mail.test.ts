import { afterEach, describe, expect, it, vi } from "vitest"
import { useJournalCapture } from "./journal-capture"
import { journal } from "../src/server/journal"
import { mailTransport } from "../src/server/mail-dev"
import { appMailTransport } from "../src/server/mail"

// Повний режим: найгірший випадок для І4 — причини вже серіалізуються
const captured = useJournalCapture(
  { SIMETRA_JOURNAL_FULL: "1" },
  { reset: false }
)

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("mail port (Р-D5-5)", () => {
  it("the template app has no transport", () => {
    expect(appMailTransport()).toBeUndefined()
  })

  it("outside production the letter goes to the process log", async () => {
    vi.stubEnv("NODE_ENV", "development")
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined)
    const transport = mailTransport()
    expect(transport).toBeDefined()
    await transport?.send({ to: "a@b.test", subject: "Code", text: "123456" })
    const logged = String(info.mock.calls[0]?.[0])
    expect(logged).toContain("a@b.test")
    expect(logged).toContain("123456")
  })

  // І4: лист розробки (з кодом входу) ніколи не йде в журнал
  it("the dev letter adds no record to the journal, also in the full mode", async () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.spyOn(console, "info").mockImplementation(() => undefined)
    // Контроль: шпигун бачить журнал процесу, а повний режим справді ввімкнено
    // (`journal.full-mode` видано на створенні), тож порожній приріст — не сліпота
    journal().host("host.probe", "info")
    expect(captured.named("journal.full-mode")).toHaveLength(1)
    expect(captured.named("host.probe")).toHaveLength(1)
    const before = captured.lines.length
    await mailTransport()?.send({
      to: "a@b.test",
      subject: "Code",
      text: "123456",
    })
    expect(captured.lines).toHaveLength(before)
    expect(JSON.stringify(captured.lines)).not.toContain("123456")
  })

  it("in production there is no fallback transport", () => {
    vi.stubEnv("NODE_ENV", "production")
    expect(mailTransport()).toBeUndefined()
  })
})
