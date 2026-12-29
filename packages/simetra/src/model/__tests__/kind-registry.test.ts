import { describe, it, expect, expectTypeOf } from "vitest"
import { z } from "zod"
import {
  KIND_REGISTRY,
  effectiveSearch,
  expectsKindLabel,
  kindByDir,
  postsMovements,
  standardLogicalName,
  type EffectiveNumbering,
  type KindDefinition,
  type StandardColumnDef,
} from "../kinds/registry"
import {
  iconNameSchema,
  METADATA_KINDS,
  accumulationRegisterSchema,
  catalogSchema,
  constantSchema,
  customTableSchema,
  documentSchema,
  informationRegisterSchema,
  rightsSetSchema,
  roleSchema,
  type NumberType,
  type ValueType,
} from "../schemas"

function column(
  columns: StandardColumnDef[],
  logicalName: string
): StandardColumnDef | undefined {
  return columns.find((c) => c.logicalName === logicalName)
}

function catalogColumns(input: Record<string, unknown> = {}) {
  const obj = catalogSchema.parse({ kind: "Catalog", name: "Item", ...input })
  return KIND_REGISTRY.Catalog.standardColumns(obj, undefined)
}

describe("KIND_REGISTRY", () => {
  it("every kind has a registry entry and a unique dir", () => {
    expect(Object.keys(KIND_REGISTRY)).toEqual([...METADATA_KINDS])
    for (const kind of METADATA_KINDS) {
      expect(KIND_REGISTRY[kind].kind).toBe(kind)
    }
    const dirs = METADATA_KINDS.map((kind) => KIND_REGISTRY[kind].dir)
    expect(new Set(dirs).size).toBe(dirs.length)
    expect(kindByDir("custom-tables")?.kind).toBe("CustomTable")
    expect(kindByDir("unknown")).toBeUndefined()
  })

  // RLS виду — явний факт реєстру, узгоджений із тим, чи є в виду
  // таблиця і чи описує її файл метаданих.
  it("row-level security is a required registry fact", () => {
    // Необов'язкове поле тут дало б `undefined` у типі й червоний typecheck:
    // вид, що забув факт, не має збиратися.
    expectTypeOf<KindDefinition["rowLevelSecurity"]>().toEqualTypeOf<
      "enabled" | "declared" | "none"
    >()
  })

  it.each(Object.entries(KIND_REGISTRY))(
    "%s states row-level security consistent with its table",
    (_, def) => {
      expect(def.rowLevelSecurity !== "none").toBe(def.materializes === "table")
      expect(def.rowLevelSecurity === "declared").toBe(
        def.declared && def.materializes === "table"
      )
    }
  )

  it("key order starts with the header and covers every schema key", () => {
    for (const kind of METADATA_KINDS) {
      const def = KIND_REGISTRY[kind]
      // Вид без фізичного імені має шапку без `physicalName`.
      const header = ["$schema", "id", "kind", "name", "physicalName"].slice(
        0,
        def.physicalName === false ? 4 : 5
      )
      expect(def.keyOrder.slice(0, header.length)).toEqual(header)
      const shape = (def.schema as z.ZodObject).shape
      expect([...def.keyOrder].sort()).toEqual(Object.keys(shape).sort())
    }
  })

  it("requiredOnPost belongs to the document only", () => {
    const flagged = METADATA_KINDS.filter(
      (k) => KIND_REGISTRY[k].requiredOnPost === true
    )
    expect(flagged).toEqual(["Document"])
  })

  it("the indexes field exists exactly in kinds with the compositeIndexes fact", () => {
    for (const kind of METADATA_KINDS) {
      const def = KIND_REGISTRY[kind]
      const shape = (def.schema as z.ZodObject).shape
      // `indexes` прийнятої таблиці — фізичні індекси, а не складені індекси
      // реквізитів: інший зміст при тому самому ключі.
      if (!def.declared) {
        expect("indexes" in shape, kind).toBe(def.compositeIndexes === true)
      }
      // Секція несе `indexes` разом із видом: без факту вона не має б читача.
      if (def.tabularSectionColumns !== undefined) {
        expect(def.compositeIndexes, kind).toBe(true)
      }
    }
  })

  it("the trackAuthor field exists exactly in kinds with the authorTracking fact", () => {
    for (const kind of METADATA_KINDS) {
      const def = KIND_REGISTRY[kind]
      const shape = (def.schema as z.ZodObject).shape
      expect("trackAuthor" in shape, kind).toBe(def.authorTracking === true)
    }
    const doc = (trackAuthor: boolean) =>
      KIND_REGISTRY.Document.standardColumns(
        documentSchema.parse({
          kind: "Document",
          name: "Invoice",
          trackAuthor,
        }),
        undefined
      )
    expect(column(doc(true), "createdBy")).toMatchObject({
      physicalName: "created_by_id",
      type: { type: "UUID" },
      notNull: false,
      ref: "users",
      indexed: true,
    })
    expect(column(doc(true), "updatedBy")?.physicalName).toBe("updated_by_id")
    expect(column(doc(false), "createdBy")).toBeUndefined()
    expect(
      column(catalogColumns({ trackAuthor: true }), "updatedBy")
    ).toBeDefined()
  })

  it("conditionalPublicRead is true only for Catalog (проведення «Ядро документа»)", () => {
    expect(
      Object.fromEntries(
        METADATA_KINDS.map((k) => [k, KIND_REGISTRY[k].conditionalPublicRead])
      )
    ).toEqual(
      Object.fromEntries(METADATA_KINDS.map((k) => [k, k === "Catalog"]))
    )
  })

  it("materialization and write pattern follow the kind", () => {
    expect(KIND_REGISTRY.Catalog.writePattern).toBe("optimistic")
    expect(KIND_REGISTRY.Document.writePattern).toBe("server")
    expect(KIND_REGISTRY.Enumeration.materializes).toBe("none")
    expect(KIND_REGISTRY.PgEnum.materializes).toBe("enumType")
    expect(KIND_REGISTRY.CustomTable.materializes).toBe("table")
    expect(KIND_REGISTRY.InformationRegister.referenceable).toBe(false)
    expect(
      KIND_REGISTRY.Document.actions(
        documentSchema.parse({ kind: "Document", name: "Doc" })
      ).map((a) => a.name)
    ).toEqual([
      "read",
      "create",
      "update",
      "markDeletion",
      "delete",
      "post",
      "unpost",
    ])
  })
})

