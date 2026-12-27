import { describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  emitEntityTypes,
  type CompiledModel,
} from "simetra/compiler"
import {
  attribute,
  catalog,
  expectClean,
  metaFiles,
  project,
  uuid,
} from "./helpers"
import {
  commandCoreLayer,
  compileRights,
  policyDomain,
  TICKET_FILE,
  writeRoles,
} from "./fixtures/rights"

/**
 * Група довідника (`hierarchyType: "FoldersAndItems"`) має лише стандартні
 * реквізити: порожнечу власних тримає `CHECK` кожного реквізиту, а не
 * `NOT NULL` колонки.
 */

const ITEM = "catalogs/Item/Item.meta.json"
const ref = (name: string) => ({ kind: "Catalog", name })

/** По реквізиту кожної форми значення; `r…` — обов'язкові. */
const ATTRIBUTES = [
  attribute("rNote", { type: "String", length: 20, required: true }),
  attribute("rQty", { type: "Integer", required: true, nonNegative: true }),
  attribute("rRate", { type: "Integer", required: true, defaultValue: 5 }),
  attribute("rTags", { type: "Text", array: true, required: true }),
  attribute("rParty", {
    type: "Ref",
    required: true,
    allowedTypes: [ref("Buyer"), ref("Seller")],
  }),
  attribute("rBody", { type: "Text", required: true, load: "lazy" }),
  attribute("memo", { type: "Text" }),
  attribute("state", {
    type: "Ref",
    ref: { kind: "Enumeration", name: "State" },
  }),
  attribute("party", {
    type: "Ref",
    allowedTypes: [ref("Buyer"), ref("Seller")],
  }),
]

async function compiled(
  hierarchyType: "None" | "ItemsOnly" | "FoldersAndItems",
  sql?: string
): Promise<CompiledModel> {
  const result = await compile(
    metaFiles({
      "project.meta.json": project(),
      "catalogs/Buyer/Buyer.meta.json": catalog("Buyer"),
      "catalogs/Seller/Seller.meta.json": catalog("Seller"),
      "enumerations/State/State.meta.json": {
        kind: "Enumeration",
        id: uuid(700),
        name: "State",
        physicalName: "state",
        values: [{ id: uuid(701), name: "Open", physicalName: "open" }],
      },
      [ITEM]: catalog("Item", {
        id: uuid(710),
        hierarchyType,
        attributes: ATTRIBUTES,
        tabularSections: [
          {
            id: uuid(711),
            name: "lines",
            physicalName: "item_lines",
            attributes: [attribute("qty", { type: "Integer", required: true })],
          },
        ],
      }),
      ...(sql === undefined ? {} : { "catalogs/Item/Item.sql": sql }),
    })
  )
  expectClean(result)
  return result.model!
}

const tableOf = (model: CompiledModel, name: string) =>
  model.physical.tables.find((t) => t.name === name)!

const checksOf = (model: CompiledModel, name = "item") =>
  Object.fromEntries(
    tableOf(model, name).checks.map((c) => [c.name, c.expression])
  )

describe("own attributes of a catalog with folders", () => {
  it("are held by one CHECK each, and the columns are nullable", async () => {
    const model = await compiled("FoldersAndItems")
    expect(checksOf(model)).toEqual({
      // Умову групи має кожен реквізит, обов'язковий — ще й умову елемента
      item_memo_folder: "NOT is_folder OR memo IS NULL",
      item_party_type_check: "party_type IN ('buyer', 'seller')",
      item_party_type_folder:
        "NOT is_folder OR (party_type IS NULL AND party_id IS NULL)",
      item_r_body_folder: "NOT is_folder OR r_body IS NULL",
      item_r_body_required:
        "is_folder OR (r_body IS NOT NULL AND r_body !~ '^\\s*$')",
      item_r_note_folder: "NOT is_folder OR r_note IS NULL",
      item_r_note_required:
        "is_folder OR (r_note IS NOT NULL AND r_note !~ '^\\s*$')",
      item_r_party_type_check: "r_party_type IN ('buyer', 'seller')",
      item_r_party_type_folder:
        "NOT is_folder OR (r_party_type IS NULL AND r_party_id IS NULL)",
      item_r_party_type_required:
        "is_folder OR (r_party_type IS NOT NULL AND r_party_id IS NOT NULL)",
      item_r_qty_bounds: "r_qty >= 0",
      item_r_qty_folder: "NOT is_folder OR r_qty IS NULL",
      item_r_qty_required: "is_folder OR r_qty IS NOT NULL",
      item_r_rate_folder: "NOT is_folder OR r_rate IS NULL",
      item_r_rate_required: "is_folder OR r_rate IS NOT NULL",
      item_r_tags_folder: "NOT is_folder OR r_tags IS NULL",
      item_r_tags_required: "is_folder OR r_tags IS NOT NULL",
      item_state_check: "state IN ('open')",
      item_state_folder: "NOT is_folder OR state IS NULL",
    })
    expect(
      tableOf(model, "item")
        .columns.filter((c) => c.origin.elementId !== undefined)
        .filter((c) => c.notNull)
    ).toEqual([])
    // Рядок ТЧ — не група: його обов'язковий реквізит лишається у схемі
    expect(
      tableOf(model, "item_lines").columns.find((c) => c.name === "qty")
    ).toMatchObject({ notNull: true })
  })

  it.each(["None", "ItemsOnly"] as const)(
    "stay NOT NULL under hierarchyType %s",
    async (hierarchyType) => {
      const model = await compiled(hierarchyType)
      expect(checksOf(model)).toEqual({
        item_party_type_check: "party_type IN ('buyer', 'seller')",
        item_r_body_nonempty: "r_body !~ '^\\s*$'",
        item_r_note_nonempty: "r_note !~ '^\\s*$'",
        item_r_party_type_check: "r_party_type IN ('buyer', 'seller')",
        item_r_qty_bounds: "r_qty >= 0",
        item_state_check: "state IN ('open')",
      })
      expect(
        tableOf(model, "item")
          .columns.filter((c) => c.origin.elementId !== undefined && c.notNull)
          .map((c) => c.name)
      ).toEqual([
        "r_note",
        "r_qty",
        "r_rate",
        "r_tags",
        "r_party_type",
        "r_party_id",
        "r_body",
      ])
      expect(model.folders).toEqual([])
    }
  )

  it("the contract names the columns, the checks and the sections", async () => {
    const model = await compiled("FoldersAndItems")
    const [contract, ...rest] = model.folders
    expect(rest).toEqual([])
    expect(contract).toMatchObject({
      objectId: uuid(710),
      table: { schema: "public", name: "item" },
      key: "id",
      folder: "is_folder",
      parent: "parent_id",
      sections: [
        {
          table: { schema: "public", name: "item_lines" },
          parent: "parent_id",
        },
      ],
    })
    const held = contract!.attributes.map((a) => [
      a.columns,
      a.check,
      a.requiredCheck,
    ])
    expect(held).toContainEqual([
      ["r_party_type", "r_party_id"],
      "item_r_party_type_folder",
      "item_r_party_type_required",
    ])
    expect(held).toContainEqual([["memo"], "item_memo_folder", undefined])
  })

  it("a row rule does not judge a folder and keeps the columns it reads", async () => {
    const sql =
      "ALTER TABLE public.item ADD CONSTRAINT item_rule CHECK (r_qty > r_rate);\n" +
      "ALTER TABLE public.item_lines ADD CONSTRAINT lines_rule CHECK (qty <> 0);"
    const model = await compiled("FoldersAndItems", sql)
    expect(checksOf(model).item_rule).toBe("is_folder OR (r_qty > r_rate)")
    expect(checksOf(model, "item_lines").lines_rule).toBe("qty <> 0")
    expect(model.checkColumns.find((c) => c.check === "item_rule")).toEqual({
      table: { schema: "public", name: "item" },
      check: "item_rule",
      columns: ["r_qty", "r_rate"],
    })
    expect(checksOf(await compiled("ItemsOnly", sql)).item_rule).toBe(
      "r_qty > r_rate"
    )
  })
})

