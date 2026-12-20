import { describe, expect, it } from "vitest"
import {
  FILTER_DEPTH_MAX,
  FILTER_IN_MAX,
  FILTER_NODES_MAX,
} from "../runtime/read"
import { codeNameSchema, iconNameSchema } from "../schemas/identity"
import { jsonScalarOrListSchema } from "../schemas/value-type"
import { visibleWhenSchema } from "../schemas/visible-when"

const leaf = (value: unknown = "x") => ({ attribute: "kind", op: "eq", value })
const nested = (depth: number): unknown =>
  depth === 1 ? leaf() : { not: nested(depth - 1) }

const issuesOf = (value: unknown) => {
  const parsed = visibleWhenSchema.safeParse(value)
  return parsed.success ? [] : parsed.error.issues
}
const rulesOf = (value: unknown) =>
  issuesOf(value).map((i) => (i.code === "custom" ? i.params?.rule : i.code))

describe("visibleWhen", () => {
  it.each<[string, unknown]>([
    ["leaf", leaf()],
    ["isNull", { attribute: "kind", op: "isNull" }],
    ["in", { attribute: "kind", op: "in", value: ["a", 1, true] }],
    ["tree", { and: [leaf(), { or: [leaf(1), { not: leaf(false) }] }] }],
    ["max depth", nested(FILTER_DEPTH_MAX)],
  ])("accepts %s", (_, value) => {
    expect(issuesOf(value)).toEqual([])
  })

  // Б1: лише дані.
  it.each<[string, unknown]>([
    ["expr key", { expr: "a > 1" }],
    ["fn key", { fn: "x => true" }],
    ["js key", { js: "return true" }],
    ["string instead of tree", "kind == 'x'"],
    ["and with extra key", { and: [leaf()], js: "1" }],
    ["leaf with extra key", { ...leaf(), expr: "1" }],
    ["unknown op", { attribute: "kind", op: "matches", value: "x" }],
  ])("rejects non-data node: %s", (_, value) => {
    expect(issuesOf(value).length).toBeGreaterThan(0)
  })

  it("reports an unknown key as unrecognized_keys at any depth", () => {
    const issues = issuesOf({ and: [{ not: { ...leaf(), js: "1" } }] })
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({
      code: "unrecognized_keys",
      keys: ["js"],
      path: ["and", 0, "not"],
    })
  })

  // Б2: значення — скаляр JSON.
  it.each<[string, unknown]>([
    ["object value", leaf({ fn: "() => 1" })],
    ["pair object", leaf({ from: 1, to: 2 })],
    ["nested array in", { attribute: "k", op: "in", value: [["a"]] }],
    ["object in list", { attribute: "k", op: "in", value: [{ a: 1 }] }],
    ["array for eq", leaf(["a"])],
  ])("rejects non-scalar value: %s", (_, value) => {
    expect(issuesOf(value).length).toBeGreaterThan(0)
  })

  it.each<[string, unknown]>([
    ["eq null", leaf(null)],
    ["ne null", { attribute: "k", op: "ne", value: null }],
    ["in with null", { attribute: "k", op: "in", value: ["a", null] }],
    ["isNull with value", { attribute: "k", op: "isNull", value: true }],
    ["eq without value", { attribute: "k", op: "eq" }],
    ["empty in", { attribute: "k", op: "in", value: [] }],
    [
      "in past the bound",
      {
        attribute: "k",
        op: "in",
        value: Array.from({ length: FILTER_IN_MAX + 1 }, (_, i) => i),
      },
    ],
  ])("refuses with the value rule: %s", (_, value) => {
    expect(rulesOf(value)).toEqual(["condition.value-invalid"])
  })

  it("refuses a tree past the depth and node bounds before parsing it", () => {
    expect(rulesOf(nested(FILTER_DEPTH_MAX + 1))).toEqual(["condition.limits"])
    expect(
      rulesOf({ and: Array.from({ length: FILTER_NODES_MAX }, () => leaf()) })
    ).toEqual(["condition.limits"])
    // Вороже дерево не доходить до рекурсивного розбору: сторожовий ключ на
    // кожному рівні дав би unrecognized_keys, якби межу перевіряли після.
    const hostile = (depth: number): unknown =>
      depth === 1
        ? { ...leaf(), bogus: 1 }
        : { not: hostile(depth - 1), bogus: 1 }
    // Одразу за межею: розбір дав би unrecognized_keys, а не переповнення стеку.
    expect(rulesOf(hostile(FILTER_DEPTH_MAX + 1))).toEqual(["condition.limits"])
    expect(rulesOf(hostile(5000))).toEqual(["condition.limits"])
  })
})

describe("jsonScalarOrListSchema", () => {
  it.each([["a"], [1], [true], [null], [["a", 1, null]]])("accepts %j", (v) => {
    expect(jsonScalarOrListSchema.safeParse(v).success).toBe(true)
  })
  it.each<[unknown]>([
    [{}],
    [{ a: 1 }],
    [[[1]]],
    [[{}]],
    [() => 1],
    [undefined],
  ])("rejects %j", (v) => {
    expect(jsonScalarOrListSchema.safeParse(v).success).toBe(false)
  })
})

// Б7: ім'я коду — ідентифікатор.
describe("codeNameSchema", () => {
  it.each(["handler", "openCard", "a1"])("accepts %s", (v) => {
    expect(codeNameSchema.safeParse(v).success).toBe(true)
  })
  it.each([
    "../x",
    "a/b",
    "a.b",
    "https://x",
    "Handler",
    "a_b",
    "",
    "x".repeat(65),
  ])("rejects %s", (v) => {
    expect(codeNameSchema.safeParse(v).success).toBe(false)
  })
})

// Б4: іконка — ідентифікатор.
describe("iconNameSchema", () => {
  it.each(["file", "file-text", "a1-b2"])("accepts %s", (v) => {
    expect(iconNameSchema.safeParse(v).success).toBe(true)
  })
  it.each([
    "javascript:alert(1)",
    "https://x/a.svg",
    "<svg onload=1>",
    "data:image/png;base64,AA",
    "File",
    "a--b",
    "-a",
    "",
  ])("rejects %s", (v) => {
    expect(iconNameSchema.safeParse(v).success).toBe(false)
  })
})
