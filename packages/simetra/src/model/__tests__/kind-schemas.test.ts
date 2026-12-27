import { describe, it, expect } from "vitest"
import type { z } from "zod"
import {
  projectSchema,
  catalogSchema,
  documentSchema,
  enumerationSchema,
  informationRegisterSchema,
  accumulationRegisterSchema,
  constantSchema,
  attributeSchema,
  tabularSectionSchema,
  localizedStringSchema,
  metadataRefSchema,
  metadataKindSchema,
  METADATA_KINDS,
  eventSubscriptionSchema,
  COMMAND_SETTING,
  NUMBER_PREFIX_SETTING,
  DOCUMENT_DAY_SETTING,
  numeratorSchema,
  PROTECTED_SESSION_SETTINGS,
  PROVIDER_API_ROLES,
  PUBLIC_READ_PURPOSES,
  SESSION_CLAIMS_SETTING,
  PUBLIC_READ_ROLES,
  STORAGE_MAX_BYTES,
} from "../schemas"
import { KIND_REGISTRY } from "../kinds/registry"
import { unwrap } from "../format"

const ID = "3f2b8a52-6d1e-4c0a-9b7e-5a1c2d3e4f50"

describe("METADATA_KINDS", () => {
  it("lists the 1C kinds plus CustomTable, PgEnum, EventSubscription, the rights declarations, the numerator and the interface kinds", () => {
    expect(METADATA_KINDS).toEqual([
      "Catalog",
      "Document",
      "Enumeration",
      "InformationRegister",
      "AccumulationRegister",
      "Constant",
      "CustomTable",
      "PgEnum",
      "EventSubscription",
      "RightsSet",
      "Role",
      "Numerator",
      "InterfaceComponent",
      "Subsystem",
      "Report",
    ])
    expect(metadataKindSchema.options).toEqual([...METADATA_KINDS])
  })

  it("metadataRefSchema accepts any registered kind", () => {
    expect(metadataRefSchema.parse({ kind: "PgEnum", name: "Status" })).toEqual(
      { kind: "PgEnum", name: "Status" }
    )
    expect(() => metadataRefSchema.parse({ kind: "Form", name: "X" })).toThrow()
  })
})

describe("attributeSchema", () => {
  it("parses a minimal attribute with defaults", () => {
    expect(attributeSchema.parse({ name: "amount", type: "Integer" })).toEqual({
      name: "amount",
      type: "Integer",
      required: false,
      indexed: false,
      unique: false,
    })
  })

  it("accepts id, physicalName, title and a scalar defaultValue", () => {
    const r = attributeSchema.parse({
      id: ID,
      name: "isActive",
      physicalName: "is_active",
      title: { uk: "Активний" },
      type: "Boolean",
      defaultValue: true,
    })
    expect(r.id).toBe(ID)
    expect(r.defaultValue).toBe(true)
  })

  it("does not check name case or reserved words (later stages)", () => {
    expect(() =>
      attributeSchema.parse({ name: "select", type: "Integer" })
    ).not.toThrow()
  })

  it("reports type rules with a stable code", () => {
    const r = attributeSchema.safeParse({ name: "title", type: "String" })
    expect(r.success).toBe(false)
    expect(
      r.error?.issues.some(
        (i) =>
          (i as { params?: { rule?: string } }).params?.rule ===
          "type.length-required"
      )
    ).toBe(true)
  })

  it("Ref attribute may target any kind", () => {
    expect(() =>
      attributeSchema.parse({
        name: "status",
        type: "Ref",
        ref: { kind: "PgEnum", name: "Status" },
      })
    ).not.toThrow()
  })
})

describe("tabularSectionSchema", () => {
  it("defaults attributes to empty and accepts title", () => {
    expect(
      tabularSectionSchema.parse({ name: "Items", title: { en: "Items" } })
    ).toEqual({
      name: "Items",
      title: { en: "Items" },
      standardAttributeOverrides: {},
      attributes: [],
      indexes: [],
    })
  })

  it("does not check attribute name uniqueness", () => {
    const a = { name: "qty", type: "Integer" }
    expect(() =>
      tabularSectionSchema.parse({ name: "Items", attributes: [a, a] })
    ).not.toThrow()
  })
})

