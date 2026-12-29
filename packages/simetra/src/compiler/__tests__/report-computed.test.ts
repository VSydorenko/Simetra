import { beforeAll, describe, expect, it } from "vitest"
import {
  applyChanges,
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  emitObjectModules,
  renameElement,
  type CompiledModel,
} from "simetra/compiler"
import {
  reportFields,
  runtimeCatalogSchema,
  type RuntimeCatalog,
} from "simetra/model"
import {
  COMPUTED_FIELD,
  REPORT_MODULE,
  reportComputedFiles,
  type ComputedField,
} from "./fixtures/report-computed"
import { REPORT_FILE, reportPathFiles } from "./fixtures/report-path"
import { uuid } from "./helpers"

// Поле звіту, яке рахує код застосунку (#1718): оголошення, модуль, каталоги,
// `readHash`, зміст під тим самим `id`.

const AT = "/fields/2/computed"
const COLOR = { type: "Ref", ref: { kind: "Enumeration", name: "Color" } }
const PARTNER = { type: "Ref", ref: { kind: "Catalog", name: "Partner" } }

const errorsOf = (diagnostics: readonly { severity: string }[]) =>
  diagnostics.filter((d) => d.severity === "error")
const compiled = async (files: ReadonlyMap<string, string>) =>
  errorsOf((await compile(files)).diagnostics)

async function modelOf(files: ReadonlyMap<string, string>) {
  const { model, diagnostics } = await compile(files)
  expect(errorsOf(diagnostics)).toEqual([])
  return model!
}

const fieldOf = (catalog: Pick<RuntimeCatalog, "reports">) =>
  catalog.reports![0]!.fields.find((f) => f.id === COMPUTED_FIELD)!

let model: CompiledModel
let server: RuntimeCatalog
beforeAll(async () => {
  model = await modelOf(reportComputedFiles())
  server = buildRuntimeCatalog(model)
})
const objectOf = (name: string) =>
  server.objects.find((one) => one.name === name)!
const itemId = () =>
  server
    .registers!.find((r) => r.name === "Stock")!
    .fields.find((f) => f.name === "item")!.id!

describe("the declaration of a field computed by code", () => {
  it.each<[string, Partial<ComputedField>, string, string, object]>([
    [
      "an empty path",
      { of: [] },
      "report.path-length",
      `${AT}/of`,
      { field: "of" },
    ],
    [
      "a path of six names",
      { of: ["item", ...Array<string>(5).fill("parent")] },
      "report.path-length",
      `${AT}/of`,
      { field: "of" },
    ],
    [
      "a dimension that refers to no object",
      { of: ["placeSku"] },
      "report.path-length",
      `${AT}/of/0`,
      { name: "placeSku", reason: "value" },
    ],
    [
      "an attribute that refers to several kinds",
      { of: ["item", "itemOwner"] },
      "report.path-length",
      `${AT}/of/1`,
      { name: "itemOwner", reason: "pair" },
    ],
    [
      "the scope carrier",
      { of: ["org"] },
      "report.path-length",
      `${AT}/of/0`,
      { name: "org", reason: "carrier" },
    ],
    [
      "a dimension the register does not have",
      { of: ["nope"] },
      "report.field-unknown",
      `${AT}/of/0`,
      { name: "nope", step: "dimension" },
    ],
    [
      "an attribute the object does not have",
      { of: ["item", "nope"] },
      "report.field-unknown",
      `${AT}/of/1`,
      { name: "nope", step: "attribute" },
    ],
    [
      "a type that cannot be grouped by",
      { type: { type: "Json" } },
      "report.field-type",
      `${AT}/type`,
      { type: "Json" },
    ],
    [
      "a text without a limit",
      { type: { type: "Text" } },
      "report.field-type",
      `${AT}/type`,
      { type: "Text", unbounded: "true" },
    ],
    [
      "a value that refers to an object outside the catalog",
      {
        type: { type: "Ref", ref: { kind: "CustomTable", name: "Note" } },
      },
      "report.field-unknown",
      `${AT}/type`,
      { outside: "CustomTable Note" },
    ],
    [
      "an array",
      { type: { type: "Integer", array: true } },
      "file.unknown-key",
      `${AT}/type/array`,
      { key: "array" },
    ],
    [
      "a string without a length",
      { type: { type: "String" } },
      "type.length-required",
      `${AT}/type/length`,
      {},
    ],
  ])("refuses %s", async (_, computed, code, pointer, params) => {
    expect(await compiled(reportComputedFiles(computed))).toEqual([
      expect.objectContaining({
        ...{ code, pointer, file: REPORT_FILE },
        params: expect.objectContaining(params) as unknown,
      }),
    ])
  })

  it.each([
    ["both from and computed", { from: { stock: "item" } }],
    ["neither", { computed: undefined }],
  ])("refuses a field with %s", async (_, rest) => {
    expect(await compiled(reportComputedFiles({}, rest))).toEqual([
      expect.objectContaining({
        ...{ code: "report.field-value", pointer: "/fields/2" },
      }),
    ])
  })

  // Мутація: поле з коду не описане — тоді жоден відбір звіту не судився б.
  it("judges a filter by the declared type", async () => {
    const files = reportComputedFiles({ type: { type: "Integer" } })
    const report = JSON.parse(files.get(REPORT_FILE)!) as {
      variants: { filters: unknown }[]
    }
    report.variants[0]!.filters = [
      { where: { attribute: "segment", op: "contains", value: "a" } },
    ]
    files.set(REPORT_FILE, JSON.stringify(report))
    expect(await compiled(files)).toEqual([
      expect.objectContaining({ code: "interface.condition-operator" }),
    ])
  })

  it("two fields of one object are two fields, whatever their type", async () => {
    const files = reportComputedFiles()
    const report = JSON.parse(files.get(REPORT_FILE)!) as { fields: object[] }
    report.fields.push({
      ...report.fields[2],
      ...{ id: uuid(792_002), name: "rank" },
    })
    files.set(REPORT_FILE, JSON.stringify(report))
    expect(await compiled(files)).toEqual([])
  })
})