describe("posting kinds", () => {
  // Контракт оболонки проведення будує `header` для кожного виду, що
  // проводиться, а стадія 3 створює CHECK і шукає колонку `posted` за цим
  // фактом: без пари вид дав би внутрішню помилку замість діагностики.
  const posting = METADATA_KINDS.filter((kind) => postsMovements(kind, {}))

  it("every posting kind is requiredOnPost and has a posted column", () => {
    expect(posting.length).toBeGreaterThan(0)
    for (const kind of posting) {
      const def = KIND_REGISTRY[kind]
      expect(def.requiredOnPost, kind).toBe(true)
      const obj = def.schema.parse({ kind, name: "Sample" })
      expect(
        column(def.standardColumns(obj, undefined), "posted"),
        kind
      ).toBeDefined()
    }
  })

  it("every requiredOnPost kind has a posted column", () => {
    for (const kind of METADATA_KINDS) {
      const def = KIND_REGISTRY[kind]
      if (def.requiredOnPost !== true) continue
      const obj = def.schema.parse({ kind, name: "Sample" })
      expect(
        column(def.standardColumns(obj, undefined), "posted"),
        kind
      ).toBeDefined()
    }
  })
})

describe("physical form and child elements", () => {
  it("only accepted kinds declare their physical form as is", () => {
    const declared = METADATA_KINDS.filter((k) => KIND_REGISTRY[k].declared)
    expect(declared).toEqual(["CustomTable", "PgEnum"])
  })

  it("column-producing fields follow the kind, in column order", () => {
    expect(KIND_REGISTRY.Catalog.columnFields).toEqual(["attributes"])
    expect(KIND_REGISTRY.Document.columnFields).toEqual(["attributes"])
    for (const kind of [
      "InformationRegister",
      "AccumulationRegister",
    ] as const) {
      expect(KIND_REGISTRY[kind].columnFields).toEqual([
        "dimensions",
        "resources",
        "attributes",
      ])
    }
    expect(KIND_REGISTRY.CustomTable.columnFields).toEqual(["columns"])
    for (const kind of ["Constant", "Enumeration", "PgEnum"] as const) {
      expect(KIND_REGISTRY[kind].columnFields).toEqual([])
    }
  })

  it("every column-producing field is a field of the kind schema", () => {
    for (const kind of METADATA_KINDS) {
      const def = KIND_REGISTRY[kind]
      const shape = (def.schema as z.ZodObject).shape
      for (const field of def.columnFields) expect(shape).toHaveProperty(field)
    }
  })

  it("only enumeration values are elements with identity", () => {
    const kinds = METADATA_KINDS.filter((k) => KIND_REGISTRY[k].valueElements)
    expect(kinds).toEqual(["Enumeration"])
  })
})