describe("catalogSchema", () => {
  it("predefinedItems accept id, name, description", () => {
    const r = catalogSchema.parse({
      kind: "Catalog",
      name: "Warehouse",
      predefinedItems: [
        { id: ID, name: "Main", description: { uk: "Основний" } },
        { name: "Spare" },
      ],
    })
    expect(r.predefinedItems).toEqual([
      { id: ID, name: "Main", description: { uk: "Основний" } },
      { name: "Spare" },
    ])
  })

  it.each([
    ["users", true],
    ["rightsRoles", true],
    ["roleAssignments", true],
    ["rightsVersions", false],
  ])("system role %s is accepted: %s", (role, accepted) => {
    expect(
      catalogSchema.safeParse({ kind: "Catalog", name: "Roles", role }).success
    ).toBe(accepted)
  })

  it("membership names the user attribute and is a strict object", () => {
    const base = { kind: "Catalog", name: "OrgMember" }
    expect(
      catalogSchema.parse({ ...base, membership: { user: "user" } }).membership
    ).toEqual({ user: "user" })
    expect(catalogSchema.parse(base).membership).toBeUndefined()
    expect(catalogSchema.safeParse({ ...base, membership: {} }).success).toBe(
      false
    )
    expect(
      catalogSchema.safeParse({
        ...base,
        membership: { user: "user", extra: true },
      }).success
    ).toBe(false)
  })

  it("parses a minimal catalog with defaults", () => {
    const r = catalogSchema.parse({ kind: "Catalog", name: "Product" })
    expect(r.numbering).toBeUndefined()
    expect(r.numerator).toBeUndefined()
    expect(r.descriptionLength).toBe(150)
    expect(r.attributes).toEqual([])
    expect(r.tabularSections).toEqual([])
    expect(r.id).toBeUndefined()
  })

  it("accepts id, physicalName, schema, title and description", () => {
    const r = catalogSchema.parse({
      $schema: "x",
      id: ID,
      kind: "Catalog",
      name: "Product",
      physicalName: "product",
      schema: "sales",
      title: { uk: "Товар" },
      description: { uk: "Довідник товарів" },
    })
    expect(r.schema).toBe("sales")
    expect(r.title).toEqual({ uk: "Товар" })
  })

  it("catalog accepts numbering false and descriptionLength 0", () => {
    const r = catalogSchema.parse({
      kind: "Catalog",
      name: "Product",
      numbering: false,
      descriptionLength: 0,
    })
    expect(r.numbering).toBe(false)
    expect(r.descriptionLength).toBe(0)
  })

  it("rejects negative lengths and non-PascalCase names", () => {
    expect(() =>
      catalogSchema.parse({
        kind: "Catalog",
        name: "P",
        numbering: { numberLength: -1 },
      })
    ).toThrow()
    expect(() =>
      catalogSchema.parse({ kind: "Catalog", name: "product" })
    ).toThrow()
  })

  it("schema simetra is reserved for the platform", () => {
    const res = catalogSchema.safeParse({
      kind: "Catalog",
      name: "Contract",
      schema: "simetra",
    })
    expect(res.success).toBe(false)
    expect(
      res.error?.issues.map(
        (i) => (i as { params?: { rule?: string } }).params?.rule
      )
    ).toEqual(["schema.reserved"])
  })

  it("an event handler in schema simetra is reserved", () => {
    const res = eventSubscriptionSchema.safeParse({
      kind: "EventSubscription",
      name: "OnSave",
      sources: [{ kind: "Catalog", name: "Contract" }],
      event: "onWrite",
      handler: { schema: "simetra", name: "on_save" },
    })
    expect(
      res.error?.issues.map(
        (i) => (i as { params?: { rule?: string } }).params?.rule
      )
    ).toEqual(["schema.reserved"])
  })

  it("rejects a malformed id", () => {
    expect(() =>
      catalogSchema.parse({ kind: "Catalog", name: "P", id: "nope" })
    ).toThrow()
  })
})

