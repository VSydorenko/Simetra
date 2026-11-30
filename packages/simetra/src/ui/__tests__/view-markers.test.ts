import { describe, expect, it } from "vitest"
import type { RowState } from "../../data/store/types"
import { viewMarkers, viewStateOf, writesOf } from "../view-markers"

const rows = (...states: RowState[]) => states.map((state) => ({ state }))

describe("data-view-state", () => {
  it.each([
    ["loading", "loading"],
    ["refreshing", "refreshing"],
    ["ready", "ready"],
    ["error", "ready"],
    ["purged", "ready"],
  ] as const)("selection %s → %s", (status, expected) => {
    expect(viewStateOf(status)).toBe(expected)
  })
})

describe("data-writes", () => {
  it("is idle with no rows and with rows that wait for no write", () => {
    expect(writesOf([])).toBe("idle")
    expect(
      writesOf(rows("synced", "stale", "failed", "conflict", "removed"))
    ).toBe("idle")
  })

  it.each(["pending", "unknown"] as const)(
    "is pending when one row is %s",
    (state) => {
      expect(writesOf(rows("synced", state, "synced"))).toBe("pending")
    }
  )

  it("viewMarkers gives both attributes", () => {
    expect(viewMarkers("refreshing", rows("pending"))).toEqual({
      "data-view-state": "refreshing",
      "data-writes": "pending",
    })
  })
})
