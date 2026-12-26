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
  MEMBER_FILE,
  ORGANIZATION_FILE,
  ROLE_FILE,
  catalog as rightsCatalog,
  commandCoreLayer,
  grant,
  objects,
  policyDomain,
  role,
  rootCreationDomain,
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

  // Хост звіряє базу за каталогом (`kernelHash`), а план — за текстом SQL: умова
  // міняє лише тіло `save` свого об'єкта, решта бази лишається собою.
  it("changes only the save function of its own object", async () => {
    // Одні й ті самі файли: помічник `attribute` дає новий id щоразу
    const own = files({
      header: { owner: "client" },
      line: { payer: "client" },
    })
    const plain = new Map(own)
    plain.set(
      ISSUE,
      JSON.stringify(
        JSON.parse(own.get(ISSUE)!, (key, value: unknown) =>
          key === "choice" ? undefined : value
        )
      )
    )
    const built = async (input: ReadonlyMap<string, string>) => {
      const { model } = await compile(withRights(input))
      return {
        units: new Map(model!.sqlUnits.map((u) => [u.identity, u.sql])),
        hashes: buildRuntimeCatalog(model!).objects.map((o) => [
          o.name,
          o.kernelHash,
        ]),
      }
    }
    const [without, withChoice] = [await built(plain), await built(own)]
    expect([...withChoice.units.keys()]).toEqual([...without.units.keys()])
    expect(
      [...withChoice.units.keys()].filter(
        (id) => withChoice.units.get(id) !== without.units.get(id)
      )
    ).toEqual(["function:public.issue_save(jsonb,int8,jsonb)"])
    expect(withChoice.hashes).toEqual(without.hashes)
    expect(
      [...without.units.values()].filter((sql) =>
        /choice\.mismatch|v_fits|v_moved/.test(sql)
      )
    ).toEqual([])
  })

  // Створення кореня — другий шлях запису тих самих реквізитів
  it("judges the root of a scope and the record of its creator", async () => {
    const pact = { owner: "customer" }
    const layer = (choice: Json) => ({
      "catalogs/Customer/Customer.meta.json": rightsCatalog(
        uuid(8750),
        "Customer",
        "customer",
        { scope: "none" }
      ),
      "catalogs/Pact/Pact.meta.json": rightsCatalog(
        uuid(8751),
        "Pact",
        "pact",
        { scope: "none", owners: [{ kind: "Catalog", name: "Customer" }] }
      ),
      ...Object.fromEntries(
        [ORGANIZATION_FILE, MEMBER_FILE].map((path) => {
          const held = JSON.parse(rootCreationDomain().get(path)!) as {
            attributes?: Json[]
          }
          const base = path === MEMBER_FILE ? 8760 : 8770
          return [
            path,
            {
              ...held,
              attributes: [
                ...(held.attributes ?? []),
                {
                  id: uuid(base),
                  name: "customer",
                  physicalName: "customer_id",
                  ...refTo("Customer"),
                },
                {
                  id: uuid(base + 1),
                  name: "pact",
                  physicalName: "pact_id",
                  ...refTo("Pact", choice),
                },
              ],
            },
          ]
        })
      ),
    })
    const bodies = async (choice: Json) => {
      const files = rootCreationDomain()
      for (const [path, json] of Object.entries(layer(choice)))
        files.set(path, JSON.stringify(json))
      const { model, diagnostics } = await compile(files)
      expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
      return [
        "organization_create_root",
        "org_member_simetra_member_check",
      ].map(
        (name) =>
          model!.sqlUnits.find((u) =>
            u.identity.startsWith(`function:public.${name}(`)
          )!.sql
      )
    }
    const [root, member] = await bodies({ choice: pact })
    expect(root).toContain(
      `MESSAGE = 'choice.mismatch', TABLE = 'organization', COLUMN = 'pact_id'`
    )
    // Перевірка членства відповідає колонкою: і невидима, і чужа ціль — нею
    expect(member!.match(/RETURN 'pact_id';/g)).toHaveLength(3)
    const [plainRoot, plainMember] = await bodies({})
    expect(plainRoot).not.toContain("choice.mismatch")
    expect(plainMember!.match(/RETURN 'pact_id';/g)).toHaveLength(1)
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