describe("standard columns", () => {
  it("catalog code and description follow settings", () => {
    const full = catalogColumns({
      numbering: { numberLength: 5 },
      descriptionLength: 40,
    })
    expect(column(full, "code")).toMatchObject({
      physicalName: "code",
      type: { type: "String", length: 5 },
      indexed: true,
    })
    expect(column(full, "code")).not.toHaveProperty("unique")
    expect(column(full, "description")?.type).toEqual({
      type: "String",
      length: 40,
    })

    const bare = catalogColumns({ numbering: false, descriptionLength: 0 })
    expect(column(bare, "code")).toBeUndefined()
    expect(column(bare, "description")).toBeUndefined()

    const numeric = catalogColumns({
      numbering: { numberType: "Number", unique: false },
    })
    expect(column(numeric, "code")?.type).toEqual({ type: "Integer" })
    expect(column(numeric, "code")?.unique).toBeUndefined()
  })

  // Факт «порожнє — нестача»: типове знято там, де запис уже називає інше поле
  // його ролі; явне слово файлу сильніше за типове.
  const STORAGE = { maxBytes: 10, mediaTypes: ["image/png"] }
  it.each<[string, Record<string, unknown>, boolean]>([
    ["by default", {}, true],
    ["switched off", { descriptionRequired: false }, false],
    ["switched on", { descriptionRequired: true }, true],
    ["with folders", { hierarchyType: "FoldersAndItems" }, true],
    ["custom roles", { role: "rightsRoles" }, true],
    ["role assignments", { role: "roleAssignments" }, false],
    [
      "role assignments, switched on",
      { role: "roleAssignments", descriptionRequired: true },
      true,
    ],
    ["storage", { storage: STORAGE }, false],
    [
      "storage, switched on",
      { storage: STORAGE, descriptionRequired: true },
      true,
    ],
    ["membership", { membership: { user: "user" } }, false],
    [
      "membership, switched on",
      { membership: { user: "user" }, descriptionRequired: true },
      true,
    ],
  ])("catalog description, required: %s", (_, settings, asked) => {
    expect(column(catalogColumns(settings), "description")?.requiredBy).toBe(
      asked ? "descriptionRequired" : undefined
    )
  })

  it("a required description of length 0 is no column", () => {
    const none = catalogColumns({
      descriptionLength: 0,
      descriptionRequired: true,
    })
    expect(none.filter((c) => c.requiredBy !== undefined)).toEqual([])
  })

  it("catalog storage adds the file columns, size and type unset by the command", () => {
    const withStorage = catalogColumns({
      storage: { maxBytes: 10, mediaTypes: ["image/png"] },
    })
    expect(column(withStorage, "fileName")).toMatchObject({
      physicalName: "file_name",
      type: { type: "Text" },
      notNull: true,
      // Порядок списку файлів — за іменем файлу, а не за найменуванням
      indexed: true,
      maxBytes: 1024,
    })
    expect(column(withStorage, "description")?.indexed).toBeUndefined()
    expect(column(withStorage, "fileSize")).toMatchObject({
      physicalName: "file_size",
      type: { type: "BigInt" },
      notNull: false,
    })
    expect(column(withStorage, "fileContentType")).toMatchObject({
      physicalName: "file_content_type",
      type: { type: "Text" },
      notNull: false,
    })
    const plain = catalogColumns()
    for (const name of ["fileName", "fileSize", "fileContentType"]) {
      expect(column(plain, name), name).toBeUndefined()
    }
  })

  it("catalog and document keys have no default", () => {
    const catalogKey = column(catalogColumns(), "ref")
    expect(catalogKey).toMatchObject({
      physicalName: "id",
      type: { type: "UUID" },
      primaryKey: true,
      notNull: true,
    })
    expect(catalogKey?.default).toBeUndefined()

    const doc = documentSchema.parse({ kind: "Document", name: "Invoice" })
    const docColumns = KIND_REGISTRY.Document.standardColumns(doc, undefined)
    expect(column(docColumns, "ref")?.default).toBeUndefined()
    expect(column(docColumns, "date")).toMatchObject({
      physicalName: "date",
      type: { type: "DateTime" },
      notNull: true,
      indexed: true,
    })
    expect(column(docColumns, "posted")).toMatchObject({
      notNull: true,
      default: "false",
    })
  })

  it("catalog always has deletion mark and service dates", () => {
    const columns = catalogColumns()
    expect(column(columns, "deletionMark")).toMatchObject({
      physicalName: "deletion_mark",
      notNull: true,
      default: "false",
    })
    expect(column(columns, "createdAt")).toMatchObject({
      physicalName: "created_at",
      type: { type: "DateTime" },
      default: "now()",
    })
    expect(column(columns, "updatedAt")?.physicalName).toBe("updated_at")
    expect(column(columns, "predefinedName")?.physicalName).toBe(
      "predefined_name"
    )
    expect(column(columns, "parent")).toBeUndefined()
  })

  it("catalog and document carry version", () => {
    const doc = KIND_REGISTRY.Document.standardColumns(
      documentSchema.parse({ kind: "Document", name: "Invoice" }),
      undefined
    )
    for (const columns of [catalogColumns(), doc]) {
      expect(column(columns, "version")).toMatchObject({
        physicalName: "version",
        type: { type: "BigInt" },
        notNull: true,
        default: "1",
      })
      const names = columns.map((c) => c.logicalName)
      expect(names.indexOf("version")).toBe(names.indexOf("createdAt") - 1)
    }
    const constant = constantSchema.parse({
      kind: "Constant",
      name: "BaseCurrency",
      type: "String",
      length: 5,
    })
    const registers = [
      KIND_REGISTRY.AccumulationRegister.standardColumns(
        accumulationRegisterSchema.parse({
          kind: "AccumulationRegister",
          name: "Stock",
        }),
        undefined
      ),
      KIND_REGISTRY.InformationRegister.standardColumns(
        informationRegisterSchema.parse({
          kind: "InformationRegister",
          name: "Prices",
        }),
        undefined
      ),
      KIND_REGISTRY.Constant.standardColumns(constant, undefined),
      KIND_REGISTRY.Catalog.tabularSectionColumns!(undefined),
    ]
    for (const columns of registers) {
      expect(column(columns, "version")).toBeUndefined()
    }
  })

  it("predefined name is a partial unique", () => {
    expect(column(catalogColumns(), "predefinedName")?.partialUnique).toBe(
      "predefined_name IS NOT NULL"
    )
    const doc = KIND_REGISTRY.Document.standardColumns(
      documentSchema.parse({ kind: "Document", name: "Invoice" }),
      undefined
    )
    expect(column(doc, "predefinedName")).toBeUndefined()
    expect(KIND_REGISTRY.Catalog.namedElementFields).toEqual([
      "predefinedItems",
    ])
    expect(KIND_REGISTRY.Document.namedElementFields).toBeUndefined()
  })

  it("ItemsOnly hierarchy has parent but no is_folder", () => {
    const itemsOnly = catalogColumns({ hierarchyType: "ItemsOnly" })
    expect(column(itemsOnly, "parent")).toMatchObject({
      physicalName: "parent_id",
      ref: "self",
      indexed: true,
    })
    expect(column(itemsOnly, "isFolder")).toBeUndefined()
    expect(column(itemsOnly, "parent")!.title).toEqual({
      ...{ uk: "Батьківський елемент", en: "Parent item" },
    })

    const folders = catalogColumns({ hierarchyType: "FoldersAndItems" })
    // Елемент із групами стоїть лише в групі: поле так і зветься, а колонка та сама.
    expect(column(folders, "parent")).toMatchObject({
      physicalName: "parent_id",
      title: { uk: "Група", en: "Folder" },
    })
    expect(column(folders, "isFolder")).toMatchObject({
      physicalName: "is_folder",
      notNull: true,
      default: "false",
    })
  })

  it("one owner gives owner_id, many owners give owner_type + owner_id", () => {
    expect(column(catalogColumns(), "owner")).toBeUndefined()

    const one = column(
      catalogColumns({ owners: [{ kind: "Catalog", name: "Company" }] }),
      "owner"
    )
    expect(one).toMatchObject({
      physicalName: "owner_id",
      ref: "owners",
      indexed: true,
    })
    expect(one?.polymorphic).toBeUndefined()

    const many = column(
      catalogColumns({
        owners: [
          { kind: "Catalog", name: "Company" },
          { kind: "Catalog", name: "Person" },
        ],
      }),
      "owner"
    )
    expect(many).toMatchObject({
      physicalName: "owner",
      polymorphic: "whenMany",
      ref: "owners",
      indexed: true,
    })
  })

  it("balance register has movement_type with check, turnover has none", () => {
    const balance = accumulationRegisterSchema.parse({
      kind: "AccumulationRegister",
      name: "Stock",
      registerType: "Balance",
    })
    const columns = KIND_REGISTRY.AccumulationRegister.standardColumns(
      balance,
      undefined
    )
    expect(column(columns, "movementType")).toMatchObject({
      physicalName: "movement_type",
      type: { type: "Text" },
      notNull: true,
      check: "movement_type IN ('Receipt', 'Expense')",
    })
    // Період входить в індекси рухів і ключі регістра, окремого індексу немає.
    expect(column(columns, "period")).toMatchObject({ notNull: true })
    expect(column(columns, "period")?.indexed).toBeUndefined()
    expect(column(columns, "recorder")).toMatchObject({
      physicalName: "recorder",
      polymorphic: "always",
      ref: "recorders",
      notNull: true,
    })
    expect(column(columns, "active")?.default).toBe("true")

    const turnover = accumulationRegisterSchema.parse({
      kind: "AccumulationRegister",
      name: "Sales",
      registerType: "Turnover",
    })
    expect(
      column(
        KIND_REGISTRY.AccumulationRegister.standardColumns(turnover, undefined),
        "movementType"
      )
    ).toBeUndefined()
  })

  it("register keys are a fact of the kind", () => {
    const parse = (data: Record<string, unknown>) =>
      accumulationRegisterSchema.parse({
        kind: "AccumulationRegister",
        name: "Stock",
        ...data,
      })
    const keys = KIND_REGISTRY.AccumulationRegister.registerKeys!
    expect(keys(parse({}))).toEqual({
      movementsPrimaryKey: "recorder",
      source: "movements",
      recordKeyUnique: false,
      movementIndexes: true,
      totals: true,
      turnoversMonth: { split: true },
      additiveResources: true,
      virtualTables: ["balance", "balanceAndTurnovers", "turnoversByPeriod"],
    })
    expect(keys(parse({ registerType: "Turnover" })).totals).toBe(false)
    expect(keys(parse({ registerType: "Turnover" })).turnoversMonth).toEqual({
      split: false,
    })
    expect(keys(parse({ registerType: "Turnover" })).virtualTables).toEqual([
      "turnovers",
      "turnoversByPeriod",
    ])

    const info = (writeMode: string, periodicity = "NonPeriodic") =>
      KIND_REGISTRY.InformationRegister.registerKeys!(
        informationRegisterSchema.parse({
          kind: "InformationRegister",
          name: "Prices",
          writeMode,
          periodicity,
        })
      )
    // Зріз — кожного періодичного: без періоду зрізати нічого.
    expect(
      ["Day", "Month", "Quarter", "Year"].map(
        (p) => info("Independent", p).virtualTables
      )
    ).toEqual([["sliceLast"], ["sliceLast"], ["sliceLast"], ["sliceLast"]])
    expect(info("RecorderSubordinate", "Day").virtualTables).toEqual([
      "sliceLast",
    ])
    // Документ у ключі — лише в підлеглого: незалежний реєстратора не має.
    expect(info("RecorderSubordinate", "Recorder").recordKeyRecorder).toBe(true)
    for (const other of [
      info("RecorderSubordinate", "Second"),
      info("Independent", "Recorder"),
    ])
      expect(other).not.toHaveProperty("recordKeyRecorder")
    expect(info("Independent")).toEqual({
      movementsPrimaryKey: "none",
      source: "records",
      recordKeyUnique: true,
      movementIndexes: false,
      totals: false,
      additiveResources: false,
      virtualTables: [],
    })
    expect(info("RecorderSubordinate")).toEqual({
      movementsPrimaryKey: "recorder",
      source: "movements",
      recordKeyUnique: true,
      movementIndexes: false,
      totals: false,
      additiveResources: false,
      virtualTables: [],
    })
    expect(KIND_REGISTRY.Catalog.registerKeys).toBeUndefined()
  })

  it("information register recorder columns only when RecorderSubordinate", () => {
    const independent = informationRegisterSchema.parse({
      kind: "InformationRegister",
      name: "Prices",
      periodicity: "Day",
    })
    const independentColumns =
      KIND_REGISTRY.InformationRegister.standardColumns(independent, undefined)
    expect(independentColumns.map((c) => c.logicalName)).toEqual(["period"])

    const subordinate = informationRegisterSchema.parse({
      kind: "InformationRegister",
      name: "Prices",
      writeMode: "RecorderSubordinate",
    })
    expect(
      KIND_REGISTRY.InformationRegister.standardColumns(
        subordinate,
        undefined
      ).map((c) => c.logicalName)
    ).toEqual(["recorder", "lineNumber", "active"])
  })

  it("tabular section row has parent_id cascade and line_number", () => {
    const doc = documentSchema.parse({ kind: "Document", name: "Invoice" })
    const docRow = KIND_REGISTRY.Document.tabularSectionColumns?.(doc) ?? []
    expect(column(docRow, "ref")?.default).toBeUndefined()
    expect(column(docRow, "parent")).toMatchObject({
      physicalName: "parent_id",
      ref: "owningObject",
      onDelete: "cascade",
      notNull: true,
      indexed: true,
    })
    expect(column(docRow, "lineNumber")).toMatchObject({
      physicalName: "line_number",
      type: { type: "Integer" },
      notNull: true,
    })

    const catalogRow =
      KIND_REGISTRY.Catalog.tabularSectionColumns?.(
        catalogSchema.parse({ kind: "Catalog", name: "Item" })
      ) ?? []
    expect(column(catalogRow, "ref")?.default).toBeUndefined()
    expect(KIND_REGISTRY.InformationRegister.tabularSectionColumns).toBe(
      undefined
    )
  })

  it("constant has a singleton key and a value of its own type", () => {
    const constant = constantSchema.parse({
      kind: "Constant",
      name: "BaseCurrency",
      type: "Ref",
      ref: { kind: "Catalog", name: "Currency" },
    })
    const columns = KIND_REGISTRY.Constant.standardColumns(constant, undefined)
    expect(column(columns, "singleton")).toMatchObject({
      physicalName: "singleton",
      type: { type: "Boolean" },
      primaryKey: true,
      default: "true",
      check: "singleton",
    })
    expect(column(columns, "value")?.type).toEqual({
      type: "Ref",
      ref: { kind: "Catalog", name: "Currency" },
    })
  })

  it("kinds without derived columns give none", () => {
    const table = customTableSchema.parse({
      kind: "CustomTable",
      name: "Log",
      columns: [{ name: "id", type: "UUID" }],
    })
    expect(KIND_REGISTRY.CustomTable.standardColumns(table, undefined)).toEqual(
      []
    )
    expect(
      KIND_REGISTRY.Enumeration.standardColumns(
        {
          kind: "Enumeration",
          name: "Status",
          values: [],
        },
        undefined
      )
    ).toEqual([])
  })

  it("standard logical names follow project style", () => {
    const columns = catalogColumns({ hierarchyType: "ItemsOnly" })
    const deletionMark = column(columns, "deletionMark")!
    const ref = column(columns, "ref")!
    const parent = column(columns, "parent")!
    expect(standardLogicalName(deletionMark, "snake_case")).toBe(
      "deletion_mark"
    )
    expect(standardLogicalName(deletionMark, "camelCase")).toBe("deletionMark")
    expect(standardLogicalName(ref, "snake_case")).toBe("ref")
    expect(standardLogicalName(parent, "snake_case")).toBe("parent")
  })
})

