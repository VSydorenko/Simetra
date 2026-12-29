import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import { isObjectTable } from "simetra/model"
import { contentColumns } from "../mechanics-units"
import { commandWriteColumns } from "../rights/command-columns"
import { catalog, metaFiles, project, uuid } from "./helpers"

const ORG_FILE = "catalogs/Organization/Organization.meta.json"
const FILE_FILE = "catalogs/Attachment/Attachment.meta.json"
const storage = { maxBytes: 1024, mediaTypes: ["image/png"] }

function files(overrides: Record<string, unknown> = {}) {
  return {
    "project.meta.json": project({
      defaultSchema: "app",
      scopeKinds: [
        {
          id: uuid(80),
          name: "org",
          physicalName: "org_id",
          root: { object: { kind: "Catalog", name: "Organization" } },
          setFunction: { name: "org_set" },
        },
      ],
    }),
    [ORG_FILE]: catalog("Organization", { scope: "org" }),
    [FILE_FILE]: catalog("Attachment", { scope: "none", storage }),
    ...overrides,
  }
}

describe("catalog storage in the compiler", () => {
  it("lays file columns into the table; size and type stay out of command and content columns", async () => {
    const result = await compile(metaFiles(files()))
    const table = result.model?.physical.tables
      .filter(isObjectTable)
      .find((t) => t.name === "attachment")
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    expect(table).toBeDefined()
    const names = table!.columns.map((c) => c.name)
    expect(names).toEqual(
      expect.arrayContaining(["file_name", "file_size", "file_content_type"])
    )
    const { base, update } = commandWriteColumns(table!, {
      attributeCase: "camelCase",
      main: true,
      users: false,
      fixed: undefined,
      recordSet: undefined,
    })
    for (const list of [base, update].map((l) => l.map((c) => c.name))) {
      expect(list).toContain("file_name")
      expect(list).not.toContain("file_size")
      expect(list).not.toContain("file_content_type")
    }
    const content = contentColumns(table!, "camelCase").map((c) => c.name)
    expect(content).toContain("file_name")
    expect(content).not.toContain("file_size")
    expect(content).not.toContain("file_content_type")
  })

  // Рядок зветься іменем файлу, тож індекси порядку й початку стоять під ним,
  // а не під найменуванням.
  describe("the file name represents a row", () => {
    const attachment = async (extra: Record<string, unknown> = {}) => {
      const result = await compile(
        metaFiles(
          files({
            [FILE_FILE]: catalog("Attachment", {
              scope: "none",
              storage,
              ...extra,
            }),
          })
        )
      )
      expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual(
        []
      )
      const table = result
        .model!.physical.tables.filter(isObjectTable)
        .find((t) => t.name === "attachment")!
      return {
        searchColumns: table.columns
          .filter((c) => c.origin.searchOf !== undefined)
          .map((c) => c.name),
        keys: table.indexes.map((i) =>
          i.keys.map((k) => ("column" in k ? k.column : k.expression)).join()
        ),
      }
    }

    it("the order index and the search column are over the file name", async () => {
      const { searchColumns, keys } = await attachment()
      expect(searchColumns).toEqual(["file_name_search"])
      expect(keys).toContain("file_name,id")
      expect(keys).toContain("file_name_search")
      expect(keys.filter((k) => k.includes("description"))).toEqual([])
    })

    it("a declared search by the start of the description keeps its column", async () => {
      const { searchColumns } = await attachment({
        search: { fields: ["fileName", "description"], mode: "startsWith" },
      })
      expect(searchColumns.sort()).toEqual([
        "description_search",
        "file_name_search",
      ])
    })
  })

  it("rejects storage on the root of a scope kind", async () => {
    const result = await compile(
      metaFiles(
        files({
          [ORG_FILE]: catalog("Organization", { scope: "org", storage }),
        })
      )
    )
    expect(
      result.diagnostics
        .filter((d) => d.code === "storage.incompatible")
        .map((d) => [d.file, d.pointer])
    ).toEqual([[ORG_FILE, "/storage"]])
  })

  it("reports a schema conflict with the setting's pointer", async () => {
    const result = await compile(
      metaFiles(
        files({
          [FILE_FILE]: catalog("Attachment", {
            scope: "none",
            storage,
            hierarchyType: "FoldersAndItems",
          }),
        })
      )
    )
    expect(
      result.diagnostics
        .filter((d) => d.code === "storage.incompatible")
        .map((d) => [d.file, d.pointer])
    ).toEqual([[FILE_FILE, "/hierarchyType"]])
  })
})
