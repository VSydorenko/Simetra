import { describe, it, expect } from "vitest"
import type { z } from "zod"
import { KIND_REGISTRY, effectiveSaveMode } from "../kinds/registry"
import {
  catalogSchema,
  customTableSchema,
  documentSchema,
  enumerationSchema,
  METADATA_KINDS,
} from "../schemas"

const catalog = (input: Record<string, unknown> = {}) =>
  catalogSchema.parse({ kind: "Catalog", name: "Item", ...input })
const table = (input: Record<string, unknown> = {}) =>
  customTableSchema.parse({
    kind: "CustomTable",
    name: "T",
    columns: [{ name: "title", type: "Text" }],
    ...input,
  })

describe("saveMode schema", () => {
  it("is optional and accepts both modes on kinds with the fact", () => {
    expect(catalog().saveMode).toBeUndefined()
    expect(catalog({ saveMode: "explicit" }).saveMode).toBe("explicit")
    expect(
      documentSchema.parse({
        kind: "Document",
        name: "Doc",
        saveMode: "autosave",
      }).saveMode
    ).toBe("autosave")
    expect(table({ saveMode: "autosave" }).saveMode).toBe("autosave")
  })

  it("rejects an unknown mode", () => {
    expect(
      catalogSchema.safeParse({
        kind: "Catalog",
        name: "Item",
        saveMode: "manual",
      }).success
    ).toBe(false)
  })

  it("is not accepted on a kind without the fact", () => {
    expect(KIND_REGISTRY.Enumeration.saveMode).toBeUndefined()
    expect(
      enumerationSchema.safeParse({
        kind: "Enumeration",
        name: "E",
        saveMode: "explicit",
      }).success
    ).toBe(false)
  })

  it("the saveMode field exists exactly in kinds with the saveMode fact", () => {
    for (const kind of METADATA_KINDS) {
      const def = KIND_REGISTRY[kind]
      const shape = (def.schema as z.ZodObject).shape
      expect("saveMode" in shape, kind).toBe(def.saveMode !== undefined)
    }
  })
})

describe("effectiveSaveMode", () => {
  it("takes the kind default from the registry", () => {
    expect(effectiveSaveMode("Catalog", catalog())).toBe("autosave")
    expect(
      effectiveSaveMode(
        "Document",
        documentSchema.parse({ kind: "Document", name: "Doc" })
      )
    ).toBe("explicit")
    expect(effectiveSaveMode("CustomTable", table())).toBe("explicit")
  })

  it("the object's own mode wins over the kind default", () => {
    expect(
      effectiveSaveMode("Catalog", catalog({ saveMode: "explicit" }))
    ).toBe("explicit")
    expect(
      effectiveSaveMode("CustomTable", table({ saveMode: "autosave" }))
    ).toBe("autosave")
  })

  it("is explicit for a kind without the fact", () => {
    expect(effectiveSaveMode("Enumeration", {})).toBe("explicit")
  })
})
