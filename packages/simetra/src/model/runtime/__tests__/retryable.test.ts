import { describe, expect, it } from "vitest"
import { RETRYABLE_CODES, isRetryableCode } from "../errors"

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