describe("references()", () => {
  it("references() finds every MetadataRef", () => {
    const doc = documentSchema.parse({
      kind: "Document",
      name: "Invoice",
      registerMovements: [{ kind: "AccumulationRegister", name: "Stock" }],
      attributes: [
        {
          name: "customer",
          type: "Ref",
          ref: { kind: "Catalog", name: "Customer" },
        },
      ],
      tabularSections: [
        {
          name: "lines",
          attributes: [
            { name: "quantity", type: "Integer" },
            {
              name: "subject",
              type: "Ref",
              allowedTypes: [
                { kind: "Catalog", name: "Product" },
                { kind: "Catalog", name: "Service" },
              ],
            },
          ],
        },
      ],
      posting: {
        movements: [
          {
            register: { kind: "AccumulationRegister", name: "Stock" },
            movementType: "Expense",
            source: "document",
            fields: {},
          },
        ],
      },
    })
    expect(KIND_REGISTRY.Document.references(doc)).toEqual([
      {
        pointer: "/attributes/0/ref",
        ref: { kind: "Catalog", name: "Customer" },
        role: "attribute.ref",
        pair: false,
        polymorphic: false,
      },
      {
        pointer: "/tabularSections/0/attributes/1/allowedTypes/0",
        ref: { kind: "Catalog", name: "Product" },
        role: "attribute.allowedType",
        pair: true,
        polymorphic: true,
      },
      {
        pointer: "/tabularSections/0/attributes/1/allowedTypes/1",
        ref: { kind: "Catalog", name: "Service" },
        role: "attribute.allowedType",
        pair: true,
        polymorphic: true,
      },
      {
        pointer: "/registerMovements/0",
        ref: { kind: "AccumulationRegister", name: "Stock" },
        role: "document.registerMovement",
        pair: false,
        polymorphic: false,
      },
      {
        pointer: "/posting/movements/0/register",
        ref: { kind: "AccumulationRegister", name: "Stock" },
        role: "posting.register",
        pair: false,
        polymorphic: false,
      },
    ])
  })

  it("catalog owners, register recorders and fields are references", () => {
    const catalog = catalogSchema.parse({
      kind: "Catalog",
      name: "Contract",
      owners: [{ kind: "Catalog", name: "Company" }],
    })
    expect(KIND_REGISTRY.Catalog.references(catalog)).toEqual([
      {
        pointer: "/owners/0",
        ref: { kind: "Catalog", name: "Company" },
        role: "catalog.owner",
        pair: false,
        polymorphic: false,
      },
    ])

    const register = informationRegisterSchema.parse({
      kind: "InformationRegister",
      name: "Prices",
      writeMode: "RecorderSubordinate",
      recorderTypes: [{ kind: "Document", name: "PriceSetup" }],
      dimensions: [
        {
          name: "product",
          type: "Ref",
          ref: { kind: "Catalog", name: "Product" },
        },
      ],
    })
    expect(KIND_REGISTRY.InformationRegister.references(register)).toEqual([
      {
        pointer: "/recorderTypes/0",
        ref: { kind: "Document", name: "PriceSetup" },
        role: "register.recorder",
        pair: true,
        polymorphic: true,
      },
      {
        pointer: "/dimensions/0/ref",
        ref: { kind: "Catalog", name: "Product" },
        role: "attribute.ref",
        pair: false,
        polymorphic: false,
      },
    ])
  })

  it("pair (physical _type/_id) and polymorphic (several target kinds)", () => {
    const pairsOf = (
      refs: { role: string; pair: boolean; polymorphic: boolean }[]
    ) => refs.map(({ role, pair, polymorphic }) => [role, pair, polymorphic])

    // Перелік цілей реквізиту — пара; одиночний `Ref` — ні.
    const catalog = (owners: string[]) =>
      catalogSchema.parse({
        kind: "Catalog",
        name: "Contract",
        owners: owners.map((name) => ({ kind: "Catalog", name })),
        attributes: [
          { name: "single", type: "Ref", ref: { kind: "Catalog", name: "A" } },
          {
            name: "many",
            type: "Ref",
            allowedTypes: [{ kind: "Catalog", name: "A" }],
          },
        ],
      })
    expect(
      pairsOf(KIND_REGISTRY.Catalog.references(catalog(["Company"])))
    ).toEqual([
      ["attribute.ref", false, false],
      ["attribute.allowedType", true, true],
      // Один власник — простий FK `owner_id` (`polymorphic` колонки немає).
      ["catalog.owner", false, false],
    ])
    expect(
      pairsOf(KIND_REGISTRY.Catalog.references(catalog(["Company", "Person"])))
    ).toEqual([
      ["attribute.ref", false, false],
      ["attribute.allowedType", true, true],
      ["catalog.owner", true, true],
      ["catalog.owner", true, true],
    ])

    // Реєстратор — пара за будь-якої кількості цілей.
    const register = accumulationRegisterSchema.parse({
      kind: "AccumulationRegister",
      name: "Stock",
      recorderTypes: [{ kind: "Document", name: "Sale" }],
    })
    expect(
      pairsOf(KIND_REGISTRY.AccumulationRegister.references(register))
    ).toEqual([["register.recorder", true, true]])

    const constant = (value: Record<string, unknown>) =>
      constantSchema.parse({
        kind: "Constant",
        name: "Main",
        type: "Ref",
        ...value,
      })
    expect(
      pairsOf(
        KIND_REGISTRY.Constant.references(
          constant({ allowedTypes: [{ kind: "Catalog", name: "A" }] })
        )
      )
    ).toEqual([["constant.allowedType", true, true]])
    expect(
      pairsOf(
        KIND_REGISTRY.Constant.references(
          constant({ ref: { kind: "Catalog", name: "A" } })
        )
      )
    ).toEqual([["constant.ref", false, false]])

    // Прийнята таблиця пари не будує (її `Ref` — лише тип колонки), але
    // посилання поліморфне: промоція таблиці зробить колонку парою.
    const table = customTableSchema.parse({
      kind: "CustomTable",
      name: "Links",
      columns: [
        {
          name: "target",
          type: "Ref",
          allowedTypes: [{ kind: "Catalog", name: "A" }],
        },
      ],
    })
    expect(pairsOf(KIND_REGISTRY.CustomTable.references(table))).toEqual([
      ["attribute.allowedType", false, true],
    ])
  })

  it("constant and custom table references", () => {
    const constant = constantSchema.parse({
      kind: "Constant",
      name: "DefaultPayer",
      type: "Ref",
      allowedTypes: [{ kind: "Catalog", name: "Person" }],
    })
    expect(KIND_REGISTRY.Constant.references(constant)).toEqual([
      {
        pointer: "/allowedTypes/0",
        ref: { kind: "Catalog", name: "Person" },
        role: "constant.allowedType",
        pair: true,
        polymorphic: true,
      },
    ])

    const table = customTableSchema.parse({
      kind: "CustomTable",
      name: "Membership",
      columns: [
        {
          name: "role",
          type: "PgEnum",
          enum: { kind: "PgEnum", name: "Role" },
        },
        {
          name: "user",
          type: "Ref",
          ref: { kind: "Catalog", name: "User" },
        },
        { name: "groupId", type: "UUID" },
      ],
      foreignKeys: [
        {
          columns: ["groupId"],
          references: {
            object: { kind: "CustomTable", name: "Group" },
            columns: ["id"],
          },
        },
      ],
    })
    expect(KIND_REGISTRY.CustomTable.references(table)).toEqual([
      {
        pointer: "/columns/0/enum",
        ref: { kind: "PgEnum", name: "Role" },
        role: "customTable.pgEnum",
        pair: false,
        polymorphic: false,
      },
      {
        pointer: "/columns/1/ref",
        ref: { kind: "Catalog", name: "User" },
        role: "attribute.ref",
        pair: false,
        polymorphic: false,
      },
      {
        pointer: "/foreignKeys/0/references/object",
        ref: { kind: "CustomTable", name: "Group" },
        role: "customTable.foreignKey",
        pair: false,
        polymorphic: false,
      },
    ])
  })
})

