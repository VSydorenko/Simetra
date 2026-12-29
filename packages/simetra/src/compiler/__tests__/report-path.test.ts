import { beforeAll, describe, expect, it } from "vitest"
import {
  applyChanges,
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  deleteElement,
  renameElement,
  type CompiledModel,
} from "simetra/compiler"
import {
  reportFieldRef,
  reportFields,
  runtimeCatalogSchema,
  type RuntimeCatalog,
} from "simetra/model"
import { reportDiagnostics } from "../reports/checks"
import {
  PATH_FIELD,
  REPORT_FILE,
  reportPathFiles,
  takenBy,
} from "./fixtures/report-path"
import { uuid } from "./helpers"

// Поле звіту через посилання (спека звітів §5.1): шлях «вимір → реквізит його
// цілі → …» у перевірках, каталозі, `readHash` і каскаді імен.

const ITEM = { kind: "Catalog", name: "Item" } as const
const NOTE = { kind: "CustomTable", name: "Note" } as const
const AT = "/fields/2/from/stock"

const errorsOf = (diagnostics: readonly { severity: string }[]) =>
  diagnostics.filter((d) => d.severity === "error")

async function modelOf(files: ReadonlyMap<string, string>) {
  const { model, diagnostics } = await compile(files)
  expect(errorsOf(diagnostics)).toEqual([])
  return model!
}

const fieldOf = (catalog: Pick<RuntimeCatalog, "reports">) =>
  catalog.reports![0]!.fields.find((f) => f.id === PATH_FIELD)!

let model: CompiledModel
let server: RuntimeCatalog
beforeAll(async () => {
  model = await modelOf(reportPathFiles())
  server = buildRuntimeCatalog(model)
})
const item = () => server.objects.find((o) => o.name === "Item")!
const attributeId = (name: string) =>
  item().attributes.find((a) => a.name === name)!.id!

