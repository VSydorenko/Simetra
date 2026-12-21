import { afterEach, describe, expect, it, vi } from "vitest"
import { s3ConfigOf } from "./s3"

describe("s3ConfigOf postgres", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("takes the Garage S3 endpoint from the stack index on each call", () => {
    vi.stubEnv("SIMETRA_STACK", undefined)
    expect(s3ConfigOf("postgres").endpoint).toBe("http://127.0.0.1:3900")
    vi.stubEnv("SIMETRA_STACK", "2")
    expect(s3ConfigOf("postgres").endpoint).toBe("http://127.0.0.1:3910")
  })
})
