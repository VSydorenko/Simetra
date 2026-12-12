import { describe, expect, it, vi } from "vitest"
import { markHydrated } from "../hydration"

describe("markHydrated", () => {
  it('sets data-hydrated="true" on the document element, once per call', () => {
    const setAttribute = vi.fn()
    markHydrated({ documentElement: { setAttribute } })
    expect(setAttribute).toHaveBeenCalledOnce()
    expect(setAttribute).toHaveBeenCalledWith("data-hydrated", "true")
  })
})
