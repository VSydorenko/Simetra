import { describe, expect, it } from "vitest"
import type { RowView } from "simetra/data"
import { draftOwner, valueShow } from "../basis"

describe("заборона показу", () => {
  const LIVE: RowView = {
    key: "k",
    version: 1,
    values: { title: "secret" },
    state: "synced",
    stale: false,
    staleFields: [],
    fields: {},
  }
  const HIDDEN: RowView = { key: "k", state: "hidden" }
  const REMOVED: RowView = { key: "k", state: "removed" }

  it.each<[string, RowView | undefined, boolean, ReturnType<typeof valueShow>]>(
    [
      ["живий рядок", LIVE, false, { state: "shown", row: LIVE }],
      ["ще не прочитано", undefined, false, { state: "shown", row: undefined }],
      ["hidden", HIDDEN, false, { state: "hidden" }],
      ["removed", REMOVED, false, { state: "purged" }],
      ["purged над живим рядком", LIVE, true, { state: "purged" }],
      ["purged сильніший за hidden", HIDDEN, true, { state: "purged" }],
    ]
  )("%s", (_, row, purged, show) => {
    expect(valueShow({ row, purged })).toEqual(show)
  })
})

describe("тотожність власника", () => {
  const a = {}
  const b = {}

  it("той самий рантайм, об'єкт і ключ — той самий власник", () => {
    expect(draftOwner(a, "catalog.task", "1")).toBe(
      draftOwner(a, "catalog.task", "1")
    )
  })

  it.each<[string, string]>([
    ["рантайм", draftOwner(b, "catalog.task", "1")],
    ["об'єкт", draftOwner(a, "catalog.note", "1")],
    ["ключ", draftOwner(a, "catalog.task", "2")],
  ])("інший %s — інший власник", (_, other) => {
    expect(other).not.toBe(draftOwner(a, "catalog.task", "1"))
  })
})