describe("catalogSchema folders", () => {
  const rulesOf = (input: Record<string, unknown>) =>
    (
      catalogSchema.safeParse({ kind: "Catalog", name: "Item", ...input }).error
        ?.issues ?? []
    ).map((i) => [(i as { params?: { rule?: string } }).params?.rule, i.path])

  it.each([
    ["role", { role: "users" }],
    ["membership", { membership: { user: "user" } }],
  ])("catalog.folders-incompatible with %s", (field, extra) => {
    expect(rulesOf({ hierarchyType: "FoldersAndItems", ...extra })).toEqual([
      ["catalog.folders-incompatible", [field]],
    ])
    expect(rulesOf({ hierarchyType: "ItemsOnly", ...extra })).toEqual([])
  })
})

describe("catalogSchema storage", () => {
  const base = { kind: "Catalog", name: "Attachment" }
  const storage = { maxBytes: 1024, mediaTypes: ["image/png"] }

  function rulesOf(input: Record<string, unknown>) {
    const result = catalogSchema.safeParse({ ...base, ...input })
    return (result.error?.issues ?? []).map((i) => ({
      rule: (i as { params?: { rule?: string } }).params?.rule,
      path: i.path.join("/"),
    }))
  }

  it("is optional and accepted with a limit and media types", () => {
    expect(catalogSchema.parse(base).storage).toBeUndefined()
    expect(catalogSchema.parse({ ...base, storage }).storage).toEqual(storage)
  })

  it.each([
    ["role", { role: "users" }],
    ["membership", { membership: { user: "user" } }],
    ["rightsContainer", { rightsContainer: true }],
    ["containerBinding", { containerBinding: "folder" }],
    ["predefinedItems", { predefinedItems: [{ name: "Main" }] }],
    ["hierarchyType", { hierarchyType: "FoldersAndItems" }],
  ])("storage.incompatible with %s", (field, extra) => {
    expect(rulesOf({ storage, ...extra })).toEqual([
      { rule: "storage.incompatible", path: field },
    ])
  })

  it("items-only hierarchy and owners stay compatible", () => {
    expect(rulesOf({ storage, hierarchyType: "ItemsOnly" })).toEqual([])
    expect(
      rulesOf({ storage, owners: [{ kind: "Catalog", name: "Folder" }] })
    ).toEqual([])
  })

  it.each([
    ["empty list", []],
    ["uppercase", ["Image/PNG"]],
    ["parameter", ["text/plain; charset=utf-8"]],
    ["no subtype", ["image"]],
    ["duplicate", ["image/png", "image/png"]],
  ])("storage.media-type rejects %s", (_name, mediaTypes) => {
    expect(rulesOf({ storage: { maxBytes: 1, mediaTypes } })[0]?.rule).toBe(
      "storage.media-type"
    )
  })

  it.each([0, 1.5, STORAGE_MAX_BYTES + 1])(
    "maxBytes %s is outside 1..STORAGE_MAX_BYTES",
    (maxBytes) => {
      expect(
        catalogSchema.safeParse({
          ...base,
          storage: { maxBytes, mediaTypes: ["image/png"] },
        }).success
      ).toBe(false)
    }
  )

  it("accepts the ceiling itself", () => {
    expect(
      catalogSchema.safeParse({
        ...base,
        storage: { maxBytes: STORAGE_MAX_BYTES, mediaTypes: ["a/b"] },
      }).success
    ).toBe(true)
  })
})

describe("documentSchema", () => {
  it("parses a minimal document with defaults", () => {
    const r = documentSchema.parse({ kind: "Document", name: "SalesOrder" })
    expect(r.numbering).toBeUndefined()
    expect(r.registerMovements).toEqual([])
    expect(r.posting).toBeUndefined()
  })
})

describe("enumerationSchema", () => {
  it("enumeration keeps value order", () => {
    const r = enumerationSchema.parse({
      kind: "Enumeration",
      name: "OrderStatus",
      values: [
        { name: "Open" },
        { id: ID, name: "Closed", physicalName: "closed", title: { en: "C" } },
        { name: "Archived" },
      ],
    })
    expect(r.values.map((v) => v.name)).toEqual(["Open", "Closed", "Archived"])
    for (const v of r.values) expect("order" in v).toBe(false)
  })

  it("defaults values to empty", () => {
    expect(
      enumerationSchema.parse({ kind: "Enumeration", name: "E" }).values
    ).toEqual([])
  })

  it.each([
    ["success", true],
    ["warning", true],
    ["danger", true],
    ["info", true],
    ["neutral", true],
    // Назва кольору — не зміст: колір дає тема.
    ["green", false],
    ["", false],
  ])("tone %j of a value: accepted %s", (tone, accepted) => {
    const r = enumerationSchema.safeParse({
      kind: "Enumeration",
      name: "E",
      values: [{ name: "A", tone }],
    })
    expect(
      r.success ? r.data.values[0]!.tone : r.error.issues.map((i) => i.path)
    ).toEqual(accepted ? tone : [["values", 0, "tone"]])
  })
})