describe("a path in from", () => {
  it.each<[string, string[], string, string, object]>([
    ["one name", ["item"], "report.path-length", AT, { field: "stock" }],
    [
      "the scope carrier as the first step",
      ["org", "description"],
      "report.path-length",
      `${AT}/0`,
      { name: "org", reason: "carrier" },
    ],
    [
      "a dimension that refers to several kinds",
      ["placeOwner", "description"],
      "report.path-length",
      `${AT}/0`,
      { reason: "pair" },
    ],
    [
      "a dimension that is no reference",
      ["placeSku", "description"],
      "report.path-length",
      `${AT}/0`,
      { reason: "value" },
    ],
    [
      "a first step the register does not have",
      ["nope", "description"],
      "report.field-unknown",
      `${AT}/0`,
      { name: "nope", step: "dimension" },
    ],
    [
      "the document as the first step",
      ["recorder", "number"],
      "report.field-unknown",
      `${AT}/0`,
      { step: "dimension" },
    ],
    [
      "an attribute the target does not have",
      ["item", "nope"],
      "report.field-unknown",
      `${AT}/1`,
      { name: "nope", owner: "Catalog Item", step: "attribute" },
    ],
    [
      "an attribute that cannot be grouped by",
      ["item", "itemPayload"],
      "report.field-type",
      `${AT}/1`,
      { type: "Json" },
    ],
    [
      "seven names",
      ["item", ...Array<string>(5).fill("parent"), "itemSku"],
      "report.path-length",
      AT,
      { field: "stock" },
    ],
    [
      "a step after a value",
      ["item", "parent", "itemSku", "description"],
      "report.path-length",
      `${AT}/2`,
      { name: "itemSku", reason: "value" },
    ],
    [
      "a step after several kinds",
      ["item", "itemOwner", "description"],
      "report.path-length",
      `${AT}/1`,
      { name: "itemOwner", reason: "pair" },
    ],
    [
      "an attribute the target of a later step does not have",
      ["item", "parent", "nope"],
      "report.field-unknown",
      `${AT}/2`,
      { name: "nope", step: "attribute" },
    ],
    [
      "the last of three that cannot be grouped by",
      ["item", "parent", "itemPayload"],
      "report.field-type",
      `${AT}/2`,
      { type: "Json" },
    ],
    [
      "the version of the target",
      ["item", "version"],
      "report.field-type",
      `${AT}/1`,
      { name: "version" },
    ],
  ])("refuses %s", async (_, path, code, pointer, params) => {
    const { diagnostics } = await compile(reportPathFiles(path))
    expect(errorsOf(diagnostics)).toEqual([
      expect.objectContaining({
        code,
        pointer,
        file: REPORT_FILE,
        params: expect.objectContaining(params) as unknown,
        hint: expect.stringMatching(/./) as unknown,
      }),
    ])
  })

  it("refuses a lazy attribute and says why", async () => {
    const file = "catalogs/Item/Item.meta.json"
    const files = reportPathFiles(["item", "itemSku"])
    const data = JSON.parse(files.get(file)!) as {
      attributes: { name: string; load?: string }[]
      indexes: unknown
    }
    data.attributes.push({
      ...data.attributes.find((a) => a.name === "itemSku")!,
      ...{ id: uuid(791_002), name: "itemLong", physicalName: "item_long" },
      load: "lazy",
    } as never)
    files.set(file, JSON.stringify(data))
    const report = JSON.parse(files.get(REPORT_FILE)!) as {
      fields: { from: object }[]
    }
    report.fields[2]!.from = { stock: ["item", "itemLong"] }
    files.set(REPORT_FILE, JSON.stringify(report))
    const { diagnostics } = await compile(files)
    expect(errorsOf(diagnostics)).toEqual([
      expect.objectContaining({
        code: "report.field-type",
        params: expect.objectContaining({ lazy: "true" }) as unknown,
      }),
    ])
  })

  it("refuses a target the runtime catalog leaves out", () => {
    const id = item().id
    const without = {
      ...model,
      catalogCommands: model.catalogCommands.filter((c) => c.objectId !== id),
    }
    expect(
      reportDiagnostics(without, buildRuntimeCatalog(without))
    ).toContainEqual(
      expect.objectContaining({
        code: "report.field-unknown",
        pointer: `${AT}/1`,
        params: { name: "itemSku", target: "item" },
      })
    )
  })

  // Мутації: ціль посилання чи пари не судиться — звіт падав би внутрішньою
  // помилкою на першій групі зі значенням.
  it.each<[string, boolean, object]>([
    ["reference", false, { ref: NOTE }],
    ["reference", true, { ref: NOTE }],
    ["pair", false, { allowedTypes: [ITEM, NOTE] }],
    ["pair", true, { allowedTypes: [ITEM, NOTE] }],
  ])(
    "refuses a %s to an adopted table as the last name, of an attribute: %s",
    async (_, isAttribute, target) => {
      const own = {
        ...{ id: uuid(791_003), name: "memo", physicalName: "memo_id" },
        ...{ type: "Ref", ...target },
      }
      const files = reportPathFiles(isAttribute ? ["item", "memo"] : "memo")
      const [file, list] = isAttribute
        ? (["catalogs/Item/Item.meta.json", "attributes"] as const)
        : ([
            "accumulation-registers/Stock/Stock.meta.json",
            "dimensions",
          ] as const)
      const data = JSON.parse(files.get(file)!) as Record<string, object[]>
      data[list]!.push(own)
      files.set(file, JSON.stringify(data))
      const { diagnostics } = await compile(files)
      expect(errorsOf(diagnostics)).toEqual([
        expect.objectContaining({
          code: "report.field-unknown",
          pointer: isAttribute ? `${AT}/1` : AT,
          params: { name: "memo", outside: "CustomTable Note" },
          message: expect.stringContaining("CustomTable Note") as unknown,
          hint: expect.stringContaining("as a catalog") as unknown,
        }),
      ])
    }
  )

  // Батько лежить у моделі без власного `id`: синтетичний мусить збігтися з
  // `id` реквізиту каталогу.
  it("takes a standard attribute and a pair of the target", async () => {
    for (const [name, type] of [
      ["parent", "Ref"],
      ["itemOwner", "Ref"],
      ["description", "String"],
    ] as const) {
      const catalog = buildRuntimeCatalog(
        await modelOf(reportPathFiles(["item", name]))
      )
      const column = columnsOf(catalog).get(PATH_FIELD)!
      expect(column).toMatchObject({
        name: PATH_FIELD,
        column: PATH_FIELD,
        type,
      })
      expect(column.pair?.typeColumn).toBe(
        name === "itemOwner" ? `${PATH_FIELD}_type` : undefined
      )
    }
  })
})

const columnsOf = (catalog: RuntimeCatalog) =>
  reportFields(
    catalog.reports![0]!,
    catalog.registers!.find((r) => r.name === "Stock")!,
    catalog.objects
  )