describe("numbering assignment and standard columns", () => {
  const doc = (more: Record<string, unknown> = {}) =>
    documentSchema.parse({ kind: "Document", name: "Invoice", ...more })
  const effective = (more: Partial<EffectiveNumbering> = {}) => ({
    numeratorId: "00000000-0000-4000-8000-0000000000aa",
    type: "String" as const,
    length: 11,
    periodicity: "Year" as const,
    unique: true,
    autonumber: true,
    ...more,
  })

  it("the assignment of a document: own settings over the defaults, or a shared numerator", () => {
    expect(
      KIND_REGISTRY.Document.numbering?.(
        doc({ numbering: { numberPeriodicity: "Quarter", numberLength: 8 } })
      )
    ).toEqual({
      form: "own",
      settings: {
        type: "String",
        length: 8,
        periodicity: "Quarter",
        unique: true,
        autonumber: true,
      },
    })
    expect(KIND_REGISTRY.Document.numbering?.(doc())).toEqual({
      form: "own",
      settings: {
        type: "String",
        length: 11,
        periodicity: "Year",
        unique: true,
        autonumber: true,
      },
    })
    const ref = { kind: "Numerator", name: "Orders" }
    expect(KIND_REGISTRY.Document.numbering?.(doc({ numerator: ref }))).toEqual(
      { form: "shared", ref }
    )
  })

  it("the assignment of a catalog: kind defaults, a shared numerator, none", () => {
    const cat = (more: Record<string, unknown> = {}) =>
      catalogSchema.parse({ kind: "Catalog", name: "Item", ...more })
    expect(KIND_REGISTRY.Catalog.numbering?.(cat())).toEqual({
      form: "own",
      settings: {
        type: "String",
        length: 9,
        periodicity: "None",
        unique: true,
        autonumber: true,
      },
    })
    expect(
      KIND_REGISTRY.Catalog.numbering?.(
        cat({ numbering: { unique: false, numberType: "Number" } })
      )
    ).toMatchObject({
      form: "own",
      settings: { type: "Number", unique: false },
    })
    expect(
      KIND_REGISTRY.Catalog.numbering?.(cat({ numbering: false }))
    ).toEqual({ form: "none" })
    const ref = { kind: "Numerator", name: "Orders" }
    expect(KIND_REGISTRY.Catalog.numbering?.(cat({ numerator: ref }))).toEqual({
      form: "shared",
      ref,
    })
  })

  // Ні колонки періоду, ні індексу за номером у стандартних колонках
  // документа: період рахує реєстр номерів (`docs/architecture/numbering.md`
  // «Лічильник і реєстр номерів»)
  it("the effective numerator sets the type; the standard columns carry no period column", () => {
    const own = KIND_REGISTRY.Document.standardColumns(doc(), undefined)
    expect(column(own, "number")?.type).toEqual({ type: "String", length: 11 })
    expect(column(own, "numberPeriod")).toBeUndefined()

    for (const periodicity of ["Quarter", "None"] as const) {
      const columns = KIND_REGISTRY.Document.standardColumns(
        doc(),
        effective({ periodicity, length: 8 })
      )
      expect(column(columns, "number")).toMatchObject({
        type: { type: "String", length: 8 },
      })
      expect(column(columns, "number")?.indexed).toBeUndefined()
      expect(column(columns, "numberPeriod")).toBeUndefined()
    }
  })

  it.each<[NumberType, number, ValueType]>([
    ["String", 40, { type: "String", length: 40 }],
    ["Number", 1, { type: "Integer" }],
    ["Number", 9, { type: "Integer" }],
    ["Number", 10, { type: "BigInt" }],
    ["Number", 18, { type: "BigInt" }],
  ])(
    "a %s numerator of %i is the %o column (нумерація «Нумератор і призначення»)",
    (type, length, expected) => {
      const columns = KIND_REGISTRY.Catalog.standardColumns(
        catalogSchema.parse({
          kind: "Catalog",
          name: "Item",
          numbering: false,
        }),
        effective({ type, length, periodicity: "None" })
      )
      // Довідник без коду колонки не має, хоч би що передав виклик.
      expect(column(columns, "code")).toBeUndefined()
      const coded = KIND_REGISTRY.Catalog.standardColumns(
        catalogSchema.parse({ kind: "Catalog", name: "Item" }),
        effective({ type, length, periodicity: "None" })
      )
      expect(column(coded, "code")?.type).toEqual(expected)
    }
  )
})