describe("how many fields computed by code a variant names", () => {
  const variantOf = (count: number) => {
    const files = reportComputedFiles()
    const report = JSON.parse(files.get(REPORT_FILE)!) as {
      fields: object[]
      variants: Record<string, unknown>[]
    }
    const names = Array.from({ length: count }, (_, i) => `code${i}`)
    names.forEach((name, i) =>
      report.fields.push({
        ...report.fields[2],
        ...{ id: uuid(792_010 + i), name },
      })
    )
    report.variants[0]!.filters = names.map((attribute) => ({
      where: { attribute, op: "isNull" },
    }))
    // Друге місце того самого поля нового поля не додає.
    report.variants[0]!.order = [{ by: "code0", direction: "asc" }]
    return files.set(REPORT_FILE, JSON.stringify(report))
  }

  it("four are taken, the fifth is refused at its place", async () => {
    expect(await compiled(variantOf(4))).toEqual([])
    expect(await compiled(variantOf(5))).toEqual([
      expect.objectContaining({
        ...{ code: "report.computed-fields", file: REPORT_FILE },
        ...{
          pointer: "/variants/0/filters/4/where/attribute",
          params: { name: "code4" },
        },
      }),
    ])
  })
})

describe("the module of a report", () => {
  it("is required by a field computed by code", async () => {
    const files = reportComputedFiles()
    files.delete(REPORT_MODULE)
    expect(await compiled(files)).toEqual([
      expect.objectContaining({
        ...{ code: "report.module-missing", file: REPORT_FILE, pointer: AT },
        params: { name: "segment", file: REPORT_MODULE, report: "StockFlow" },
      }),
    ])
  })

  it("is refused beside a report without such a field", async () => {
    const files = reportPathFiles().set(REPORT_MODULE, "export default {}")
    expect(await compiled(files)).toEqual([
      expect.objectContaining({
        ...{ code: "report.module-unused", file: REPORT_MODULE },
      }),
    ])
  })

  it("stands in the generated map beside the modules of objects", () => {
    const lines = emitObjectModules(model).split("\n")
    const line = lines.find((one) => one.includes('"Report.StockFlow"'))!
    const name = /module\d+/.exec(line)![0]
    expect(lines).toContain(
      `import ${name} from ${JSON.stringify(`#metadata/${REPORT_MODULE}`)}`
    )
  })
})

