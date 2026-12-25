import { describe, expect, it } from "vitest"
import { attributeDefaults } from "../attribute-defaults"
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

  it("gives a new empty array and object on every call", () => {
    const [a, b] = [
      attributeDefaults(attributes),
      attributeDefaults(attributes),
    ]
    for (const name of ["tags", "list", "meta"])
      expect(a[name], name).not.toBe(b[name])
  })
})
