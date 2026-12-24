import { describe, expect, it } from "vitest"
import type { RowView } from "simetra/data"
import {
  draftOwner,
  fieldEdit,
  valueShow,
  type FieldEdit,
  type FieldEditEvent,
} from "../basis"

type Edit = FieldEdit<string>

const OPEN: Edit = { base: "seen-first", value: "typed" }
const event = (
  type: "start" | "value",
  editable: boolean
): FieldEditEvent<string> => ({
  type,
  value: type === "start" ? "shown-now" : "entered",
  base: "seen-now",
  editable,
})

// Рядки 1, 2, 3, 3а і закриття — таблиця спеки відмови поля §5.5.
describe("фази правки поля", () => {
  it.each<[string, Edit | undefined, FieldEditEvent<string>, Edit | undefined]>(
    [
      [
        "початок: база й значення — показане зараз",
        undefined,
        event("start", true),
        { base: "seen-now", value: "shown-now" },
      ],
      [
        "початок нередагованого поля",
        undefined,
        event("start", false),
        undefined,
      ],
      ["повторний початок нічого не міняє", OPEN, event("start", true), OPEN],
      ["повторний початок дозволу не питає", OPEN, event("start", false), OPEN],
      [
        "значення: база лишається",
        OPEN,
        event("value", true),
        { base: "seen-first", value: "entered" },
      ],
      [
        "значення відкритої правки приймається й без дозволу",
        OPEN,
        event("value", false),
        { base: "seen-first", value: "entered" },
      ],
      [
        "значення без початку відкриває правку",
        undefined,
        event("value", true),
        { base: "seen-now", value: "entered" },
      ],
      [
        "значення нередагованого поля без правки",
        undefined,
        event("value", false),
        undefined,
      ],
      ["завершення", OPEN, { type: "finish" }, undefined],
      ["завершення без правки", undefined, { type: "finish" }, undefined],
    ]
  )("%s", (_, before, step, after) => {
    expect(fieldEdit(before, step)).toEqual(after)
  })

  it("правка порожнього значення — теж правка", () => {
    const empty = fieldEdit<undefined>(undefined, {
      type: "start",
      value: undefined,
      base: undefined,
      editable: true,
    })
    expect(empty).toBeDefined()
    expect(
      fieldEdit(empty, {
        type: "value",
        value: "x",
        base: undefined,
        editable: false,
      })
    ).toEqual({ base: undefined, value: "x" })
  })
})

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
