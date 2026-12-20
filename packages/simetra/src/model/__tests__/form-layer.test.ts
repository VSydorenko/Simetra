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

  it.each<[string, unknown]>([
    ["unknown operation", { op: "rename", element: A }],
    ["unknown key of a known operation", { op: "hide", element: A, x: 1 }],
    ["hide without element", { op: "hide" }],
    ["element not an id", { op: "hide", element: "name" }],
    ["collapse without value", { op: "collapse", element: A }],
    [
      "settings with an object value",
      { op: "settings", element: A, values: { k: {} } },
    ],
    ["add with no source", { op: "add", id: B }],
    ["add with two sources", { op: "add", id: B, attribute: A, component: C }],
    [
      "add with an uppercase id",
      { op: "add", id: B.toUpperCase(), component: C },
    ],
    ["add without id", { op: "add", component: C }],
    [
      "add related list with an extra key",
      { op: "add", id: B, relatedList: { object: C, attribute: A, x: 1 } },
    ],
  ])("rejects %s", (_, operation) => {
    expect(issuesOf(layer(operation)).length).toBeGreaterThan(0)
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

  it("rejects a long string in values and a long key", () => {
    const long = "x".repeat(FORM_LAYER_STRING_MAX + 1)
    expect(
      rulesOf(layer({ op: "settings", element: A, values: { k: long } }))
    ).toEqual(["formLayer.limits"])
    expect(
      rulesOf(layer({ op: "settings", element: A, values: { [long]: 1 } }))
    ).toEqual(["formLayer.limits"])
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