describe("expectsKindLabel", () => {
  it("catalog and document always, custom table only with a single uuid key", () => {
    expect(expectsKindLabel("Catalog", {})).toBe(true)
    expect(expectsKindLabel("InformationRegister", {})).toBe(true)
    const id = { name: "id", type: "UUID" }
    expect(
      expectsKindLabel("CustomTable", {
        columns: [id],
        primaryKey: { columns: ["id"] },
      })
    ).toBe(true)
    expect(expectsKindLabel("CustomTable", { columns: [id] })).toBe(false)
    expect(
      expectsKindLabel("CustomTable", {
        columns: [{ name: "id", type: "Integer" }],
        primaryKey: { columns: ["id"] },
      })
    ).toBe(false)
  })

  it("expects a label on every kind with row-level security", () => {
    for (const kind of METADATA_KINDS) {
      const def = KIND_REGISTRY[kind]
      if (def.rowLevelSecurity !== "enabled" || def.declared) continue
      expect(expectsKindLabel(kind, {}), kind).toBe(true)
    }
  })
})

describe("interface declarations", () => {
  it("are the component and the subsystem, without a presentation", () => {
    const declared = METADATA_KINDS.flatMap((kind) => {
      const { interfaceDeclaration, presentation } = KIND_REGISTRY[kind]
      return interfaceDeclaration === undefined
        ? []
        : [[kind, interfaceDeclaration, presentation]]
    })
    expect(declared).toEqual([
      ["InterfaceComponent", "component", undefined],
      ["Subsystem", "subsystem", undefined],
    ])
  })
})

