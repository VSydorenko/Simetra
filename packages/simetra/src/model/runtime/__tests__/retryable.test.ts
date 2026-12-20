import { describe, expect, it } from "vitest"
import { RETRYABLE_CODES, isRetryable, isRetryableCode } from "../errors"

describe("RETRYABLE_CODES", () => {
  it("is exactly the codes where the same input may pass later", () => {
    expect([...RETRYABLE_CODES].sort()).toEqual([
      "command.busy",
      "command.retry-exhausted",
      "command.timeout",
      "command.unavailable",
      "invitation.rate-limited",
    ])
  })

  it("leaves stale-client out: the client has to refresh first", () => {
    expect(isRetryableCode("command.stale-client")).toBe(false)
    expect(isRetryableCode("command.invalid")).toBe(false)
    expect(isRetryableCode("command.busy")).toBe(true)
  })
})

// Умова повтору запису: нічого не записано й код повторюваний. Кожна ознака —
// окремий рядок: друга не затуляє першої.
describe("isRetryable: not_applied and a retryable code", () => {
  it.each([
    [{ code: "command.unavailable", fate: "not_applied" }, true],
    [{ code: "command.busy", fate: "not_applied" }, true],
    [{ code: "command.unavailable", fate: "unknown" }, false],
    [{ code: "command.busy", fate: "applied" }, false],
    [{ code: "command.busy" }, false],
    [{ code: "command.invalid", fate: "not_applied" }, false],
    [{ code: "command.internal", fate: "not_applied" }, false],
    [{ code: "command.stale-client", fate: "not_applied" }, false],
  ] as const)("%o → %s", (error, expected) => {
    expect(isRetryable(error)).toBe(expected)
  })
})
