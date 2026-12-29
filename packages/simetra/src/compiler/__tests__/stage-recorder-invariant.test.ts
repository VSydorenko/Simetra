import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import type { PhysicalTable } from "simetra/model"
import { entityFields, objectEntity } from "../entity-fields"
import {
  attribute,
  catalog,
  document,
  metaFiles as plainMetaFiles,
  project,
  uuid,
  withMovements,
} from "./helpers"

const metaFiles = (entries: Record<string, unknown>) =>
  plainMetaFiles(withMovements(entries))

const STOCK = "accumulation-registers/Stock/Stock.meta.json"
const RATES = "information-registers/Rates/Rates.meta.json"

function stock(overrides: Record<string, unknown> = {}) {
  return {
    id: uuid(1),
    kind: "AccumulationRegister",
    name: "Stock",
    physicalName: "stock",
    kindLabel: "stock",
    writtenBy: [{ kind: "Document", name: "Sale" }],
    resources: [attribute("qty", { type: "Numeric", precision: 15, scale: 3 })],
    ...overrides,
  }
}

function files(
  register: Record<string, unknown> = {},
  extra: Record<string, unknown> = {}
) {
  return metaFiles({
    "project.meta.json": project(),
    "documents/Sale/Sale.meta.json": document("Sale"),
    [STOCK]: stock(register),
    ...extra,
  })
}

async function tables(input: Map<string, string>) {
  const result = await compile(input)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!.physical.tables
}

function tableOf(all: PhysicalTable[], name: string): PhysicalTable {
  const found = all.find((t) => t.name === name)
  expect(found, name).toBeDefined()
  return found!
}

