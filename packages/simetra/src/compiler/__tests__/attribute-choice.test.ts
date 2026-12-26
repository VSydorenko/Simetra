import { describe, expect, it } from "vitest"
import {
  applyChanges,
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  renameElement,
} from "simetra/compiler"
import {
  attribute,
  catalog,
  customTable,
  document,
  metaFiles,
  project,
  uuid,
} from "./helpers"
import {
  ROLE_FILE,
  commandCoreLayer,
  grant,
  objects,
  policyDomain,
  role,
  writeRoles,
} from "./fixtures/rights"

type Json = Record<string, unknown>

const CONTRACT = "catalogs/Contract/Contract.meta.json"
const ISSUE = "documents/Issue/Issue.meta.json"

const refTo = (name: string, overrides: Json = {}, kind = "Catalog") => ({
  type: "Ref",
  ref: { kind, name },
  ...overrides,
})

const clients = {
  type: "Ref",
  allowedTypes: [
    { kind: "Catalog", name: "Client" },
    { kind: "Catalog", name: "Supplier" },
  ],
}

/** Накладна з полем «Договір» у шапці й у рядку; клієнт — у шапці. */
function files({
  header,
  line,
  lineAttributes = [],
  contract = {},
  field = refTo("Contract"),
}: {
  header?: Record<string, string>
  line?: Record<string, string>
  lineAttributes?: Json[]
  contract?: Json
  field?: Json
} = {}) {
  return metaFiles({
    "project.meta.json": project(),
    "catalogs/Client/Client.meta.json": catalog("Client"),
    "catalogs/Supplier/Supplier.meta.json": catalog("Supplier"),
    [CONTRACT]: catalog("Contract", {
      owners: [{ kind: "Catalog", name: "Client" }],
      hierarchyType: "ItemsOnly",
      attributes: [
        attribute("payer", refTo("Client")),
        attribute("latePayer", refTo("Client", { load: "lazy" })),
        attribute("payers", refTo("Client", { array: true })),
        attribute("party", clients),
        attribute("status", refTo("Status", {}, "Enumeration")),
        attribute("signed"),
      ],
      ...contract,
    }),
    "enumerations/Status/Status.meta.json": {
      id: uuid(730),
      kind: "Enumeration",
      name: "Status",
      physicalName: "status",
      values: [{ id: uuid(731), name: "Open", physicalName: "open" }],
    },
    "custom-tables/Ledger/Ledger.meta.json": customTable("Ledger", {
      primaryKey: { columns: ["id"] },
    }),
    [ISSUE]: document("Issue", {
      attributes: [
        attribute("client", refTo("Client")),
        attribute("supplier", refTo("Supplier")),
        attribute("status", refTo("Status", {}, "Enumeration")),
        attribute("contract", { ...field, choice: header }),
      ],
      tabularSections: [
        {
          id: uuid(740),
          name: "lines",
          physicalName: "issue_lines",
          attributes: [
            ...lineAttributes,
            attribute("contract", refTo("Contract", { choice: line })),
          ],
        },
      ],
    }),
  })
}

/** Запис каталогу мають лише об'єкти з правами, тож накладна — у домені прав. */
function withRights(own: ReadonlyMap<string, string>): Map<string, string> {
  const files = policyDomain(writeRoles(), commandCoreLayer(), {
    [ROLE_FILE("Clerk")]: role(uuid(745), "Clerk", "global", {
      grants: [
        grant(
          objects(["Catalog", "Contract"], ["Document", "Issue"]),
          ["read", "create", "update"],
          "any"
        ),
      ],
    }),
  })
  for (const [path, text] of own) {
    if (path === "project.meta.json") continue
    files.set(path, JSON.stringify({ ...JSON.parse(text), scope: "none" }))
  }
  return files
}

const HEADER = "/attributes/3/choice"