describe("a path in the catalog", () => {
  it("keeps the dimension and names the attribute of the target", () => {
    const { title } = fieldOf(server)
    const from = takenBy(fieldOf(server))
    expect(from).toEqual([
      expect.objectContaining({
        attribute: "item",
        dimension: expect.any(String) as unknown,
        column: "item_id",
        through: [
          {
            object: item().id,
            attribute: attributeId("itemSku"),
            column: "item_sku",
          },
        ],
      }),
    ])
    // Власної назви поле не має: її дає реквізит, а не вимір.
    expect(title).toEqual({ uk: "itemSku (uk)", en: "itemSku (en)" })
  })

  it("the client takes the same column as the server, without SQL names", () => {
    const client = buildClientCatalog(server, model)
    expect(takenBy(fieldOf(client as never))[0]).toEqual({
      source: takenBy(fieldOf(server))[0]!.source,
      attribute: "item",
      dimension: takenBy(fieldOf(server))[0]!.dimension,
      through: [{ object: item().id, attribute: attributeId("itemSku") }],
    })
    const own = reportFields(
      client.reports![0]!,
      client.registers!.find((r) => r.name === "Stock")!,
      client.objects
    ).get(PATH_FIELD)!
    expect(columnsOf(server).get(PATH_FIELD)).toMatchObject(own)
  })

  it("the column has no search column: it lies in the table of the target", async () => {
    const files = reportPathFiles(["item", "description"])
    const file = "catalogs/Item/Item.meta.json"
    const data = JSON.parse(files.get(file)!) as { search: { mode: string } }
    data.search.mode = "startsWith"
    files.set(file, JSON.stringify(data))
    const catalog = buildRuntimeCatalog(await modelOf(files))
    const target = catalog.objects.find((o) => o.name === "Item")!
    expect(
      target.attributes.find((a) => a.name === "description")!.search
    ).toBeDefined()
    expect(columnsOf(catalog).get(PATH_FIELD)).not.toHaveProperty("search")
  })

  // Мутація: `notNull` реквізиту лишено — екран не пропонував би «порожньо».
  it("the field may be empty even when the attribute may not: the reference may", async () => {
    const catalog = buildRuntimeCatalog(
      await modelOf(reportPathFiles(["item", "isFolder"]))
    )
    const target = catalog.objects.find((o) => o.name === "Item")!
    expect(target.attributes.find((a) => a.name === "isFolder")!.notNull).toBe(
      true
    )
    expect(columnsOf(catalog).get(PATH_FIELD)).not.toHaveProperty("notNull")
  })

  it("the schema refuses an attribute the target does not have", () => {
    const broken = structuredClone(server)
    takenBy(fieldOf(broken))[0]!.through![0]!.attribute = uuid(1)
    expect(
      runtimeCatalogSchema
        .safeParse(broken)
        .error?.issues.map((i) => i.path.join("."))
    ).toContain("reports.0.fields.2.from.0.through.0")
  })

  it("readHash changes with the attribute and with its shape", async () => {
    const hash = async (path: string[], length?: number) => {
      const files = reportPathFiles(path)
      if (length !== undefined) {
        const file = "catalogs/Item/Item.meta.json"
        files.set(
          file,
          files
            .get(file)!
            .replace(
              /("name":"itemSku".*?"length":)12/,
              (_, head: string) => `${head}${length}`
            )
        )
      }
      return buildRuntimeCatalog(await modelOf(files)).reports![0]!.readHash
    }
    const own = server.reports![0]!.readHash
    expect(await hash(["item", "itemSku"])).toBe(own)
    expect(await hash(["item", "itemSku"], 20)).not.toBe(own)
    expect(await hash(["item", "itemSlug"])).not.toBe(own)
  })
})

describe("a path of several steps", () => {
  const LONG = ["item", "parent", "parent", "parent", "parent", "itemSku"]

  it("goes through the catalog step by step, the same for the client", async () => {
    const own = await modelOf(reportPathFiles(LONG))
    const catalog = buildRuntimeCatalog(own)
    const parent = { object: item().id, attribute: `${item().id}#parent` }
    const [from] = takenBy(fieldOf(catalog))
    expect(from!.through).toEqual([
      ...Array(4).fill({ ...parent, column: "parent_id" }),
      {
        ...{ object: item().id, attribute: attributeId("itemSku") },
        column: "item_sku",
      },
    ])
    const client = takenBy(
      fieldOf(buildClientCatalog(catalog, own) as never)
    )[0]!
    expect(client.through).toEqual(
      from!.through!.map(({ object, attribute }) => ({ object, attribute }))
    )
    const free = [from!.dimension, ...client.through!.map((s) => s.attribute)]
    const report = catalog.reports![0]!
    expect(reportFieldRef(report, free.join("/"))).toBe(PATH_FIELD)
    expect(columnsOf(catalog).get(PATH_FIELD)!.type).toBe("String")
  })

  // Мутація: кожен крок читає ціль виміру, а не попереднього кроку.
  it.each([
    ["Partner", ["item", "parent", "owner", "code"]],
    ["Users", ["item", "parent", "createdBy", "code"]],
  ])("a step takes its attribute from %s", async (name, path) => {
    const catalog = buildRuntimeCatalog(await modelOf(reportPathFiles(path)))
    const target = catalog.objects.find((o) => o.name === name)!
    expect(takenBy(fieldOf(catalog))[0]!.through!.at(-1)).toMatchObject({
      object: target.id,
      attribute: target.attributes.find((a) => a.name === "code")!.id,
    })
  })

  it("two fields with the same steps are one, those that part at the last step are two", async () => {
    const compiled = async (...paths: string[][]) => {
      const files = reportPathFiles(paths[0])
      const report = JSON.parse(files.get(REPORT_FILE)!) as {
        fields: { id: string; name: string; from: object }[]
      }
      report.fields.push({
        ...{ id: uuid(791_020), name: "again", from: { stock: paths[1] } },
      })
      files.set(REPORT_FILE, JSON.stringify(report))
      return errorsOf((await compile(files)).diagnostics)
    }
    expect(await compiled(LONG, LONG)).toEqual([
      expect.objectContaining({
        ...{ code: "report.duplicate", pointer: "/fields/3/from" },
      }),
    ])
    expect(await compiled(LONG, [...LONG.slice(0, -1), "itemSlug"])).toEqual([])
  })

  it("readHash changes with the shape of every step", async () => {
    const hash = async (path: string[]) =>
      buildRuntimeCatalog(await modelOf(reportPathFiles(path))).reports![0]!
        .readHash
    const long = await hash(["item", "parent", "itemSku"])
    expect(await hash(["item", "itemSku"])).not.toBe(long)
    expect(await hash(["item", "parent", "parent", "itemSku"])).not.toBe(long)
    expect(await hash(["item", "parent", "itemSlug"])).not.toBe(long)
  })
})