describe("constantSchema", () => {
  it("parses a constant with a scalar type", () => {
    const r = constantSchema.parse({
      kind: "Constant",
      name: "MaxItems",
      type: "Integer",
      defaultValue: 10,
    })
    expect(r.defaultValue).toBe(10)
  })

  it("constant accepts Ref value type", () => {
    const r = constantSchema.parse({
      kind: "Constant",
      name: "BaseCurrency",
      type: "Ref",
      ref: { kind: "Catalog", name: "Currency" },
    })
    expect(r.ref).toEqual({ kind: "Catalog", name: "Currency" })
  })

  it("applies value type rules", () => {
    expect(() =>
      constantSchema.parse({ kind: "Constant", name: "C", type: "String" })
    ).toThrow()
  })
})

describe("informationRegisterSchema", () => {
  it("parses a minimal register with defaults", () => {
    const r = informationRegisterSchema.parse({
      kind: "InformationRegister",
      name: "ExchangeRates",
    })
    expect(r.periodicity).toBe("NonPeriodic")
    expect(r.writeMode).toBe("Independent")
    expect(r.dimensions).toEqual([])
    expect(r.resources).toEqual([])
    expect(r.attributes).toEqual([])
  })

  it("resources accept ref, unlike accumulation register resources", () => {
    const r = informationRegisterSchema.parse({
      kind: "InformationRegister",
      name: "Prices",
      resources: [
        { name: "currency", type: "Ref", ref: { kind: "Catalog", name: "C" } },
      ],
    })
    expect(r.resources[0]?.ref).toEqual({ kind: "Catalog", name: "C" })
  })

  it("does not restrict resource types", () => {
    expect(() =>
      informationRegisterSchema.parse({
        kind: "InformationRegister",
        name: "R",
        resources: [{ name: "note", type: "Text" }],
      })
    ).not.toThrow()
  })
})

describe("personalData on register fields", () => {
  const personal = { name: "phone", type: "Integer", personalData: true }
  const keys = (res: { error?: z.ZodError }) =>
    (res.error?.issues ?? []).flatMap((i) =>
      i.code === "unrecognized_keys" ? i.keys : []
    )

  it.each([
    ["InformationRegister", "dimensions", informationRegisterSchema],
    ["InformationRegister", "resources", informationRegisterSchema],
    ["AccumulationRegister", "dimensions", accumulationRegisterSchema],
    ["AccumulationRegister", "resources", accumulationRegisterSchema],
  ] as const)("%s %s have no personalData", (kind, field, schema) => {
    const res = schema.safeParse({ kind, name: "R", [field]: [personal] })
    expect(keys(res)).toEqual(["personalData"])
  })

  it.each([
    ["InformationRegister", informationRegisterSchema],
    ["AccumulationRegister", accumulationRegisterSchema],
  ] as const)("%s attributes accept personalData", (kind, schema) => {
    const res = schema.safeParse({ kind, name: "R", attributes: [personal] })
    expect(res.success).toBe(true)
  })
})