describe("choice", () => {
  it.each<[string, Parameters<typeof files>[0], string, unknown, unknown]>([
    [
      "a header attribute by the single owner",
      { header: { owner: "client" } },
      "Issue",
      [{ attribute: "owner", from: "client" }],
      undefined,
    ],
    [
      "a line attribute by the value of the line, not of the header",
      {
        line: { owner: "client" },
        lineAttributes: [attribute("client", refTo("Client"))],
      },
      "Issue",
      undefined,
      [{ attribute: "owner", from: "client" }],
    ],
    [
      "a line attribute by the value of the header",
      { line: { payer: "client" } },
      "Issue",
      undefined,
      [{ attribute: "payer", from: "client", header: true }],
    ],
    [
      // Стандартний `parent` рядка — сам документ-власник, а не батько шапки.
      "a line attribute by the parent of the header",
      {
        contract: {
          attributes: [],
          tabularSections: [
            {
              id: uuid(741),
              name: "annexes",
              physicalName: "contract_annexes",
              attributes: [
                attribute(
                  "contract",
                  refTo("Contract", { choice: { parent: "parent" } })
                ),
              ],
            },
          ],
        },
      },
      "Contract",
      undefined,
      [{ attribute: "parent", from: "parent", header: true }],
    ],
  ])("reaches the client catalog: %s", async (_, input, name, header, line) => {
    const { model, diagnostics } = await compile(withRights(files(input)))
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const { objects: entries } = buildClientCatalog(
      buildRuntimeCatalog(model!),
      model!
    )
    const entryOf = (object: string) => entries.find((o) => o.name === object)!
    const entry = entryOf(name)
    const choiceIn = (attributes: typeof entry.attributes) =>
      attributes.find((a) => a.name === "contract")?.choice
    expect(choiceIn(entry.attributes)).toEqual(header)
    expect(choiceIn(entry.tabularSections[0]!.attributes)).toEqual(line)
    // Без цілі у власника умова була б, а порівнювати й вибирати не було б чого.
    expect(
      entryOf("Contract").attributes.find((a) => a.name === "owner")
    ).toMatchObject({
      type: "Ref",
      ref: { object: model!.objects.find((o) => o.name === "Client")!.id },
    })
  })

  it.each<[string, Parameters<typeof files>[0], [string, string][]]>([
    [
      "unknown names of both sides",
      { header: { missing: "client", owner: "absent" } },
      [
        ["reference.unresolved", `${HEADER}/missing`],
        ["reference.unresolved", `${HEADER}/owner`],
      ],
    ],
    [
      "a target attribute that is not a single Ref to an object",
      {
        header: {
          signed: "client",
          status: "client",
          payers: "client",
          party: "client",
          ref: "client",
        },
      },
      ["party", "payers", "ref", "signed", "status"].map((name) => [
        "choice.attribute-type",
        `${HEADER}/${name}`,
      ]),
    ],
    [
      "an own attribute that is not a single Ref to an object",
      { header: { owner: "status" } },
      [["choice.attribute-type", `${HEADER}/owner`]],
    ],
    [
      "an owner of several kinds",
      {
        header: { owner: "client" },
        contract: { owners: clients.allowedTypes },
      },
      [["choice.attribute-type", `${HEADER}/owner`]],
    ],
    [
      "a field that refers to an adopted table",
      {
        header: { id: "client" },
        field: refTo("Ledger", {}, "CustomTable"),
      },
      [["choice.attribute-type", HEADER]],
    ],
    [
      "a field that refers to an enumeration",
      {
        header: { owner: "client" },
        field: refTo("Status", {}, "Enumeration"),
      },
      [["choice.attribute-type", HEADER]],
    ],
    [
      "references to different objects",
      { header: { owner: "supplier" } },
      [["choice.target-mismatch", `${HEADER}/owner`]],
    ],
    [
      "a line value of another object than the header value of the same name",
      {
        line: { owner: "client" },
        lineAttributes: [attribute("client", refTo("Supplier"))],
      },
      [
        [
          "choice.target-mismatch",
          "/tabularSections/0/attributes/1/choice/owner",
        ],
      ],
    ],
    [
      "a lazy target attribute",
      { header: { latePayer: "client" } },
      [["choice.attribute-lazy", `${HEADER}/latePayer`]],
    ],
  ])("refuses %s", async (_, input, expected) => {
    const { diagnostics } = await compile(files(input))
    expect(
      diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => [d.code, d.file, d.pointer])
    ).toEqual(expected.map(([code, pointer]) => [code, ISSUE, pointer]))
  })

  // Ключ і значення мають одне місце у файлі: перейменування одного боку не
  // сміє зачепити другого.
  it.each([
    ["the target attribute", "Catalog", "Contract", "payer", "buyer: client"],
    ["the own attribute", "Document", "Issue", "client", "payer: buyer"],
  ] as const)("renames %s", async (_, kind, name, element, expected) => {
    const before = files({ header: { payer: "client" } })
    const result = await renameElement(before, {
      target: { kind, name, element: [element] },
      newName: "buyer",
    })
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const after = JSON.parse(
      applyChanges(before, result.changes).get(ISSUE)!
    ) as { attributes: { choice?: Record<string, string> }[] }
    expect(
      Object.entries(after.attributes[3]!.choice!).map((pair) =>
        pair.join(": ")
      )
    ).toEqual([expected])
  })
})
