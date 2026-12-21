import { afterEach, describe, expect, it, vi } from "vitest"
import { fileStore } from "../src/server/files"

afterEach(() => vi.unstubAllEnvs())

const NAMES = [
  "SIMETRA_S3_ENDPOINT",
  "SIMETRA_S3_BUCKET",
  "SIMETRA_S3_ACCESS_KEY_ID",
  "SIMETRA_S3_SECRET_ACCESS_KEY",
  "SIMETRA_S3_REGION",
]

describe("fileStore", () => {
  it("is undefined without the S3 variables, so the routes can refuse", () => {
    for (const name of NAMES) vi.stubEnv(name, undefined)
    expect(fileStore()).toBeUndefined()
  })

  it("builds the store once per configuration, without a network call", () => {
    vi.stubEnv("SIMETRA_S3_ENDPOINT", "http://127.0.0.1:1")
    vi.stubEnv("SIMETRA_S3_BUCKET", "files")
    vi.stubEnv("SIMETRA_S3_ACCESS_KEY_ID", "id")
    vi.stubEnv("SIMETRA_S3_SECRET_ACCESS_KEY", "secret")
    vi.stubEnv("SIMETRA_S3_REGION", "garage")
    const first = fileStore()
    expect(first).toBeDefined()
    expect(fileStore()).toBe(first)
    vi.stubEnv("SIMETRA_S3_BUCKET", "other")
    expect(fileStore()).not.toBe(first)
  })

  it("throws on a partial set", () => {
    for (const name of NAMES) vi.stubEnv(name, undefined)
    vi.stubEnv("SIMETRA_S3_BUCKET", "files")
    expect(() => fileStore()).toThrow(/files-config-incomplete/)
  })
})
