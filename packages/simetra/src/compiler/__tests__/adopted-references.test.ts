import { beforeAll, describe, expect, it } from "vitest"
import { loadShapeParsers, tree } from "./fixtures/sql-shape"
import {
  REGION_NOTES_FILE,
  catalog,
  compileRights,
  policyDomain,
  refAttribute,
  writableRegister,
  type Layer,
} from "./fixtures/rights"
import { acceptDebt, uuid } from "./helpers"

const FILE = "custom-tables/Ledger/Ledger.meta.json"
const TARGET = { kind: "CustomTable", name: "Ledger" }

/** Прийнята таблиця видів не має; `refs` — реквізити довідника над нею. */
const layer = (
  refs: unknown[],
  rowLevelSecurity: "enabled" | "off" = "enabled"
): Layer => ({
  [FILE]: {
    id: uuid(9700),
    kind: "CustomTable",
    name: "Ledger",
    physicalName: "ledger",
    schema: "legacy",
    scope: "none",
    kindLabel: "ledger",
    rowLevelSecurity,
    columns: [
      {
        id: uuid(9701),
        name: "id",
        physicalName: "id",
        type: "UUID",
        notNull: true,
      },
      { id: uuid(9702), name: "body", physicalName: "body", type: "Text" },
    ],
    primaryKey: { name: "ledger_pkey", columns: ["id"] },
  },
  "catalogs/Memo/Memo.meta.json": catalog(uuid(9720), "Memo", "memo", {
    attributes: refs,
  }),
})

const REF = refAttribute(9721, "ledger", "ledger_id", TARGET)
const READ = "CREATE POLICY people ON legacy.ledger"

async function compiled(layers: Layer, sql = "") {
  const files = policyDomain(layers)
  if (sql !== "") files.set("sql/legacy/ledger.sql", sql)
  const result = await compileRights(await acceptDebt(files))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result
}

const grantsOf = async (...args: Parameters<typeof compiled>) =>
  (await compiled(...args))
    .model!.sqlUnits.filter(
      (u) =>
        u.file === undefined &&
        u.class === "grant" &&
        u.sql.includes("legacy") &&
        u.sql.includes("simetra_command")
    )
    .map((u) => tree(u.sql))

const unreadable = async (...args: Parameters<typeof compiled>) =>
  (await compiled(...args)).diagnostics.filter(
    (d) => d.code === "customTable.reference-unreadable"
  )

beforeAll(loadShapeParsers)

describe("grants of the command role that follow from a reference", () => {
  const expected = () => [
    tree("GRANT SELECT (id) ON TABLE legacy.ledger TO simetra_command;"),
    tree("GRANT USAGE ON SCHEMA legacy TO simetra_command;"),
  ]

  it.each([
    ["a single reference", REF],
    ["an array", { ...REF, array: true }],
    [
      "a polymorphic pair",
      {
        id: uuid(9721),
        name: "ledger",
        physicalName: "ledger_id",
        type: "Ref",
        allowedTypes: [TARGET, { kind: "Catalog", name: "Region" }],
      },
    ],
  ])("SELECT on the key and USAGE on the schema: %s", async (_, attribute) => {
    const grants = await grantsOf(layer([attribute]))
    expect(grants).toHaveLength(expected().length)
    expect(grants).toEqual(expect.arrayContaining(expected()))
  })

  it("the same for a table without RLS", async () => {
    expect(await grantsOf(layer([REF], "off"))).toHaveLength(expected().length)
  })

  // Контракти регістрів окремі від контрактів об'єктів
  it("the same for a reference of a register alone", async () => {
    const files = { ...layer([]), ...writableRegister() }
    files[REGION_NOTES_FILE] = {
      ...files[REGION_NOTES_FILE],
      attributes: [REF],
    }
    const grants = await grantsOf(files)
    expect(grants).toHaveLength(expected().length)
    expect(grants).toEqual(expect.arrayContaining(expected()))
    expect((await unreadable(files)).map((d) => d.params?.references)).toEqual([
      "region_notes.ledger_id",
    ])
  })

  it("nothing without a reference", async () => {
    expect(await grantsOf(layer([]))).toEqual([])
  })

  it("an identical grant of the application stays the only one", async () => {
    const result = await compiled(
      layer([REF]),
      "GRANT SELECT (id) ON TABLE legacy.ledger TO simetra_command;\n"
    )
    const units = result.model!.sqlUnits.filter(
      (u) => u.class === "grant" && u.sql.includes("legacy.ledger")
    )
    expect(units.map((u) => u.file)).toEqual(["sql/legacy/ledger.sql"])
  })
})

describe("customTable.reference-unreadable", () => {
  it.each([
    ["no policy at all", "", ""],
    [
      "a policy for people only",
      `${READ} FOR SELECT TO simetra_user USING (true);\n`,
      "people (sql/legacy/ledger.sql)",
    ],
    [
      "a restrictive policy",
      `${READ} AS RESTRICTIVE FOR SELECT USING (true);\n`,
      "",
    ],
    ["a write policy", `${READ} FOR INSERT WITH CHECK (true);\n`, ""],
  ])("warns about %s", async (_, sql, policies) => {
    const found = await unreadable(layer([REF]), sql)
    expect(found.map((d) => [d.severity, d.file, d.pointer, d.params])).toEqual(
      [
        [
          "warning",
          FILE,
          "/rowLevelSecurity",
          {
            table: "legacy.ledger",
            references: "memo.ledger_id",
            policies,
            create:
              "CREATE POLICY ledger_command_read ON legacy.ledger FOR SELECT TO simetra_command USING (<condition>);",
          },
        ],
      ]
    )
  })

  it.each([
    ["names the role", "FOR SELECT TO simetra_user, simetra_command"],
    ["applies to PUBLIC", "FOR SELECT"],
    ["covers every command", "TO simetra_command"],
  ])("is silent when a policy %s", async (_, form) => {
    expect(
      await unreadable(layer([REF]), `${READ} ${form} USING (true);\n`)
    ).toEqual([])
  })

  it("is silent without RLS and without a reference", async () => {
    expect(await unreadable(layer([REF], "off"))).toEqual([])
    expect(await unreadable(layer([]))).toEqual([])
  })
})
