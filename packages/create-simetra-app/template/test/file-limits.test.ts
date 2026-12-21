// Ліміти host-а на процес (Р-ПГ5Б-12): слот і бюджет звільняє лише перший
// виклик `Release`; маршрут кличе його у `finally`, і повтор не має звільнити
// чужий резерв
import { afterEach, describe, expect, it, vi } from "vitest"
import { reserveUpload, uploadPeakBytes } from "../src/server/file-limits"

afterEach(() => vi.unstubAllEnvs())

describe("file limits", () => {
  it("counts the peak of one upload as twice its size", () => {
    expect(uploadPeakBytes(1000)).toBe(2000)
  })

  it("releases a reserve once: a second call frees nothing", async () => {
    vi.stubEnv("SIMETRA_FILES_CONCURRENT_UPLOADS", "1")
    vi.stubEnv("SIMETRA_FILES_BUFFER_BUDGET_BYTES", "100")
    const first = await reserveUpload("a", 60)
    expect(first).toBeTypeOf("function")
    first!()
    const held = await reserveUpload("a", 60)
    expect(held).toBeTypeOf("function")
    first!()
    // Повтор першого `Release` не звільнив `held`: ні слота, ні бюджету
    expect(await reserveUpload("a", 1)).toBeUndefined()
    expect(await reserveUpload("b", 60)).toBeUndefined()
    held!()
    const other = await reserveUpload("b", 60)
    expect(other).toBeTypeOf("function")
    other!()
  })
})