describe("requiredForItem and notNullForItem", () => {
  /** `Ticket` ядра команд: лише об'єкт з командами є в каталозі рантайму. */
  const ticketIn = async (hierarchyType: "FoldersAndItems" | "ItemsOnly") => {
    const layer = commandCoreLayer()
    const ticket = layer[TICKET_FILE]!
    ticket.hierarchyType = hierarchyType
    const attributes = ticket.attributes as Record<string, unknown>[]
    for (const a of attributes)
      if (a.name === "externalKey" || a.name === "subject") a.required = true
    attributes.push(
      attribute("rate", {
        id: uuid(6990),
        type: "Integer",
        required: true,
        defaultValue: 5,
      })
    )
    const { model, diagnostics } = await compileRights(
      policyDomain(writeRoles(), layer)
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const runtime = buildRuntimeCatalog(model!)
    return [runtime, buildClientCatalog(runtime, model!)].map((catalog) => {
      const { attributes: all } = catalog.objects.find(
        (o) => o.name === "Ticket"
      )!
      const own = new Set(attributes.map((a) => a.name))
      const marked = (
        key: "required" | "notNull" | "requiredForItem" | "notNullForItem"
      ) => all.filter((a) => own.has(a.name) && a[key]).map((a) => a.name)
      return {
        required: marked("required"),
        notNull: marked("notNull"),
        requiredForItem: marked("requiredForItem"),
        notNullForItem: marked("notNullForItem"),
      }
    })
  }

  // `rate` має типове значення: команда може його не давати, але очистити — ні
  it("replace required and notNull in the runtime and the client catalog", async () => {
    const facts = {
      required: [],
      notNull: [],
      requiredForItem: ["subject", "externalKey"],
      notNullForItem: ["subject", "externalKey", "rate"],
    }
    expect(await ticketIn("FoldersAndItems")).toEqual([facts, facts])
  })

  it("are absent without folders", async () => {
    const facts = {
      required: ["subject", "externalKey"],
      notNull: ["subject", "externalKey", "rate"],
      requiredForItem: [],
      notNullForItem: [],
    }
    expect(await ticketIn("ItemsOnly")).toEqual([facts, facts])
  })

  it("the entity type of the attribute allows null", async () => {
    expect(emitEntityTypes(await compiled("FoldersAndItems"))).toContain(
      "rQty: number | null"
    )
    expect(emitEntityTypes(await compiled("ItemsOnly"))).not.toContain(
      "rQty: number | null"
    )
  })
})

describe("catalog.folders-incompatible", () => {
  it.each([
    ["role", { role: "users" }],
    ["membership", { membership: { user: "user" } }],
  ])("refuses folders with %s", async (field, extra) => {
    const codesOf = async (hierarchyType: string) =>
      (
        await compile(
          metaFiles({
            "project.meta.json": project(),
            [ITEM]: catalog("Item", { hierarchyType, ...extra }),
          })
        )
      ).diagnostics
        .filter((d) => d.code === "catalog.folders-incompatible")
        .map((d) => [d.file, d.pointer, d.severity])
    expect(await codesOf("FoldersAndItems")).toEqual([
      [ITEM, `/${field}`, "error"],
    ])
    expect(await codesOf("ItemsOnly")).toEqual([])
  })
})