describe("accumulationRegisterSchema", () => {
  it("parses a register with numeric resources", () => {
    const r = accumulationRegisterSchema.parse({
      kind: "AccumulationRegister",
      name: "Stock",
      resources: [
        { name: "qty", type: "Integer" },
        { name: "sum", type: "Numeric", precision: 15, scale: 2 },
      ],
    })
    expect(r.registerType).toBe("Balance")
    expect(r.resources).toHaveLength(2)
  })

  it("accumulation register resource must be Integer or Numeric", () => {
    const r = accumulationRegisterSchema.safeParse({
      kind: "AccumulationRegister",
      name: "Stock",
      resources: [{ name: "note", type: "Text" }],
    })
    expect(r.success).toBe(false)
    expect(r.error?.issues.map((i) => [i.code, i.path])).toEqual([
      ["invalid_value", ["resources", 0, "type"]],
    ])
  })

  it("resources have no length, ref, allowedTypes, crossScope or indexed", () => {
    for (const extra of [
      { length: 10 },
      { ref: { kind: "Catalog", name: "Item" } },
      { allowedTypes: [{ kind: "Catalog", name: "Item" }] },
      { crossScope: true },
      { indexed: true },
      // Ресурс регістра накопичення завжди NOT NULL: прапорця немає.
      { required: true },
    ]) {
      const r = accumulationRegisterSchema.safeParse({
        kind: "AccumulationRegister",
        name: "Stock",
        resources: [{ name: "qty", type: "Integer", ...extra }],
      })
      expect(r.success).toBe(false)
      expect(
        r.error?.issues.map((i) => [
          i.code,
          i.path,
          (i as { keys?: string[] }).keys,
        ])
      ).toEqual([["unrecognized_keys", ["resources", 0], Object.keys(extra)]])
    }
  })

  it("resources keep the element fields and precision/scale", () => {
    const r = accumulationRegisterSchema.parse({
      kind: "AccumulationRegister",
      name: "Stock",
      resources: [
        {
          id: ID,
          name: "sum",
          physicalName: "sum",
          title: { uk: "Сума" },
          description: { en: "Amount" },
          type: "Numeric",
          precision: 15,
          scale: 2,
        },
      ],
    })
    expect(r.resources[0]).toEqual({
      id: ID,
      name: "sum",
      physicalName: "sum",
      title: { uk: "Сума" },
      description: { en: "Amount" },
      type: "Numeric",
      precision: 15,
      scale: 2,
    })
  })

  it("resource precision is still checked against the type", () => {
    const r = accumulationRegisterSchema.safeParse({
      kind: "AccumulationRegister",
      name: "Stock",
      resources: [{ name: "qty", type: "Integer", precision: 10 }],
    })
    expect(
      r.error?.issues.map(
        (i) => (i as { params?: { rule?: string } }).params?.rule
      )
    ).toEqual(["type.precision-not-allowed"])
  })

  it("allows non-numeric dimensions", () => {
    expect(() =>
      accumulationRegisterSchema.parse({
        kind: "AccumulationRegister",
        name: "Stock",
        dimensions: [{ name: "note", type: "Text" }],
      })
    ).not.toThrow()
  })
})

describe("projectSchema", () => {
  it("project defaults", () => {
    expect(
      projectSchema.parse({
        name: "Demo",
      })
    ).toEqual({
      name: "Demo",
      defaultLocale: "uk",
      defaultSchema: "public",
      naming: { attributeCase: "camelCase" },
      timezone: "UTC",
      scopeKinds: [],
      accessDimensions: [],
      membershipSources: [],
      assignmentSources: [],
    })
  })

  it("refuses the removed storageBuckets field of a project file", () => {
    const result = projectSchema.safeParse({
      name: "Demo",
      storageBuckets: [{ bucket: "files", scopeKind: "org" }],
    })
    expect(result.success).toBe(false)
    expect(result.error?.issues[0]?.code).toBe("unrecognized_keys")
  })

  it("accepts title, locale, schema and snake_case naming", () => {
    const r = projectSchema.parse({
      $schema: "x",
      name: "Demo",
      title: { en: "Demo" },
      defaultLocale: "en",
      defaultSchema: "app",
      naming: { attributeCase: "snake_case" },
    })
    expect(r.naming.attributeCase).toBe("snake_case")
  })

  it("rejects an unknown locale or attribute case", () => {
    expect(() =>
      projectSchema.parse({
        name: "D",
        defaultLocale: "de",
      })
    ).toThrow()
    expect(() =>
      projectSchema.parse({
        name: "D",
        naming: { attributeCase: "kebab" },
      })
    ).toThrow()
  })

  it("project has no generation block", () => {
    for (const key of ["generation", "deployment"]) {
      expect(projectSchema.shape).not.toHaveProperty(key)
    }
    expect(projectSchema.shape).not.toHaveProperty("schemaVersion")
  })
})