describe("rights declarations", () => {
  it("are storage-less kinds without a physical name", () => {
    for (const [kind, dir] of [
      ["RightsSet", "rights-sets"],
      ["Role", "roles"],
    ] as const) {
      const def = KIND_REGISTRY[kind]
      expect(kindByDir(dir)?.kind).toBe(kind)
      expect(def).toMatchObject({
        materializes: "none",
        referenceable: false,
        writePattern: "none",
        scope: "absent",
        physicalName: false,
        rightsDeclaration: kind === "Role" ? "role" : "set",
      })
      expect(
        Object.keys((def.schema as z.ZodObject).shape),
        kind
      ).not.toContain("physicalName")
    }
    // Факт `physicalName: false` мають саме види без поля у схемі.
    for (const kind of METADATA_KINDS) {
      const def = KIND_REGISTRY[kind]
      expect("physicalName" in (def.schema as z.ZodObject).shape, kind).toBe(
        def.physicalName !== false
      )
    }
  })

  it("index the includes, the container and the project elements of a role", () => {
    const role = roleSchema.parse({
      kind: "Role",
      name: "ProjectLead",
      assignedOn: { container: { kind: "Catalog", name: "Project" } },
      include: [{ kind: "RightsSet", name: "Readers" }],
      sourceKeys: [{ source: "grants", key: "lead" }],
    })
    expect(
      KIND_REGISTRY.Role.references(role).map((r) => [r.pointer, r.role])
    ).toEqual([
      ["/include/0", "rights.include"],
      ["/assignedOn/container", "role.container"],
    ])
    expect(
      KIND_REGISTRY.Role.projectReferences?.(role).map((r) => [
        r.pointer,
        r.collection,
        r.role,
      ])
    ).toEqual([["/sourceKeys/0/source", "assignmentSources", "role.sourceKey"]])
    const scoped = roleSchema.parse({
      kind: "Role",
      name: "OrgAdmin",
      assignedOn: { scopeKind: "org" },
    })
    expect(
      KIND_REGISTRY.Role.projectReferences?.(scoped).map((r) => [
        r.pointer,
        r.collection,
        r.role,
      ])
    ).toEqual([["/assignedOn/scopeKind", "scopeKinds", "role.scopeKind"]])
    const set = rightsSetSchema.parse({
      kind: "RightsSet",
      name: "Editors",
      include: [{ kind: "RightsSet", name: "Readers" }],
    })
    expect(
      KIND_REGISTRY.RightsSet.references(set).map((r) => [r.pointer, r.role])
    ).toEqual([["/include/0", "rights.include"]])
  })

  it("index the objects and the dimensions of grants", () => {
    // Селектор за дією об'єктів не називає; слово словника — не посилання.
    const grants = [
      {
        grant: {
          objects: [{ kind: "Document", name: "Task" }],
          actions: ["read"],
          extent: { dimension: "region" },
        },
      },
      { grantAll: { extent: { dimension: "region" } } },
      { deny: { objects: { withAction: "post" }, actions: ["post"] } },
    ]
    for (const [kind, data] of [
      [
        "Role",
        roleSchema.parse({
          kind: "Role",
          name: "Lead",
          assignedOn: "global",
          grants,
        }),
      ],
      [
        "RightsSet",
        rightsSetSchema.parse({
          kind: "RightsSet",
          name: "Readers",
          grants: grants.slice(0, 2),
        }),
      ],
    ] as const) {
      const def = KIND_REGISTRY[kind]
      expect(
        def.references(data).map((r) => [r.pointer, r.role]),
        kind
      ).toEqual([["/grants/0/grant/objects/0", "grant.object"]])
      expect(
        def.projectReferences?.(data).map((r) => [r.pointer, r.collection]),
        kind
      ).toEqual([
        ["/grants/0/grant/extent/dimension", "accessDimensions"],
        ["/grants/1/grantAll/extent/dimension", "accessDimensions"],
      ])
    }
  })
})

describe("catalog role languages", () => {
  const languages = catalogSchema.parse({
    kind: "Catalog",
    name: "Languages",
    role: "languages",
    numbering: { numberLength: 12, autonumber: false },
  })
  const columns = KIND_REGISTRY.Catalog.standardColumns(languages, undefined)
  const plain = catalogSchema.parse({ kind: "Catalog", name: "Plain" })
  const codeRe = () => {
    const check = column(columns, "code")!.check!
    return new RegExp(/'(.+)'$/.exec(check)![1]!)
  }

  it("places state and isPrimary right after the deletion mark with CHECKs and the partial unique", () => {
    const names = columns.map((c) => c.logicalName)
    const mark = names.indexOf("deletionMark")
    expect(names.slice(mark + 1, mark + 3)).toEqual(["state", "isPrimary"])
    expect(column(columns, "state")).toMatchObject({
      physicalName: "state",
      type: { type: "Text" },
      notNull: true,
      default: "'draft'",
      check: "state IN ('draft', 'published', 'disabled')",
    })
    expect(column(columns, "isPrimary")).toMatchObject({
      physicalName: "is_primary",
      type: { type: "Boolean" },
      notNull: true,
      default: "false",
      check: "NOT is_primary OR state = 'published'",
      partialUnique: "is_primary",
    })
    expect(column(columns, "deletionMark")!.check).toBe("NOT deletion_mark")
  })

  it("puts the NOT NULL and BCP 47 subset CHECK on the code column", () => {
    expect(column(columns, "code")!.check).toBe(
      "code IS NOT NULL AND code ~ '^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?$'"
    )
    const re = codeRe()
    for (const ok of [
      "uk",
      "en",
      "fil",
      "zh-Hant",
      "es-419",
      "pt-BR",
      "sr-Latn-RS",
    ]) {
      expect(re.test(ok), ok).toBe(true)
    }
    for (const bad of [
      "u",
      "UK",
      "uk_UA",
      "uk-ua",
      "en-",
      "toolong",
      "en-US-x",
    ]) {
      expect(re.test(bad), bad).toBe(false)
    }
  })

  it("gives the role facts through registry fields and a plain catalog none", () => {
    const def = KIND_REGISTRY.Catalog
    expect(def.languagesCatalog!(languages)).toBe(true)
    expect(def.requiredScope!(languages)).toBe("none")
    expect(def.codeForm!(languages)).toMatchObject({
      numberType: "String",
      numberLength: 12,
      autonumber: false,
      unique: true,
    })
    expect(def.fixedColumns!(languages)).toEqual({
      insert: ["isPrimary", "state", "deletionMark"],
      update: ["isPrimary", "code", "deletionMark"],
    })
    expect(def.publishedRead!(languages)).toEqual({
      stateColumn: "state",
      publishedState: "published",
      guestColumns: ["ref", "state", "code", "description"],
    })
    expect(def.predefinedSeed!(languages)).toEqual({
      predefinedName: "primary_language",
      projectField: "primaryDataLanguage",
    })
    expect(def.languageState!(languages)!.transitions).toEqual([
      { from: "draft", to: "published" },
      { from: "draft", to: "disabled" },
      { from: "published", to: "disabled" },
      { from: "disabled", to: "draft" },
      { from: "disabled", to: "published" },
    ])
    expect(def.languageState!(languages)!.insertState).toBe("draft")
    expect(def.languageState!(languages)!.publishedState).toBe("published")
    for (const fact of [
      def.languagesCatalog,
      def.requiredScope,
      def.codeForm,
      def.fixedColumns,
      def.publishedRead,
      def.predefinedSeed,
      def.languageState,
    ]) {
      expect(fact!(plain) || undefined).toBeUndefined()
    }
  })

  it("keeps the folder flag out of the update of any catalog with folders", () => {
    const fixed = (obj: Record<string, unknown>) =>
      KIND_REGISTRY.Catalog.fixedColumns!({ ...obj })
    const folders = { hierarchyType: "FoldersAndItems" }
    expect(fixed({ ...plain, ...folders })).toEqual({
      insert: [],
      update: ["isFolder"],
    })
    expect(fixed({ ...languages, ...folders })).toEqual({
      insert: ["isPrimary", "state", "deletionMark"],
      update: ["isPrimary", "code", "deletionMark", "isFolder"],
    })
    expect(fixed({ ...plain, hierarchyType: "ItemsOnly" })).toBeUndefined()
  })

  it("gives read, create and update without markDeletion and delete", () => {
    expect(KIND_REGISTRY.Catalog.actions(languages).map((a) => a.name)).toEqual(
      ["read", "create", "update"]
    )
  })

  it("leaves a catalog without the role with the same columns and no role checks", () => {
    const cols = KIND_REGISTRY.Catalog.standardColumns(plain, undefined)
    expect(cols.map((c) => c.logicalName)).not.toContain("state")
    expect(column(cols, "deletionMark")!.check).toBeUndefined()
    expect(column(cols, "code")!.check).toBeUndefined()
  })
})

