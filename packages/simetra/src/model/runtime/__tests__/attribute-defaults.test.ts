import { describe, expect, it } from "vitest"
import { attributeDefaults } from "../attribute-defaults"
import type { CatalogEntryAttribute } from "../catalog"
import { encodeItemValue } from "../values"
import { catalogEntryAttribute } from "./entries"

const attributes = [
  catalogEntryAttribute({ name: "title", defaultValue: "untitled" }),
  catalogEntryAttribute({ name: "qty", type: "Integer", defaultValue: 0 }),
  catalogEntryAttribute({ name: "done", type: "Boolean", defaultValue: false }),
  catalogEntryAttribute({
    name: "tags",
    array: true,
    defaultValue: { empty: true },
  }),
  catalogEntryAttribute({
    name: "list",
    type: "Json",
    defaultValue: { empty: "array" },
  }),
  catalogEntryAttribute({
    name: "meta",
    type: "Json",
    defaultValue: { empty: "object" },
  }),
  catalogEntryAttribute({ name: "comment" }),
]

describe("attributeDefaults", () => {
  it("gives the literals and the empty values; an attribute without a default is absent", () => {
    expect(attributeDefaults(attributes)).toStrictEqual({
      title: "untitled",
      qty: 0,
      done: false,
      tags: [],
      list: [],
      meta: {},
    })
  })

  // `Integer` лишається числом: рядка кодек цього типу не бере.
  it.each<[CatalogEntryAttribute["type"], string | number, string | number]>([
    ["Numeric", 0, "0"],
    ["Numeric", -0, "0"],
    ["Numeric", 1, "1"],
    ["Numeric", -12.5, "-12.5"],
    ["Numeric", 0.05, "0.05"],
    ["Numeric", 1e-7, "0.0000001"],
    ["Numeric", -1.25e-7, "-0.000000125"],
    ["Numeric", 1e21, "1000000000000000000000"],
    ["Numeric", 1.5e22, "15000000000000000000000"],
    ["Numeric", "12.50", "12.50"],
    ["BigInt", 0, "0"],
    ["BigInt", -0, "0"],
    ["BigInt", -9007199254740991, "-9007199254740991"],
    ["BigInt", "9223372036854775807", "9223372036854775807"],
    ["Integer", -5, -5],
    ["SmallInt", 7, 7],
  ])("%s %s is %j: a form the write takes", (type, defaultValue, expected) => {
    const attribute = catalogEntryAttribute({ name: "a", type, defaultValue })
    const { a } = attributeDefaults([attribute])
    expect(a).toBe(expected)
    expect(encodeItemValue(attribute, a, "a", "attribute")).toEqual({
      value: expected,
    })
  })

  it("gives a new empty array and object on every call", () => {
    const [a, b] = [
      attributeDefaults(attributes),
      attributeDefaults(attributes),
    ]
    for (const name of ["tags", "list", "meta"])
      expect(a[name], name).not.toBe(b[name])
  })
})