describe("a field computed by code in the catalogs", () => {
  it("names the path to the object by ids and carries the whole attribute", () => {
    const field = fieldOf(server)
    expect(field).not.toHaveProperty("from")
    expect(field).toMatchObject({
      computed: {
        of: itemId(),
        attribute: {
          ...{ type: "String", maxLength: 20, castType: "character varying" },
          pgType: "character varying(20)",
        },
      },
    })
  })

  it("gives the client the same, without database types and the module", () => {
    const client = buildClientCatalog(server, model)
    expect(fieldOf(client as never)).toEqual({
      ...{ id: COMPUTED_FIELD, name: "segment" },
      computed: {
        of: itemId(),
        attribute: {
          ...{ name: COMPUTED_FIELD, column: COMPUTED_FIELD, type: "String" },
          ...{ maxLength: 20, required: false, insert: false, update: false },
        },
      },
    })
    expect(JSON.stringify(client)).not.toContain(".module.ts")
  })

  it("goes through references to the object", async () => {
    const catalog = buildRuntimeCatalog(
      await modelOf(reportComputedFiles({ of: ["item", "parent"] }))
    )
    expect(fieldOf(catalog)).toMatchObject({
      computed: { of: `${itemId()}/${objectOf("Item").id}#parent` },
    })
  })

  it("a reference names its object, an enumeration its values", async () => {
    const attributeOf = async (type: object) => {
      const field = fieldOf(
        buildRuntimeCatalog(
          await modelOf(
            reportComputedFiles({ type: type as ComputedField["type"] })
          )
        )
      )
      return "computed" in field ? field.computed.attribute : undefined
    }
    expect(await attributeOf(PARTNER)).toMatchObject({
      ...{ type: "Ref", castType: "uuid" },
      ref: { object: objectOf("Partner").id },
    })
    const color = await attributeOf(COLOR)
    expect(color).not.toHaveProperty("ref")
    expect(color!.enumValues!.length).toBeGreaterThan(0)
    expect(color!.enumValues![0]).toHaveProperty("title")
  })

  it("the resolver gives it like any other field", () => {
    const fields = reportFields(
      server.reports![0]!,
      server.registers!.find((r) => r.name === "Stock")!,
      server.objects
    )
    expect(fields.get(COMPUTED_FIELD)).toMatchObject({
      ...{ name: COMPUTED_FIELD, column: COMPUTED_FIELD, type: "String" },
    })
    expect(fields.path(COMPUTED_FIELD)).toMatchObject({
      of: { root: { name: "item" }, steps: [] },
    })
  })

  it("the schema refuses a path the catalog does not have", () => {
    const broken = structuredClone(server)
    const field = fieldOf(broken)
    if ("computed" in field) field.computed.of = `${itemId()}/${itemId()}`
    expect(
      runtimeCatalogSchema
        .safeParse(broken)
        .error?.issues.map((i) => i.path.join("."))
    ).toEqual(["reports.0.fields.2.computed.of"])
  })

  it("readHash changes with the path, the type and its values, not with the name", async () => {
    const hash = async (computed: Partial<ComputedField>, rest?: object) =>
      buildRuntimeCatalog(
        await modelOf(
          reportComputedFiles(computed, rest as Record<string, unknown>)
        )
      ).reports![0]!.readHash
    const own = server.reports![0]!.readHash
    expect(await hash({}, { name: "rank" })).toBe(own)
    const others = [
      await hash({ of: ["placeItem"] }),
      await hash({ type: { type: "String", length: 30 } }),
      await hash({ type: COLOR }),
      await hash({ type: PARTNER }),
      await hash({
        type: { type: "Ref", ref: { kind: "Catalog", name: "Item" } },
      }),
    ]
    expect(new Set([own, ...others]).size).toBe(others.length + 1)
  })
})

describe("the names of a field computed by code", () => {
  const computedIn = (files: ReadonlyMap<string, string>) =>
    (
      JSON.parse(files.get(REPORT_FILE)!) as {
        fields: { computed: ComputedField }[]
      }
    ).fields[2]!.computed

  it.each<
    [
      string,
      Parameters<typeof renameElement>[1]["target"],
      Partial<ComputedField>,
    ]
  >([
    [
      "the dimension",
      { kind: "AccumulationRegister", name: "Stock", element: ["item"] },
      { of: ["renamed", "itemItem"] },
    ],
    [
      "the attribute",
      { kind: "Catalog", name: "Item", element: ["itemItem"] },
      { of: ["item", "renamed"] },
    ],
  ])("follow a rename of %s", async (_, target, expected) => {
    const files = reportComputedFiles({ of: ["item", "itemItem"] })
    const result = await renameElement(files, { target, newName: "renamed" })
    expect(errorsOf(result.diagnostics)).toEqual([])
    expect(computedIn(applyChanges(files, result.changes))).toMatchObject(
      expected
    )
  })
})

describe("the content of a field computed by code under the same id", () => {
  const refusals = async (computed: Partial<ComputedField>, rest = {}) =>
    errorsOf(
      (
        await compile(reportComputedFiles(computed, rest), {
          baseline: reportComputedFiles(),
        })
      ).diagnostics
    )

  it("a longer string is the same field", async () => {
    expect(await refusals({ type: { type: "String", length: 30 } })).toEqual([])
  })

  it.each<[string, Partial<ComputedField>, string, object]>([
    [
      "another object",
      { of: ["placeItem"] },
      `${AT}/of`,
      { property: "computed.of", before: "item", after: "placeItem" },
    ],
    [
      "another type",
      { type: { type: "Integer" } },
      `${AT}/type`,
      { property: "computed.type", before: "String", after: "Integer" },
    ],
    [
      "a reference to another object",
      { type: PARTNER },
      `${AT}/type`,
      { property: "computed.type", after: "Ref Catalog.Partner" },
    ],
  ])("%s needs a new id", async (_, computed, pointer, params) => {
    expect(await refusals(computed)).toEqual([
      expect.objectContaining({
        ...{ code: "report.content-changed", pointer },
        params: expect.objectContaining(params) as unknown,
      }),
    ])
  })

  it("a dimension in place of code needs a new id", async () => {
    const { diagnostics } = await compile(
      reportComputedFiles({}, { computed: undefined, from: { stock: "item" } }),
      { baseline: reportComputedFiles() }
    )
    expect(errorsOf(diagnostics)).toContainEqual(
      expect.objectContaining({
        code: "report.content-changed",
        params: expect.objectContaining({
          ...{ property: "kind", before: "computed", after: "from" },
        }) as unknown,
      })
    )
  })
})