describe("presentation fact", () => {
  it("every kind with the presentation fact, and no other, has a default icon", () => {
    for (const kind of METADATA_KINDS) {
      const { defaultIcon, presentation } = KIND_REGISTRY[kind]
      expect(iconNameSchema.safeParse(defaultIcon).success, kind).toBe(
        presentation === true
      )
    }
  })

  it("the presentation field exists exactly in kinds with the presentation fact", () => {
    for (const kind of METADATA_KINDS) {
      const def = KIND_REGISTRY[kind]
      const shape = (def.schema as z.ZodObject).shape
      expect("presentation" in shape, kind).toBe(def.presentation === true)
    }
    expect(
      METADATA_KINDS.some((kind) => KIND_REGISTRY[kind].presentation === true)
    ).toBe(true)
  })
})

describe("catalog role personalVariants", () => {
  const def = KIND_REGISTRY.Catalog
  const variants = catalogSchema.parse({
    kind: "Catalog",
    name: "PersonalVariants",
    role: "personalVariants",
  })
  const plain = catalogSchema.parse({ kind: "Catalog", name: "Plain" })
  const columns = def.standardColumns(variants, undefined)

  it("has no code, has authorship without trackAuthor, and places its columns after the deletion mark", () => {
    expect(columns.map((c) => c.logicalName)).toEqual([
      "ref",
      "description",
      "deletionMark",
      "documentKind",
      "target",
      "sharing",
      "body",
      "predefinedName",
      "version",
      "createdAt",
      "updatedAt",
      "createdBy",
      "updatedBy",
    ])
    expect(def.numbering!(variants)).toEqual({ form: "none" })
  })

  it("describes the columns of a personal document", () => {
    expect(column(columns, "documentKind")).toMatchObject({
      physicalName: "document_kind",
      type: { type: "Text" },
      notNull: true,
    })
    expect(column(columns, "target")).toMatchObject({
      physicalName: "target_id",
      type: { type: "UUID" },
      notNull: true,
    })
    expect(column(columns, "target")!.ref).toBeUndefined()
    expect(column(columns, "sharing")).toMatchObject({
      physicalName: "sharing",
      type: { type: "Text" },
      notNull: true,
      defaultValue: "personal",
      check: "sharing = 'personal'",
    })
    expect(column(columns, "body")).toMatchObject({
      physicalName: "body",
      type: { type: "Json" },
      notNull: true,
      load: "lazy",
      maxBytes: 65536,
      check:
        "(jsonb_typeof(body -> 'kind') = 'string' AND body ->> 'kind' = document_kind AND jsonb_typeof(body -> 'format') = 'number' AND body ->> 'format' ~ '^[1-9][0-9]*$') IS TRUE",
    })
  })

  it("gives the role facts through registry fields and a plain catalog none", () => {
    expect(def.requiredScope!(variants)).toBe("none")
    expect(def.fixedColumns!(variants)).toEqual({
      insert: [],
      update: ["documentKind", "target", "sharing"],
    })
    expect(def.roleOwnership!(variants)).toEqual(["createdBy"])
    expect(def.roleExtents!(variants)).toEqual(["own"])
    expect(def.closedToAct!(variants)).toBe(true)
    expect(def.erasable!(variants)).toBe(true)
    expect(def.bodyFormat!(variants)).toEqual({
      bodyColumn: "body",
      formatKey: "format",
    })
    expect(def.roleOncePerProject!(variants)).toBe(true)
    expect(def.roleEveryUserGrant!(variants)).toEqual({
      actions: ["read", "create", "update", "markDeletion"],
      extent: "own",
    })
    expect(def.allowedFileKeys!(variants)).toEqual([
      "$schema",
      "id",
      "kind",
      "name",
      "physicalName",
      "kindLabel",
      "schema",
      "role",
      "scope",
      "title",
      "description",
      "standardAttributeOverrides",
    ])
    for (const fact of [
      def.roleOwnership,
      def.roleExtents,
      def.allowedFileKeys,
      def.roleEveryUserGrant,
      def.bodyFormat,
    ]) {
      expect(fact!(plain)).toBeUndefined()
    }
    expect(def.closedToAct!(plain)).toBe(false)
    expect(def.erasable!(plain)).toBe(false)
    expect(def.roleOncePerProject!(plain)).toBe(false)
  })

  it("has a main attribute but no search, unlike a plain catalog", () => {
    expect(def.mainAttribute!(variants)).toBe("description")
    expect(effectiveSearch("Catalog", variants)).toBeUndefined()
    expect(effectiveSearch("Catalog", plain)).toEqual({
      fields: ["description", "code"],
      mode: "contains",
    })
  })

  it("keeps the standard record actions of a catalog", () => {
    expect(def.actions(variants).map((a) => a.name)).toEqual([
      "read",
      "create",
      "update",
      "markDeletion",
      "delete",
    ])
  })

  it("keeps the code and the unauthored columns of a plain catalog", () => {
    const names = def
      .standardColumns(plain, undefined)
      .map((c) => c.logicalName)
    expect(names).toContain("code")
    expect(names).not.toContain("createdBy")
  })
})