describe("names of a path", () => {
  const pathIn = (files: ReadonlyMap<string, string>) =>
    (
      JSON.parse(files.get(REPORT_FILE)!) as {
        fields: { from: { stock: unknown } }[]
      }
    ).fields[2]!.from.stock

  it("follow a rename of the dimension and of the attribute", async () => {
    const files = reportPathFiles()
    const renamed = async (
      target: Parameters<typeof renameElement>[1]["target"],
      newName: string
    ) => {
      const result = await renameElement(files, { target, newName })
      expect(errorsOf(result.diagnostics)).toEqual([])
      return pathIn(applyChanges(files, result.changes))
    }
    expect(
      await renamed(
        { kind: "AccumulationRegister", name: "Stock", element: ["item"] },
        "goods"
      )
    ).toEqual(["goods", "itemSku"])
    expect(await renamed({ ...ITEM, element: ["itemSku"] }, "article")).toEqual(
      ["item", "article"]
    )
  })

  it("follow a rename at a later step", async () => {
    const files = reportPathFiles(["item", "parent", "itemSku"])
    const result = await renameElement(files, {
      ...{ target: { ...ITEM, element: ["itemSku"] }, newName: "article" },
    })
    expect(errorsOf(result.diagnostics)).toEqual([])
    expect(pathIn(applyChanges(files, result.changes))).toEqual([
      ...["item", "parent", "article"],
    ])
  })

  it("hold the attribute from deletion", async () => {
    const result = await deleteElement(reportPathFiles(["item", "itemSlug"]), {
      target: { ...ITEM, element: ["itemSlug"] },
    })
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "operation.delete-referenced",
        file: REPORT_FILE,
        pointer: `${AT}/1`,
      })
    )
  })
})

describe("the content of a path under the same id", () => {
  const refusals = async (path: string | string[]) => {
    const { diagnostics } = await compile(reportPathFiles(path), {
      baseline: reportPathFiles(),
    })
    return errorsOf(diagnostics)
  }
  // Мутація: ключ змісту — лише перші два кроки.
  it("another third step needs a new id", async () => {
    const { diagnostics } = await compile(
      reportPathFiles(["item", "parent", "itemSlug"]),
      { baseline: reportPathFiles(["item", "parent", "itemSku"]) }
    )
    expect(errorsOf(diagnostics)).toEqual([
      expect.objectContaining({
        code: "report.content-changed",
        params: expect.objectContaining({
          ...{ before: "item.parent.itemSku", after: "item.parent.itemSlug" },
        }) as unknown,
      }),
    ])
  })

  it("another attribute, or the dimension itself, needs a new id", async () => {
    expect(await refusals(["item", "itemSku"])).toEqual([])
    for (const [path, after] of [
      [["item", "itemSlug"], "item.itemSlug"],
      // Той самий реквізит за іншим виміром.
      [["placeItem", "itemSku"], "placeItem.itemSku"],
      ["placeSku", "placeSku"],
    ] as const) {
      expect(await refusals(path as string)).toEqual([
        expect.objectContaining({
          code: "report.content-changed",
          pointer: AT,
          params: expect.objectContaining({
            before: "item.itemSku",
            after,
          }) as unknown,
        }),
      ])
    }
  })
})