describe("stage 3: the recorder invariant", () => {
  it("the document header is unique on (id, posted); a kind without a post transition has none", async () => {
    const all = await tables(
      files({}, { "catalogs/Item/Item.meta.json": catalog("Item") })
    )
    expect(tableOf(all, "sale").uniques).toContainEqual({
      name: "sale_id_posted_key",
      columns: ["id", "posted"],
      nullsNotDistinct: false,
    })
    expect(tableOf(all, "item").uniques).toEqual([])
  })

  it("the movement table gets recorder_posted and rec_<label> right after the recorder pair", async () => {
    const movements = tableOf(await tables(files()), "stock")
    const names = movements.columns.map((c) => c.name)
    const at = names.indexOf("recorder_id")
    expect(names.slice(at - 1, at + 4)).toEqual([
      "recorder_type",
      "recorder_id",
      "recorder_posted",
      "rec_sale",
      "line_number",
    ])
    const column = (name: string) =>
      movements.columns.find((c) => c.name === name)
    expect(column("recorder_posted")).toMatchObject({
      type: "boolean",
      notNull: true,
      default: "true",
    })
    // Канонічний друк каталогу (`pg_get_expr`), а не текст автора.
    expect(column("rec_sale")).toMatchObject({
      type: "uuid",
      notNull: false,
      generated: {
        expression:
          "\nCASE\n    WHEN (recorder_type = 'sale'::text) THEN recorder_id\n    ELSE NULL::uuid\nEND",
      },
    })
  })

  it("CHECK (recorder_posted), the deferred composite FK and the partial index", async () => {
    const movements = tableOf(await tables(files()), "stock")
    expect(movements.checks).toContainEqual({
      name: "stock_recorder_posted_check",
      expression: "recorder_posted",
    })
    expect(movements.foreignKeys).toEqual([
      {
        name: "stock_rec_sale_recorder_posted_fkey",
        columns: ["rec_sale", "recorder_posted"],
        references: {
          schema: "public",
          table: "sale",
          columns: ["id", "posted"],
        },
        onDelete: "noAction",
        onUpdate: "noAction",
        deferrable: "initiallyDeferred",
      },
    ])
    expect(movements.indexes).toContainEqual({
      name: "stock_rec_sale_idx",
      unique: false,
      method: "btree",
      keys: [{ column: "rec_sale" }],
      include: [],
      where: "rec_sale IS NOT NULL",
      nullsNotDistinct: false,
    })
  })

  it("one generated column, FK and index per recorder document", async () => {
    const movements = tableOf(
      await tables(
        files(
          {
            writtenBy: [
              { kind: "Document", name: "Sale" },
              { kind: "Document", name: "Purchase" },
            ],
          },
          { "documents/Purchase/Purchase.meta.json": document("Purchase") }
        )
      ),
      "stock"
    )
    expect(movements.columns.map((c) => c.name)).toEqual(
      expect.arrayContaining(["rec_sale", "rec_purchase"])
    )
    expect(movements.foreignKeys.map((f) => f.columns)).toEqual([
      ["rec_purchase", "recorder_posted"],
      ["rec_sale", "recorder_posted"],
    ])
    expect(movements.indexes.map((i) => i.name)).toEqual(
      expect.arrayContaining(["stock_rec_purchase_idx", "stock_rec_sale_idx"])
    )
  })

  it("the recorders come in the order of document ids: neither the file nor the name moves them", async () => {
    // Мітки названо навпаки до id: порядок за іменем чи файлом дав би a, b.
    const recorderColumns = async (first: string, second: string) => {
      const movements = tableOf(
        await tables(
          metaFiles({
            "project.meta.json": project(),
            [`documents/${first}/${first}.meta.json`]: document(first, {
              id: uuid(20),
              physicalName: "later",
              kindLabel: "a",
            }),
            [`documents/${second}/${second}.meta.json`]: document(second, {
              id: uuid(10),
              physicalName: "earlier",
              kindLabel: "b",
            }),
            [STOCK]: stock({
              writtenBy: [
                { kind: "Document", name: first },
                { kind: "Document", name: second },
              ],
            }),
          })
        ),
        "stock"
      )
      return {
        columns: movements.columns
          .map((c) => c.name)
          .filter((name) => name.startsWith("rec_")),
        labels: movements.checks.find((c) =>
          c.expression.startsWith("recorder_type IN")
        )?.expression,
      }
    }
    const expected = {
      columns: ["rec_b", "rec_a"],
      labels: "recorder_type IN ('a', 'b')",
    }
    expect(await recorderColumns("Alpha", "Beta")).toEqual(expected)
    expect(await recorderColumns("Zeta", "Beta")).toEqual(expected)
  })

  it("a register named twice by one document has one recorder", async () => {
    const input = files()
    const path = "documents/Sale/Sale.meta.json"
    const sale = JSON.parse(input.get(path)!) as {
      registerMovements: unknown[]
    }
    sale.registerMovements.push(sale.registerMovements[0])
    input.set(path, JSON.stringify(sale))
    const movements = tableOf(await tables(input), "stock")
    expect(
      movements.columns.filter((c) => c.name.startsWith("rec_"))
    ).toHaveLength(1)
  })

  it("a recorder-subordinate information register gets the same objects", async () => {
    const rates = tableOf(
      await tables(
        metaFiles({
          "project.meta.json": project(),
          "documents/Sale/Sale.meta.json": document("Sale"),
          [RATES]: {
            id: uuid(2),
            kind: "InformationRegister",
            name: "Rates",
            physicalName: "rates",
            kindLabel: "rates",
            writeMode: "RecorderSubordinate",
            writtenBy: [{ kind: "Document", name: "Sale" }],
            resources: [attribute("rate", { type: "Integer" })],
          },
        })
      ),
      "rates"
    )
    expect(rates.columns.map((c) => c.name)).toEqual(
      expect.arrayContaining(["recorder_posted", "rec_sale"])
    )
    expect(rates.foreignKeys.map((f) => f.columns)).toEqual([
      ["rec_sale", "recorder_posted"],
    ])
  })

  it("an independent information register has none", async () => {
    const rates = tableOf(
      await tables(
        metaFiles({
          "project.meta.json": project(),
          [RATES]: {
            id: uuid(2),
            kind: "InformationRegister",
            name: "Rates",
            physicalName: "rates",
            kindLabel: "rates",
            resources: [attribute("rate", { type: "Integer" })],
          },
        })
      ),
      "rates"
    )
    expect(rates.columns.map((c) => c.name)).not.toContain("recorder_posted")
    expect(rates.foreignKeys).toEqual([])
  })

  it("a column that takes the name rec_<label> is an error, not a rename", async () => {
    const result = await compile(
      files({
        attributes: [attribute("recSale", { physicalName: "rec_sale" })],
      })
    )
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => [d.code, d.file, d.pointer, d.params])
    ).toEqual([
      [
        "physical.column-duplicate",
        STOCK,
        "/attributes/0/physicalName",
        { name: "rec_sale", table: "public.stock" },
      ],
    ])
  })

  it("an attribute named recorder_posted is an error too", async () => {
    const result = await compile(
      files({
        attributes: [attribute("posted", { physicalName: "recorder_posted" })],
      })
    )
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => d.code)
    ).toEqual(["physical.column-duplicate"])
  })

  it("the entity fields of the movement table do not list the guard columns", async () => {
    const { model } = await compile(files())
    const register = model!.objects.find((o) => o.name === "Stock")!
    const entity = objectEntity(model!, register)!
    const columns = entityFields(model!, entity.main, entity).flatMap(
      (f) => f.columns
    )
    expect(columns).toEqual(
      expect.arrayContaining(["recorder_type", "recorder_id"])
    )
    expect(columns).not.toContain("recorder_posted")
    expect(columns).not.toContain("rec_sale")
  })
})
