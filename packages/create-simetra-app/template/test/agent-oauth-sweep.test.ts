import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { startSweepTimer } from "../src/server/agent-oauth/store"
import { useJournalCapture } from "./journal-capture"

// Повний режим: текст збою прибирання — лише в причині події
const journal = useJournalCapture(
  { SIMETRA_JOURNAL_FULL: "1" },
  { reset: false }
)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
})
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("the sweep timer", () => {
  it("skips a tick while a sweep runs and stops on demand", async () => {
    let finish!: () => void
    const sweep = vi.fn(
      () => new Promise<void>((resolve) => (finish = resolve))
    )
    const stop = startSweepTimer(sweep, 1000)
    await vi.advanceTimersByTimeAsync(1000)
    await vi.advanceTimersByTimeAsync(1000)
    expect(sweep).toHaveBeenCalledTimes(1)
    finish()
    await vi.advanceTimersByTimeAsync(1000)
    expect(sweep).toHaveBeenCalledTimes(2)
    finish()
    stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(sweep).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("journals host.agent-oauth-sweep for a failed sweep and keeps ticking", async () => {
    const sweep = vi.fn(() => Promise.reject(new Error("db down")))
    const stop = startSweepTimer(sweep, 1000)
    await vi.advanceTimersByTimeAsync(2000)
    expect(sweep).toHaveBeenCalledTimes(2)
    expect(journal.named("host.agent-oauth-sweep")).toMatchObject([
      { SeverityText: "ERROR", Attributes: { "cause.message": "db down" } },
      { SeverityText: "ERROR", Attributes: { "cause.message": "db down" } },
    ])
    stop()
  })
})
