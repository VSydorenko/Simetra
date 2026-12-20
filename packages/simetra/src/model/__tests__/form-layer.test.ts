import { describe, expect, it } from "vitest"
import {
  FORM_LAYER_OPERATIONS_MAX,
  FORM_LAYER_STRING_MAX,
  FORM_LAYER_VALUES_MAX,
  FORM_LAYER_VERSION,
  formLayerSchema,
} from "../schemas/form-layer"

const A = "3f0c2a7e-1b2d-4c3e-9f4a-5b6c7d8e9f01"
const B = "4a1d3b8f-2c3e-4d4f-8a5b-6c7d8e9f0a12"
const C = "5b2e4c90-3d4f-4e50-9b6c-7d8e9f0a1b23"
const SYNTHETIC = `${A}#name`

const layer = (...operations: unknown[]) => ({
  version: FORM_LAYER_VERSION,
  operations,
})
const issuesOf = (value: unknown) => {
  const parsed = formLayerSchema.safeParse(value)
  return parsed.success ? [] : parsed.error.issues
}
const rulesOf = (value: unknown) =>
  issuesOf(value).map((i) => (i.code === "custom" ? i.params?.rule : i.code))

describe("form layer operations", () => {
  it.each<[string, unknown]>([
    ["hide", { op: "hide", element: A }],
    ["hide of a standard element", { op: "hide", element: SYNTHETIC }],
    ["move", { op: "move", element: A, into: B, after: C }],
    ["move without into and after", { op: "move", element: A }],
    ["move to the root, after a sibling", { op: "move", element: A, after: B }],
    ["collapse", { op: "collapse", element: A, value: true }],
    ["settings", { op: "settings", element: A, values: { n: 1, s: "x" } }],
    ["add an attribute", { op: "add", id: B, attribute: SYNTHETIC }],
    [
      "add a related list",
      {
        op: "add",
        id: B,
        relatedList: { object: C, attribute: A },
        into: A,
        after: C,
      },
    ],
    [
      "add a component",
      { op: "add", id: B, component: C, values: { k: null } },
    ],
  ])("accepts %s", (_, operation) => {
    expect(issuesOf(layer(operation))).toEqual([])
  })

  it("accepts an empty layer", () => {
    expect(issuesOf(layer())).toEqual([])
  })

  // Точна помилка: шлях і код issue, а не лише факт відмови.
  const pathAndCode = (operation: unknown) =>
    issuesOf(layer(operation)).map((i) => ({
      path: i.path.join("."),
      code: i.code,
    }))

  it.each<[string, unknown, string, string]>([
    [
      "a name instead of an id in hide",
      { op: "hide", element: "name" },
      "operations.0.element",
      "invalid_union",
    ],
    [
      "a bad into in move",
      { op: "move", element: A, into: "x" },
      "operations.0.into",
      "invalid_union",
    ],
    [
      "a bad after in move",
      { op: "move", element: A, after: "x" },
      "operations.0.after",
      "invalid_union",
    ],
    [
      "an unknown operation",
      { op: "rename", element: A },
      "operations.0.op",
      "invalid_union",
    ],
    [
      "an unknown key",
      { op: "hide", element: A, x: 1 },
      "operations.0",
      "unrecognized_keys",
    ],
    [
      "collapse without value",
      { op: "collapse", element: A },
      "operations.0.value",
      "invalid_type",
    ],
    [
      "an object value",
      { op: "settings", element: A, values: { k: {} } },
      "operations.0.values.k",
      "invalid_union",
    ],
    [
      "add without id",
      { op: "add", component: C },
      "operations.0.id",
      "invalid_type",
    ],
    [
      "add with an uppercase id",
      { op: "add", id: B.toUpperCase(), component: C },
      "operations.0.id",
      "custom",
    ],
    [
      "a bad attribute source",
      { op: "add", id: B, attribute: "name" },
      "operations.0.attribute",
      "invalid_union",
    ],
    [
      "a bad component source",
      { op: "add", id: B, component: "x" },
      "operations.0.component",
      "invalid_format",
    ],
    [
      "a bad related list object",
      { op: "add", id: B, relatedList: { object: "x", attribute: A } },
      "operations.0.relatedList.object",
      "invalid_format",
    ],
    [
      "a related list extra key",
      { op: "add", id: B, relatedList: { object: C, attribute: A, x: 1 } },
      "operations.0.relatedList",
      "unrecognized_keys",
    ],
  ])("rejects %s", (_, operation, path, code) => {
    expect(pathAndCode(operation)).toEqual([{ path, code }])
  })

  it.each<[string, unknown]>([
    ["no source", { op: "add", id: B }],
    ["two sources", { op: "add", id: B, attribute: A, component: C }],
    [
      "three sources",
      {
        op: "add",
        id: B,
        attribute: A,
        component: C,
        relatedList: { object: C, attribute: A },
      },
    ],
  ])("rejects add with %s by formLayer.add-source", (_, operation) => {
    const issues = issuesOf(layer(operation))
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({
      code: "custom",
      path: ["operations", 0],
      params: { rule: "formLayer.add-source" },
    })
  })

  it("reports an unknown key as unrecognized_keys", () => {
    expect(issuesOf({ ...layer(), extra: 1 }).map((i) => i.code)).toEqual([
      "unrecognized_keys",
    ])
  })

  it("rejects another version", () => {
    expect(issuesOf({ version: 2, operations: [] }).length).toBeGreaterThan(0)
  })
})

