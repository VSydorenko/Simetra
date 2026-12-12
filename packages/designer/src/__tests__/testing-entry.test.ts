import { afterEach, describe, expect, it, vi } from "vitest"

describe("@simetrajs/designer/testing entry", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it("refuses to load in production with testing.production", async () => {
    vi.stubEnv("NODE_ENV", "production")
    await expect(import("../testing/index")).rejects.toMatchObject({
      name: "TestingError",
      code: "testing.production",
    })
  })

  it("loads outside production and exports TestingError with a code", async () => {
    vi.stubEnv("NODE_ENV", "test")
    const { TestingError } = await import("../testing/index")
    const error = new TestingError("testing.x", "boom")
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe("testing.x")
  })
})
