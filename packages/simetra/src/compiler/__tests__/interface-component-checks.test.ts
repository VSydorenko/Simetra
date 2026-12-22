import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import {
  attribute,
  catalog,
  customTable,
  metaFiles,
  project,
  uuid,
} from "./helpers"

// Реквізит-ключ запиту читання (спека UI-1 §5.1): у нього хост підставляє ключ
// поточного запису, тож він мусить ключ і нести.

const PANEL = "interface-components/Panel/Panel.meta.json"
const TONE = { kind: "Enumeration", name: "Tone" }
const PARTY = { kind: "Catalog", name: "Party" }

const base = {
  "project.meta.json": project({ database: { provider: "postgres" } }),
  "catalogs/Party/Party.meta.json": catalog("Party"),
  "enumerations/Tone/Tone.meta.json": {
    id: uuid(1),
    kind: "Enumeration",
    name: "Tone",
    physicalName: "tone",
    values: [{ id: uuid(2), name: "Soft", physicalName: "soft" }],
  },
  "catalogs/Deal/Deal.meta.json": catalog("Deal", {
    owners: [PARTY],
    hierarchyType: "FoldersAndItems",
    attributes: [
      attribute("party", { type: "Ref", ref: PARTY }),
      attribute("either", {
        type: "Ref",
        allowedTypes: [PARTY, { kind: "Catalog", name: "Deal" }],
      }),
      attribute("parties", { type: "Ref", ref: PARTY, array: true }),
      attribute("tone", { type: "Ref", ref: TONE }),
      attribute("token", { type: "UUID" }),
    ],
  }),
  "custom-tables/Log/Log.meta.json": customTable("Log", {
    columns: (
      [
        ["id", { type: "UUID" }],
        ["party", { type: "Raw", pgType: "uuid" }],
        ["deal", { type: "Ref", ref: { kind: "Catalog", name: "Deal" } }],
        ["marks", { type: "UUID", array: true }],
        ["note", { type: "Text" }],
      ] as const
    ).map(([name, type], index) => ({
      id: uuid(20 + index),
      name,
      physicalName: name,
      ...type,
    })),
  }),
}

async function refused(kind: string, name: string, keyAttribute: string) {
  const result = await compile(
    metaFiles({
      ...base,
      [PANEL]: {
        id: uuid(10),
        kind: "InterfaceComponent",
        name: "Panel",
        readQueries: [{ object: { kind, name }, keyAttribute }],
      },
    })
  )
  return result.diagnostics.filter((d) => d.severity === "error")
}

describe("keyAttribute of a read query", () => {
  it.each([
    ["Catalog", "Deal", "party"],
    ["Catalog", "Deal", "either"],
    // Стандартні поля-посилання: власник і батько.
    ["Catalog", "Deal", "owner"],
    ["Catalog", "Deal", "parent"],
    ["CustomTable", "Log", "id"],
    ["CustomTable", "Log", "party"],
    ["CustomTable", "Log", "deal"],
  ])("accepts %s %s.%s", async (kind, name, key) => {
    expect(await refused(kind, name, key)).toEqual([])
  })

  it.each([
    ["Catalog", "Deal", "parties", "Ref[]"],
    ["Catalog", "Deal", "tone", "Ref"],
    ["Catalog", "Deal", "token", "UUID"],
    ["Catalog", "Deal", "description", "String"],
    ["CustomTable", "Log", "marks", "UUID[]"],
    ["CustomTable", "Log", "note", "Text"],
  ])("refuses %s %s.%s", async (kind, name, key, type) => {
    const [only, ...rest] = await refused(kind, name, key)
    expect(rest).toEqual([])
    expect(only).toMatchObject({
      code: "interface.query-key-attribute",
      file: PANEL,
      pointer: "/readQueries/0/keyAttribute",
      params: {
        kind,
        object: name,
        attribute: key,
        type,
        attributes:
          name === "Deal" ? "parent, owner, party, either" : "id, party, deal",
      },
    })
  })
})