describe("form layer limits", () => {
  const hide = { op: "hide", element: A }

  it("accepts operations at the limit", () => {
    expect(
      issuesOf(layer(...Array(FORM_LAYER_OPERATIONS_MAX).fill(hide)))
    ).toEqual([])
  })

  it("rejects too many operations with formLayer.limits only", () => {
    expect(
      rulesOf(layer(...Array(FORM_LAYER_OPERATIONS_MAX + 1).fill(hide)))
    ).toEqual(["formLayer.limits"])
  })

  const values = (n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]))

  it("accepts values at the limit and rejects one key more", () => {
    const settings = (n: number) => ({
      op: "settings",
      element: A,
      values: values(n),
    })
    expect(issuesOf(layer(settings(FORM_LAYER_VALUES_MAX)))).toEqual([])
    expect(rulesOf(layer(settings(FORM_LAYER_VALUES_MAX + 1)))).toEqual([
      "formLayer.limits",
    ])
  })

  it("counts the keys of values before it reads any value", () => {
    // Тіло шару пише користувач: зайві ключі відкидаються за кількістю, без
    // читання значень — сторожовий геттер на останньому ключі не викликається.
    let read = false
    const big: Record<string, unknown> = values(5000)
    Object.defineProperty(big, "last", {
      enumerable: true,
      get: () => {
        read = true
        return 1
      },
    })
    expect(rulesOf(layer({ op: "settings", element: A, values: big }))).toEqual(
      ["formLayer.limits"]
    )
    expect(read).toBe(false)
  })

  it("rejects a long string in values and a long key", () => {
    const long = "x".repeat(FORM_LAYER_STRING_MAX + 1)
    expect(
      rulesOf(layer({ op: "settings", element: A, values: { k: long } }))
    ).toEqual(["formLayer.limits"])
    expect(
      rulesOf(layer({ op: "settings", element: A, values: { [long]: 1 } }))
    ).toEqual(["formLayer.limits"])
  })

  it("reports only the limit when over-limit operations are also invalid", () => {
    const bad = { op: "hide", element: "name" }
    expect(
      rulesOf(layer(...Array(FORM_LAYER_OPERATIONS_MAX + 1).fill(bad)))
    ).toEqual(["formLayer.limits"])
    const long = "x".repeat(FORM_LAYER_STRING_MAX + 1)
    expect(
      rulesOf(layer({ op: "add", id: "bad", values: { k: long } }))
    ).toEqual(["formLayer.limits"])
  })

  it("does not walk a deeply nested value, rejecting it by the schema", () => {
    let nested: unknown = 1
    for (let i = 0; i < 100_000; i++) nested = { n: nested }
    const parse = () =>
      formLayerSchema.safeParse(
        layer({ op: "settings", element: A, values: { k: nested } })
      )
    expect(parse).not.toThrow()
    expect(parse().success).toBe(false)
  })

  it("accepts a string at the limit", () => {
    const edge = "x".repeat(FORM_LAYER_STRING_MAX)
    expect(
      issuesOf(layer({ op: "settings", element: A, values: { k: edge } }))
    ).toEqual([])
  })

  it("rejects a long synthetic element id", () => {
    const element = `${A}#${"x".repeat(FORM_LAYER_STRING_MAX)}`
    expect(rulesOf(layer({ op: "hide", element }))).toEqual([
      "formLayer.limits",
    ])
  })
})