describe("localizedStringSchema", () => {
  it("accepts uk only", () => {
    expect(localizedStringSchema.parse({ uk: "Тест" })).toEqual({ uk: "Тест" })
  })

  it("accepts en only", () => {
    expect(localizedStringSchema.parse({ en: "Test" })).toEqual({ en: "Test" })
  })

  it("rejects empty object", () => {
    expect(() => localizedStringSchema.parse({})).toThrow()
  })
})

describe("documentSchema — posting movements", () => {
  const movement = {
    register: { kind: "AccumulationRegister", name: "Stock" },
    source: { tabularSection: "goods" },
    movementType: "Receipt",
    fields: { qty: "row.qty", amount: "row.qty * row.price" },
  }
  const parse = (posting: unknown) =>
    documentSchema.safeParse({ kind: "Document", name: "Receipt", posting })

  it("parses a movement with a flat fields map", () => {
    const result = parse({ movements: [movement] })
    expect(result.success).toBe(true)
  })

  it("accepts document source and an expression movementType", () => {
    const result = parse({
      movements: [
        {
          ...movement,
          source: "document",
          movementType: "doc.kind",
          fields: { qty: "1" },
        },
      ],
    })
    expect(result.success).toBe(true)
  })

  it("movement with parse error points at the field", () => {
    const result = parse({
      movements: [{ ...movement, fields: { qty: "row.qty +" } }],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    const issue = result.error.issues.find(
      (i) =>
        (i as { params?: { rule?: string } }).params?.rule === "posting.parse"
    )
    expect(issue).toBeDefined()
    expect(issue?.path.slice(-2)).toEqual(["fields", "qty"])
    expect(issue?.path.slice(0, 3)).toEqual(["posting", "movements", 0])
    const params = (issue as { params?: { offset?: unknown } }).params
    expect(typeof params?.offset).toBe("number")
  })

  it("points at condition, period and movementType expressions", () => {
    const result = parse({
      movements: [
        {
          ...movement,
          condition: "row.a =",
          period: "doc.date +",
          movementType: "doc.kind +",
        },
      ],
    })
    expect(result.success).toBe(false)
    if (result.success) return
    const tails = result.error.issues.map((i) => i.path[3])
    expect(tails).toEqual(
      expect.arrayContaining(["condition", "period", "movementType"])
    )
  })

  it("does not parse literal movementType as an expression", () => {
    expect(
      parse({ movements: [{ ...movement, movementType: "Expense" }] }).success
    ).toBe(true)
  })

  it("validations are gone: the key is unknown", () => {
    const result = parse({
      movements: [movement],
      validations: [{ type: "NonNegativeBalance" }],
    })
    expect(result.success).toBe(false)
    expect(
      result.error?.issues.map((i) => [
        i.code,
        i.path,
        (i as { keys?: string[] }).keys,
      ])
    ).toEqual([["unrecognized_keys", ["posting"], ["validations"]]])
  })

  it("document without posting -> posting is undefined", () => {
    const result = documentSchema.parse({ kind: "Document", name: "Receipt" })
    expect(result.posting).toBeUndefined()
  })

  it("empty posting object -> movements is []", () => {
    const result = documentSchema.parse({
      kind: "Document",
      name: "Receipt",
      posting: {},
    })
    expect(result.posting?.movements).toEqual([])
  })

  it("rejects posting: boolean", () => {
    expect(parse(true).success).toBe(false)
  })
})

describe("strict metadata schemas", () => {
  /** Шляхи й ключі issue `unrecognized_keys`. */
  function unknown(result: {
    error?: { issues: { code: string; path: PropertyKey[] }[] }
  }) {
    return (result.error?.issues ?? [])
      .filter((i) => i.code === "unrecognized_keys")
      .map((i) => [i.path.join("/"), (i as { keys?: string[] }).keys])
  }

  it("defaults still apply at every nesting level", () => {
    const r = documentSchema.parse({
      kind: "Document",
      name: "Order",
      posting: {},
      tabularSections: [
        { name: "goods", attributes: [{ name: "q", type: "Integer" }] },
      ],
    })
    expect(r.numbering).toBeUndefined()
    expect(r.standardAttributeOverrides).toEqual({})
    expect(r.posting?.movements).toEqual([])
    expect(r.tabularSections[0]?.standardAttributeOverrides).toEqual({})
    expect(r.tabularSections[0]?.attributes[0]).toMatchObject({
      required: false,
      indexed: false,
      unique: false,
    })
    expect(projectSchema.parse({ name: "A" }).naming).toEqual({
      attributeCase: "camelCase",
    })
  })

  it("$schema is allowed at the top only", () => {
    expect(
      catalogSchema.safeParse({ $schema: "x", kind: "Catalog", name: "C" })
        .success
    ).toBe(true)
    expect(
      projectSchema.safeParse({
        $schema: "x",
        name: "A",
      }).success
    ).toBe(true)
    expect(
      unknown(
        catalogSchema.safeParse({
          kind: "Catalog",
          name: "C",
          title: { uk: "Т", $schema: "x" },
        })
      )
    ).toEqual([["title", ["$schema"]]])
  })

  it("records keep arbitrary keys, their values are strict", () => {
    const ok = catalogSchema.safeParse({
      kind: "Catalog",
      name: "C",
      standardAttributeOverrides: {
        anyName: { title: { en: "T" }, description: { en: "D" } },
      },
    })
    expect(ok.success).toBe(true)
    expect(
      unknown(
        catalogSchema.safeParse({
          kind: "Catalog",
          name: "C",
          standardAttributeOverrides: { code: { hint: { en: "H" } } },
        })
      )
    ).toEqual([["standardAttributeOverrides/code", ["hint"]]])
  })

  it("unknown keys are reported at every nesting level", () => {
    expect(
      unknown(
        catalogSchema.safeParse({
          kind: "Catalog",
          name: "C",
          owners: [{ kind: "Catalog", name: "O", id: "x" }],
          predefinedItems: [{ name: "Main", code: "1" }],
        })
      )
    ).toEqual([
      ["owners/0", ["id"]],
      ["predefinedItems/0", ["code"]],
    ])
    expect(
      unknown(
        enumerationSchema.safeParse({
          kind: "Enumeration",
          name: "E",
          values: [{ name: "A", order: 1 }],
        })
      )
    ).toEqual([["values/0", ["order"]]])
    expect(
      unknown(
        accumulationRegisterSchema.safeParse({
          kind: "AccumulationRegister",
          name: "R",
          balanceControl: { resources: [] },
        })
      )
    ).toEqual([["", ["balanceControl"]]])
  })
})

describe("kindLabel", () => {
  it("is a field of Catalog, Document and CustomTable only", () => {
    // `unwrap`: схема виду може бути обгорнута (`superRefine`)
    for (const kind of ["Catalog", "Document", "CustomTable"] as const)
      expect(
        Object.keys((unwrap(KIND_REGISTRY[kind].schema) as z.ZodObject).shape)
      ).toContain("kindLabel")
    for (const kind of METADATA_KINDS.filter(
      (k) => KIND_REGISTRY[k].kindLabel !== true
    ))
      expect(
        Object.keys((unwrap(KIND_REGISTRY[kind].schema) as z.ZodObject).shape)
      ).not.toContain("kindLabel")
  })
})

describe("publicRead", () => {
  it("every publicRead value maps to a request role", () => {
    for (const value of PUBLIC_READ_ROLES) {
      const role = PROVIDER_API_ROLES[PUBLIC_READ_PURPOSES[value]]
      expect(["simetra_user", "simetra_anon"], value).toContain(role)
    }
  })

  it("the protected session settings cover the command context and the claims", () => {
    // Перевірка SQL застосунку судить за переліком: налаштування платформи
    // поза ним стало б дірою межі довіри
    // (`docs/architecture/application-sql.md` «`search_path` і динамічний
    // текст»).
    for (const setting of [
      COMMAND_SETTING,
      NUMBER_PREFIX_SETTING,
      DOCUMENT_DAY_SETTING,
      SESSION_CLAIMS_SETTING,
    ]) {
      expect(
        PROTECTED_SESSION_SETTINGS.prefixes.some((p) => setting.startsWith(p)),
        setting
      ).toBe(true)
    }
  })

  it("publicRead is a field exactly of kinds with row level security", () => {
    for (const kind of METADATA_KINDS) {
      const def = KIND_REGISTRY[kind]
      // Прийнята таблиця описує RLS полем файлу, а не фактом виду.
      expect(
        "publicRead" in (unwrap(def.schema) as z.ZodObject).shape,
        kind
      ).toBe(def.rowLevelSecurity === "enabled")
    }
  })
})

/** Правила T0 з `params.rule` усіх issue розбору. */
function rulesOf(schema: z.ZodType, input: unknown): string[] | "ok" {
  const result = schema.safeParse(input)
  if (result.success) return "ok"
  return result.error.issues.map(
    (i) => (i as { params?: { rule?: string } }).params?.rule ?? i.code
  )
}

describe("numbering fields (нумерація «Нумератор і призначення»)", () => {
  const numerator = (more: Record<string, unknown> = {}) => ({
    kind: "Numerator",
    name: "Orders",
    ...more,
  })
  const doc = (more: Record<string, unknown> = {}) => ({
    kind: "Document",
    name: "Invoice",
    ...more,
  })
  const cat = (more: Record<string, unknown> = {}) => ({
    kind: "Catalog",
    name: "Item",
    ...more,
  })
  const ref = { kind: "Numerator", name: "Orders" }

  it.each<[string, z.ZodType, unknown, string[] | "ok"]>([
    ["a numerator with defaults", numeratorSchema, numerator(), "ok"],
    [
      "a numerator with every setting",
      numeratorSchema,
      numerator({
        numberType: "Number",
        numberLength: 18,
        numberPeriodicity: "Quarter",
        unique: false,
        autonumber: false,
      }),
      "ok",
    ],
    [
      "a Number numerator over 18 digits",
      numeratorSchema,
      numerator({ numberType: "Number", numberLength: 19 }),
      ["numbering.number-length"],
    ],
    [
      "a String numerator of any length",
      numeratorSchema,
      numerator({ numberLength: 200 }),
      "ok",
    ],
    [
      "a zero length",
      numeratorSchema,
      numerator({ numberLength: 0 }),
      ["too_small"],
    ],
    [
      "an unknown periodicity",
      numeratorSchema,
      numerator({ numberPeriodicity: "Week" }),
      ["invalid_value"],
    ],
    [
      "a table-only key on a numerator",
      numeratorSchema,
      numerator({ physicalName: "orders" }),
      ["unrecognized_keys"],
    ],
    [
      "a document with a shared numerator",
      documentSchema,
      doc({ numerator: ref }),
      "ok",
    ],
    [
      "a document with own settings",
      documentSchema,
      doc({ numbering: { numberLength: 5, autonumber: false } }),
      "ok",
    ],
    [
      "a document with both fields",
      documentSchema,
      doc({ numerator: ref, numbering: {} }),
      ["numbering.exclusive"],
    ],
    [
      "numbering false on a document",
      documentSchema,
      doc({ numbering: false }),
      ["invalid_type"],
    ],
    [
      "a Number over 18 digits in own settings",
      documentSchema,
      doc({ numbering: { numberType: "Number", numberLength: 19 } }),
      ["numbering.number-length"],
    ],
    [
      "numbering false on a catalog",
      catalogSchema,
      cat({ numbering: false }),
      "ok",
    ],
    [
      "a catalog with a shared numerator",
      catalogSchema,
      cat({ numerator: ref }),
      "ok",
    ],
    [
      "a catalog with a numerator and numbering false",
      catalogSchema,
      cat({ numerator: ref, numbering: false }),
      ["numbering.exclusive"],
    ],
  ])("%s", (_name, schema, input, expected) => {
    expect(rulesOf(schema, input)).toEqual(expected)
  })

  it("own settings carry no defaults: they come from the kind", () => {
    expect(
      documentSchema.parse(doc({ numbering: { numberLength: 5 } })).numbering
    ).toEqual({ numberLength: 5 })
  })

  it("the numerator kind has the facts of a declaration", () => {
    const def = KIND_REGISTRY.Numerator
    expect(def.dir).toBe("numerators")
    expect(def.materializes).toBe("none")
    expect(def.referenceable).toBe(false)
    expect(def.rowLevelSecurity).toBe("none")
    expect(def.physicalName).toBe(false)
    expect(def.numbering).toBeUndefined()
  })
})
