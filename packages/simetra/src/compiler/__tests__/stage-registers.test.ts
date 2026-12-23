import { describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import type { PhysicalSnapshot, PhysicalTable } from "simetra/model"
import {
  attribute,
  catalog,
  document,
  metaFiles as plainMetaFiles,
  withMovements,
  organization,
  project,
  scopedProject,
  uuid,
} from "./helpers"

/** Реєстратори, названі в `recorderTypes`, пишуть рухи в свої регістри. */
const metaFiles = (entries: Record<string, unknown>) =>
  plainMetaFiles(withMovements(entries))

const PROJECT = "project.meta.json"
const ORG = "catalogs/Organization/Organization.meta.json"
const SALE = "documents/Sale/Sale.meta.json"
const STOCK = "accumulation-registers/Stock/Stock.meta.json"
const RATES = "information-registers/Rates/Rates.meta.json"
const STOCK_ID = uuid(1)

function ref(kind: string, name: string) {
  return { type: "Ref", ref: { kind, name } }
}

function scopedFiles(entries: Record<string, unknown>) {
  return metaFiles({
    [PROJECT]: scopedProject(),
    [ORG]: organization(),
    ...entries,
  })
}

async function physicalOf(
  files: Map<string, string>
): Promise<PhysicalSnapshot> {
  const result = await compile(files)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!.physical
}

function tableOf(physical: PhysicalSnapshot, name: string): PhysicalTable {
  const table = physical.tables.find((t) => t.name === name)
  expect(table, name).toBeDefined()
  return table!
}

function indexesOf(table: PhysicalTable) {
  return table.indexes.map((index) => ({
    name: index.name,
    keys: index.keys.map((key) =>
      "column" in key ? key.column : key.expression
    ),
  }))
}

/** Покривний індекс оборотів: ключі й INCLUDE (без індексу посилання й коду ключа). */
function coveringOf(table: PhysicalTable) {
  return table.indexes
    .filter((index) => index.include.length > 0)
    .map((index) => ({
      keys: index.keys.map((key) => ("column" in key ? key.column : "")),
      include: index.include,
      name: index.name,
    }))
}

function column(table: PhysicalTable, name: string) {
  const found = table.columns.find((c) => c.name === name)
  expect(found, name).toBeDefined()
  return found!
}

async function diagnosticsOf(files: Map<string, string>) {
  return (await compile(files)).diagnostics.map((d) => [
    d.code,
    d.file,
    d.pointer,
  ])
}

/** Скоуплені довідники `Warehouse`, `Item` і документ `Sale` виду `org`. */
function stockFiles(register: Record<string, unknown> = {}) {
  return scopedFiles({
    "catalogs/Warehouse/Warehouse.meta.json": catalog("Warehouse", {
      scope: "org",
    }),
    "catalogs/Item/Item.meta.json": catalog("Item", { scope: "org" }),
    [SALE]: document("Sale", { scope: "org" }),
    [STOCK]: {
      id: STOCK_ID,
      kind: "AccumulationRegister",
      name: "Stock",
      physicalName: "stock",
      kindLabel: "stock",
      scope: "org",
      recorderTypes: [{ kind: "Document", name: "Sale" }],
      dimensions: [
        attribute("warehouse", {
          physicalName: "warehouse_id",
          required: true,
          ...ref("Catalog", "Warehouse"),
        }),
        attribute("item", {
          physicalName: "item_id",
          ...ref("Catalog", "Item"),
        }),
      ],
      resources: [
        attribute("qty", { type: "Numeric", precision: 15, scale: 3 }),
      ],
      ...register,
    },
  })
}

/** Скоуплений довідник `Currency` і регістр відомостей `Rates` за валютою. */
function ratesFiles(register: Record<string, unknown> = {}) {
  return scopedFiles({
    "catalogs/Currency/Currency.meta.json": catalog("Currency", {
      scope: "org",
    }),
    [SALE]: document("Sale", { scope: "org" }),
    [RATES]: {
      id: uuid(2),
      kind: "InformationRegister",
      name: "Rates",
      physicalName: "rates",
      kindLabel: "rates",
      scope: "org",
      periodicity: "Day",
      dimensions: [
        attribute("currency", {
          physicalName: "currency_id",
          ...ref("Catalog", "Currency"),
        }),
      ],
      resources: [
        attribute("rate", { type: "Numeric", precision: 15, scale: 4 }),
      ],
      ...register,
    },
  })
}

describe("stage 3: register keys", () => {
  it("accumulation movements key", async () => {
    const stock = tableOf(await physicalOf(stockFiles()), "stock")
    expect(stock.primaryKey).toEqual({
      name: "stock_pkey",
      columns: ["recorder_type", "recorder_id", "line_number"],
    })
    expect(stock.uniques).toEqual([])
    // FK `(org_id)` на корінь і `(org_id, warehouse_id)` покриває префікс
    // індексу рухів за ключем; індексу лише на `period` немає.
    expect(indexesOf(stock)).toEqual([
      { name: "stock_org_id_item_id_idx", keys: ["org_id", "item_id"] },
      { name: "stock_org_id_period_idx", keys: ["org_id", "period"] },
      {
        name: "stock_org_id_warehouse_id_item_id_period_recorder_type_reco_idx",
        keys: [
          "org_id",
          "warehouse_id",
          "item_id",
          "period",
          "recorder_type",
          "recorder_id",
        ],
      },
      // Частковий індекс FK інваріанта реєстратора
      // (`docs/architecture/posting.md` «Інваріант реєстратора»).
      { name: "stock_rec_sale_idx", keys: ["rec_sale"] },
      // Код ключа регістра залишків з межею моменту
      // (`docs/architecture/registers.md` «Таблиці й правила компілятора»).
      {
        name: "stock_stock_simetra_key_code_period_recorder_type_recorder__idx",
        keys: [
          "public.stock_simetra_key_code(org_id, warehouse_id, item_id)",
          "period",
          "recorder_type",
          "recorder_id",
        ],
      },
    ])
    expect(column(stock, "warehouse_id").notNull).toBe(true)
    // Необов'язковий вимір може бути NULL: ключ запису зіставляє порожні.
    expect(column(stock, "item_id").notNull).toBe(false)
  })

  it("balance register has totals", async () => {
    const physical = await physicalOf(stockFiles())
    const totals = tableOf(physical, "stock_totals")
    expect(totals.origin).toEqual({ objectId: STOCK_ID, part: "totals" })
    expect(totals.columns.map((c) => `${c.name} ${c.type}`)).toEqual([
      "org_id uuid",
      "warehouse_id uuid",
      "item_id uuid",
      "qty numeric(15,3)",
    ])
    // NOT NULL лише в обов'язкових вимірів і ресурсів.
    expect(totals.columns.map((c) => c.notNull)).toEqual([
      true,
      true,
      false,
      true,
    ])
    expect(column(totals, "qty").default).toBe("0")
    expect(totals.primaryKey).toBeUndefined()
    expect(totals.uniques).toEqual([
      {
        name: "stock_totals_org_id_warehouse_id_item_id_key",
        columns: ["org_id", "warehouse_id", "item_id"],
        nullsNotDistinct: true,
      },
    ])
    expect(totals.checks).toEqual([])
    expect(
      totals.foreignKeys.map((fk) => [
        fk.name,
        fk.columns,
        fk.references.table,
        fk.references.columns,
      ])
    ).toEqual([
      ["stock_totals_org_id_fkey", ["org_id"], "organization", ["id"]],
      [
        "stock_totals_org_id_item_id_fkey",
        ["org_id", "item_id"],
        "item",
        ["org_id", "id"],
      ],
      [
        "stock_totals_org_id_warehouse_id_fkey",
        ["org_id", "warehouse_id"],
        "warehouse",
        ["org_id", "id"],
      ],
    ])
    expect(indexesOf(totals)).toEqual([
      { name: "stock_totals_org_id_item_id_idx", keys: ["org_id", "item_id"] },
      {
        name: "stock_totals_stock_simetra_key_code_idx",
        keys: ["public.stock_simetra_key_code(org_id, warehouse_id, item_id)"],
      },
    ])

    const turnover = await physicalOf(stockFiles({ registerType: "Turnover" }))
    expect(turnover.tables.map((t) => t.name)).not.toContain("stock_totals")
  })

  it("key code index casts typmod columns to the base type, on all three tables", async () => {
    // Інлайн віртуальної таблиці дає запиту `col::<тип без typmod>`: без
    // такого приведення в індексі він не збігається. `uuid` і `text` лишаються
    // голими — Postgres друкує їх без приведення.
    const physical = await physicalOf(
      stockFiles({
        dimensions: [
          attribute("warehouse", {
            physicalName: "warehouse_id",
            required: true,
            ...ref("Catalog", "Warehouse"),
          }),
          attribute("label", { type: "String", length: 40 }),
          attribute("grade", { type: "Numeric", precision: 10, scale: 2 }),
          attribute("note", { type: "Text" }),
        ],
      })
    )
    const stock = tableOf(physical, "stock")
    expect(column(stock, "label").type).toBe("character varying(40)")
    expect(column(stock, "grade").type).toBe("numeric(10,2)")
    expect(column(stock, "note").type).toBe("text")
    const expected =
      "public.stock_simetra_key_code(org_id, warehouse_id, (label)::character varying, (grade)::numeric, note)"
    for (const name of ["stock", "stock_totals", "stock_turnovers_month"]) {
      const keys = tableOf(physical, name).indexes.flatMap((index) =>
        index.keys.flatMap((key) =>
          "expression" in key ? [key.expression] : []
        )
      )
      expect(keys, name).toEqual([expected])
    }
  })

  it("accumulation movement resources are NOT NULL without a default", async () => {
    const stock = tableOf(await physicalOf(stockFiles()), "stock")
    expect(column(stock, "qty").notNull).toBe(true)
    expect(column(stock, "qty").default).toBeUndefined()
    const totals = tableOf(await physicalOf(stockFiles()), "stock_totals")
    expect(column(totals, "qty")).toMatchObject({ notNull: true, default: "0" })
    // Ресурс регістра відомостей — значення: без `required` він може бути порожнім.
    const rates = tableOf(await physicalOf(ratesFiles()), "rates")
    expect(column(rates, "rate").notNull).toBe(false)
  })

  it("degenerate totals key is a singleton", async () => {
    const physical = await physicalOf(
      metaFiles({
        [PROJECT]: project(),
        [SALE]: document("Sale"),
        [STOCK]: {
          id: STOCK_ID,
          kind: "AccumulationRegister",
          name: "Stock",
          physicalName: "stock",
          kindLabel: "stock",
          recorderTypes: [{ kind: "Document", name: "Sale" }],
          resources: [attribute("qty", { type: "Integer" })],
        },
      })
    )
    const totals = tableOf(physical, "stock_totals")
    expect(totals.primaryKey).toEqual({
      name: "stock_totals_pkey",
      columns: ["singleton"],
    })
    expect(totals.columns).toEqual([
      {
        name: "singleton",
        type: "boolean",
        notNull: true,
        default: "true",
        origin: { standard: "singleton" },
      },
      {
        name: "qty",
        type: "integer",
        notNull: true,
        default: "0",
        origin: expect.objectContaining({ elementId: expect.any(String) }),
      },
    ])
    expect(totals.checks).toEqual([
      { name: "stock_totals_singleton_check", expression: "singleton" },
    ])
  })

  it("dimensions are nullable unless required", async () => {
    const stock = tableOf(await physicalOf(stockFiles()), "stock")
    expect(column(stock, "warehouse_id").notNull).toBe(true)
    expect(column(stock, "item_id").notNull).toBe(false)
    const targets = stock.foreignKeys.map((fk) => fk.columns)
    expect(targets).toContainEqual(["org_id", "warehouse_id"])
    expect(targets).toContainEqual(["org_id", "item_id"])
  })

  it("independent information register key", async () => {
    const rates = tableOf(await physicalOf(ratesFiles()), "rates")
    expect(rates.primaryKey).toBeUndefined()
    expect(column(rates, "period").notNull).toBe(true)
    expect(rates.uniques).toContainEqual({
      name: "rates_org_id_currency_id_period_key",
      columns: ["org_id", "currency_id", "period"],
      nullsNotDistinct: true,
    })
    // Оборотів у регістра відомостей немає, тож і індексів рухів немає
    // (FK-індекси покриває префікс ключа запису, UNIQUE).
    expect(indexesOf(rates)).toEqual([])
    expect(
      (await physicalOf(ratesFiles())).tables.map((t) => t.name)
    ).not.toContain("rates_totals")

    const flat = tableOf(
      await physicalOf(ratesFiles({ periodicity: "NonPeriodic" })),
      "rates"
    )
    expect(flat.columns.map((c) => c.name)).not.toContain("period")
    expect(flat.primaryKey).toBeUndefined()
    expect(flat.uniques.map((u) => u.columns)).toContainEqual([
      "org_id",
      "currency_id",
    ])
    expect(indexesOf(flat)).toEqual([])
  })

  it("subordinate information register", async () => {
    const rates = tableOf(
      await physicalOf(
        ratesFiles({
          writeMode: "RecorderSubordinate",
          recorderTypes: [{ kind: "Document", name: "Sale" }],
        })
      ),
      "rates"
    )
    expect(rates.primaryKey).toEqual({
      name: "rates_pkey",
      columns: ["recorder_type", "recorder_id", "line_number"],
    })
    expect(rates.uniques).toEqual([
      {
        name: "rates_org_id_currency_id_period_key",
        columns: ["org_id", "currency_id", "period"],
        nullsNotDistinct: true,
      },
    ])
    // Лише частковий індекс FK інваріанта реєстратора: індексів рухів за
    // ключем регістр відомостей не має.
    expect(indexesOf(rates)).toEqual([
      { name: "rates_rec_sale_idx", keys: ["rec_sale"] },
    ])
  })

  it("subordinate register without dimensions, period or scope", async () => {
    const physical = await physicalOf(
      metaFiles({
        [PROJECT]: project(),
        [SALE]: document("Sale"),
        "information-registers/Settings/Settings.meta.json": {
          id: uuid(5),
          kind: "InformationRegister",
          name: "Settings",
          physicalName: "settings",
          kindLabel: "settings",
          writeMode: "RecorderSubordinate",
          recorderTypes: [{ kind: "Document", name: "Sale" }],
          resources: [attribute("limit", { type: "Integer" })],
        },
      })
    )
    const settings = tableOf(physical, "settings")
    // Як у 1С: одна множина записів на весь регістр — одинак як ключ запису
    // поруч із PK реєстратора.
    expect(settings.primaryKey).toEqual({
      name: "settings_pkey",
      columns: ["recorder_type", "recorder_id", "line_number"],
    })
    expect(settings.uniques).toEqual([
      {
        name: "settings_singleton_key",
        columns: ["singleton"],
        nullsNotDistinct: false,
      },
    ])
    expect(column(settings, "singleton")).toMatchObject({
      type: "boolean",
      notNull: true,
      default: "true",
    })
    expect(settings.checks.map((c) => c.expression)).toContain("singleton")
    expect(indexesOf(settings)).toEqual([
      { name: "settings_rec_sale_idx", keys: ["rec_sale"] },
    ])
  })

  it("independent non-periodic register without dimensions or scope", async () => {
    const physical = await physicalOf(
      metaFiles({
        [PROJECT]: project(),
        "information-registers/Settings/Settings.meta.json": {
          id: uuid(3),
          kind: "InformationRegister",
          name: "Settings",
          physicalName: "settings",
          kindLabel: "settings",
          resources: [attribute("limit", { type: "Integer" })],
        },
      })
    )
    const settings = tableOf(physical, "settings")
    expect(settings.primaryKey).toEqual({
      name: "settings_pkey",
      columns: ["singleton"],
    })
    expect(settings.columns.map((c) => c.name)).toEqual(["singleton", "limit"])
    expect(settings.checks.map((c) => c.expression)).toEqual(["singleton"])
    expect(settings.indexes).toEqual([])
  })

  it("scoped register without dimensions is keyed by the scope column", async () => {
    const physical = await physicalOf(
      scopedFiles({
        "information-registers/Settings/Settings.meta.json": {
          id: uuid(4),
          kind: "InformationRegister",
          name: "Settings",
          physicalName: "settings",
          kindLabel: "settings",
          scope: "org",
          resources: [attribute("limit", { type: "Integer" })],
        },
      })
    )
    const settings = tableOf(physical, "settings")
    expect(settings.columns.map((c) => c.name)).toEqual(["org_id", "limit"])
    expect(settings.primaryKey?.columns).toEqual(["org_id"])
    expect(settings.checks).toEqual([])
  })

  it("balance register monthly turnovers", async () => {
    const physical = await physicalOf(stockFiles())
    const month = tableOf(physical, "stock_turnovers_month")
    expect(month.origin).toEqual({ objectId: STOCK_ID, part: "turnoversMonth" })
    expect(
      month.columns.map((c) => `${c.name} ${c.type} ${c.notNull}`)
    ).toEqual([
      "org_id uuid true",
      "warehouse_id uuid true",
      "item_id uuid false",
      "month date true",
      "qty_receipt numeric(15,3) true",
      "qty_expense numeric(15,3) true",
    ])
    expect(column(month, "qty_receipt").default).toBe("0")
    expect(column(month, "qty_expense").default).toBe("0")
    expect(month.primaryKey).toBeUndefined()
    expect(
      month.uniques.map(({ columns, nullsNotDistinct }) => ({
        columns,
        nullsNotDistinct,
      }))
    ).toEqual([
      {
        columns: ["org_id", "warehouse_id", "item_id", "month"],
        nullsNotDistinct: true,
      },
    ])
  })

  it("balance register turnovers_month has a covering index", async () => {
    const month = tableOf(
      await physicalOf(stockFiles()),
      "stock_turnovers_month"
    )
    expect(coveringOf(month)).toEqual([
      {
        keys: ["org_id", "month"],
        include: ["warehouse_id", "item_id", "qty_receipt", "qty_expense"],
        name: expect.stringMatching(/^stock_turnovers_month_/),
      },
    ])
  })

  it("turnover register monthly turnovers", async () => {
    const physical = await physicalOf(stockFiles({ registerType: "Turnover" }))
    const month = tableOf(physical, "stock_turnovers_month")
    expect(month.columns.map((c) => c.name)).toEqual([
      "org_id",
      "warehouse_id",
      "item_id",
      "month",
      "qty",
    ])
    expect(column(month, "qty")).toMatchObject({ notNull: true, default: "0" })
    expect(physical.tables.map((t) => t.name)).not.toContain("stock_totals")
  })

  it("turnover register turnovers_month has a covering index", async () => {
    const month = tableOf(
      await physicalOf(stockFiles({ registerType: "Turnover" })),
      "stock_turnovers_month"
    )
    expect(
      coveringOf(month).map(({ keys, include }) => ({ keys, include }))
    ).toEqual([
      {
        keys: ["org_id", "month"],
        include: ["warehouse_id", "item_id", "qty"],
      },
    ])
  })

  it("information register has no monthly turnovers", async () => {
    const names = (await physicalOf(ratesFiles())).tables.map((t) => t.name)
    expect(names).not.toContain("rates_turnovers_month")
    expect(names).not.toContain("rates_totals")
  })

  it("totals key is unique nulls not distinct", async () => {
    const totals = tableOf(await physicalOf(stockFiles()), "stock_totals")
    expect(totals.primaryKey).toBeUndefined()
    expect(totals.uniques.map((u) => [u.columns, u.nullsNotDistinct])).toEqual([
      [["org_id", "warehouse_id", "item_id"], true],
    ])
    expect(column(totals, "warehouse_id").notNull).toBe(true)
    expect(column(totals, "item_id").notNull).toBe(false)
  })

  it("scoped register without dimensions", async () => {
    const physical = await physicalOf(
      scopedFiles({
        [SALE]: document("Sale", { scope: "org" }),
        [STOCK]: {
          id: STOCK_ID,
          kind: "AccumulationRegister",
          name: "Stock",
          physicalName: "stock",
          kindLabel: "stock",
          scope: "org",
          recorderTypes: [{ kind: "Document", name: "Sale" }],
          resources: [attribute("qty", { type: "Integer" })],
        },
      })
    )
    const month = tableOf(physical, "stock_turnovers_month")
    expect(month.uniques.map((u) => [u.columns, u.nullsNotDistinct])).toEqual([
      [["org_id", "month"], true],
    ])
    expect(month.primaryKey).toBeUndefined()
    const totals = tableOf(physical, "stock_totals")
    expect(totals.primaryKey?.columns).toEqual(["org_id"])
    expect(totals.uniques).toEqual([])
    expect(totals.columns.map((c) => c.name)).toEqual(["org_id", "qty"])
  })

  it("unscoped register without dimensions", async () => {
    const physical = await physicalOf(
      metaFiles({
        [PROJECT]: project(),
        [SALE]: document("Sale"),
        [STOCK]: {
          id: STOCK_ID,
          kind: "AccumulationRegister",
          name: "Stock",
          physicalName: "stock",
          kindLabel: "stock",
          recorderTypes: [{ kind: "Document", name: "Sale" }],
          resources: [attribute("qty", { type: "Integer" })],
        },
      })
    )
    const month = tableOf(physical, "stock_turnovers_month")
    expect(month.uniques.map((u) => [u.columns, u.nullsNotDistinct])).toEqual([
      [["month"], true],
    ])
    expect(tableOf(physical, "stock_totals").primaryKey?.columns).toEqual([
      "singleton",
    ])
  })

  it("unscoped turnovers_month covering index starts at month", async () => {
    const month = tableOf(
      await physicalOf(
        metaFiles({
          [PROJECT]: project(),
          [SALE]: document("Sale"),
          [STOCK]: {
            id: STOCK_ID,
            kind: "AccumulationRegister",
            name: "Stock",
            physicalName: "stock",
            kindLabel: "stock",
            recorderTypes: [{ kind: "Document", name: "Sale" }],
            resources: [attribute("qty", { type: "Integer" })],
          },
        })
      ),
      "stock_turnovers_month"
    )
    expect(
      coveringOf(month).map(({ keys, include }) => ({ keys, include }))
    ).toEqual([{ keys: ["month"], include: ["qty_receipt", "qty_expense"] }])
  })

  it("movement indexes end with recorder", async () => {
    const stock = tableOf(await physicalOf(stockFiles()), "stock")
    const keys = indexesOf(stock).map((index) => index.keys)
    expect(keys).toContainEqual([
      "org_id",
      "warehouse_id",
      "item_id",
      "period",
      "recorder_type",
      "recorder_id",
    ])
    expect(keys).toContainEqual(["org_id", "period"])
    expect(keys).not.toContainEqual([
      "org_id",
      "warehouse_id",
      "item_id",
      "period",
    ])
  })

  it("turnovers month name collision", async () => {
    const files = metaFiles({
      [PROJECT]: project(),
      "catalogs/Clash/Clash.meta.json": catalog("Clash", {
        physicalName: "stock_turnovers_month",
      }),
      [STOCK]: {
        id: STOCK_ID,
        kind: "AccumulationRegister",
        name: "Stock",
        physicalName: "stock",
        kindLabel: "stock",
        resources: [attribute("qty", { type: "Integer" })],
      },
    })
    expect(
      (await diagnosticsOf(files)).filter(
        ([code]) => code === "physical.table-duplicate"
      )
    ).toHaveLength(1)
  })

  it("totals table name collision", async () => {
    const files = metaFiles({
      [PROJECT]: project(),
      "catalogs/StockTotals/StockTotals.meta.json": catalog("StockTotals", {
        physicalName: "stock_totals",
      }),
      [STOCK]: {
        id: STOCK_ID,
        kind: "AccumulationRegister",
        name: "Stock",
        physicalName: "stock",
        kindLabel: "stock",
        resources: [attribute("qty", { type: "Integer" })],
      },
    })
    expect(
      (await diagnosticsOf(files)).filter(
        ([code]) => code === "physical.table-duplicate"
      )
    ).toHaveLength(1)
  })
})

describe("derived table column collisions", () => {
  function registerWith(patch: Record<string, unknown>) {
    return metaFiles({
      [PROJECT]: project(),
      [SALE]: document("Sale"),
      [STOCK]: {
        id: STOCK_ID,
        kind: "AccumulationRegister",
        name: "Stock",
        physicalName: "stock",
        kindLabel: "stock",
        recorderTypes: [{ kind: "Document", name: "Sale" }],
        resources: [attribute("qty", { type: "Integer" })],
        ...patch,
      },
    })
  }

  it("dimension named month collides in turnovers_month at the dimension", async () => {
    const files = registerWith({
      dimensions: [attribute("period2", { physicalName: "month" })],
    })
    expect(
      (await diagnosticsOf(files)).filter(
        ([code]) => code === "physical.column-duplicate"
      )
    ).toEqual([
      ["physical.column-duplicate", STOCK, "/dimensions/0/physicalName"],
    ])
  })

  it("split resource column collides at the element that came second", async () => {
    // Колонки `<reg>_turnovers_month`: виміри, month, потім пара ресурсу
    // `qty_receipt`/`qty_expense` — другим приходить ресурс, не вимір.
    const files = registerWith({
      registerType: "Balance",
      dimensions: [attribute("clash", { physicalName: "qty_receipt" })],
    })
    expect(
      (await diagnosticsOf(files)).filter(
        ([code]) => code === "physical.column-duplicate"
      )
    ).toEqual([
      ["physical.column-duplicate", STOCK, "/resources/0/physicalName"],
    ])
  })
})

// `append` пропускає запис за будь-якою зайнятою унікальністю, тож у
// незалежного регістра її дає лише ключ запису.
describe("stage 2: a field of an independent register is not unique", () => {
  const field = (unique: unknown) => [
    attribute("code", { type: "String", length: 20, unique }),
  ]
  const uniqueErrors = async (entries: Record<string, unknown>) =>
    (
      await diagnosticsOf(metaFiles({ [PROJECT]: project(), ...entries }))
    ).filter(([code]) => code === "register.field-unique")
  const rates = (register: Record<string, unknown>) => ({
    [RATES]: {
      id: uuid(6),
      kind: "InformationRegister",
      name: "Rates",
      physicalName: "rates",
      kindLabel: "rates",
      ...register,
    },
  })

  it.each([
    ["dimensions", true],
    ["resources", true],
    ["attributes", true],
    ["attributes", "ignoreCase"],
  ])("%s with unique %s is refused", async (list, unique) => {
    expect(await uniqueErrors(rates({ [list]: field(unique) }))).toEqual([
      ["register.field-unique", RATES, `/${list}/0/unique`],
    ])
  })

  it("a field without uniqueness and a subordinate register are not touched", async () => {
    expect(await uniqueErrors(rates({ attributes: field(false) }))).toEqual([])
    expect(
      await uniqueErrors({
        [SALE]: document("Sale"),
        ...rates({
          writeMode: "RecorderSubordinate",
          recorderTypes: [{ kind: "Document", name: "Sale" }],
          attributes: field(true),
        }),
      })
    ).toEqual([])
  })
})

// Рядок регістра без жодної колонки даних не мав би поля в читанні: перелік
// колонок запису каталогу порожній, і сторінка падала б разом із сусідами
// пакета. Носій скоупу — колонка даних, `singleton` — ні. Запис підлеглого
// регістра дає рух: колонки, які заповнює оболонка (реєстратор, номер рядка,
// ознака активності), і носій скоупу рух не повертає, тож їх не досить.
describe("stage 2: a register has a data column", () => {
  const NOTES = "information-registers/Notes/Notes.meta.json"
  const notes = (register: Record<string, unknown> = {}) => ({
    id: uuid(6),
    kind: "InformationRegister",
    name: "Notes",
    physicalName: "notes",
    kindLabel: "notes",
    ...register,
  })
  const plain = (register?: Record<string, unknown>) =>
    metaFiles({ [PROJECT]: project(), [NOTES]: notes(register) })
  const scoped = (register?: Record<string, unknown>) =>
    scopedFiles({ [NOTES]: notes(register) })
  const integer = (name: string) => [attribute(name, { type: "Integer" })]
  // `metaFiles` додає документу рух у кожен регістр, що назвав його
  // реєстратором; `plainMetaFiles` — ні.
  const subordinate = (register: Record<string, unknown> = {}) => ({
    [SALE]: document(
      "Sale",
      register.scope === undefined ? {} : { scope: register.scope }
    ),
    [NOTES]: notes({
      writeMode: "RecorderSubordinate",
      recorderTypes: [{ kind: "Document", name: "Sale" }],
      ...register,
    }),
  })
  const moved = (register?: Record<string, unknown>) =>
    metaFiles({ [PROJECT]: project(), ...subordinate(register) })

  it.each([
    ["in a project without scope kinds", () => plain()],
    ["with scope none", () => scoped({ scope: "none" })],
    ["subordinate to a recorder", () => moved()],
    [
      "subordinate to a recorder with a scope",
      () => scopedFiles(subordinate({ scope: "org" })),
    ],
    [
      "subordinate to a recorder that declares no movements",
      () => plainMetaFiles({ [PROJECT]: project(), ...subordinate() }),
    ],
  ])("an empty register %s is an error", async (_, files) => {
    expect(await diagnosticsOf(files())).toEqual([
      ["register.no-fields", NOTES, ""],
    ])
  })

  it.each<[string, () => Map<string, string>, string[]]>([
    ["the scope carrier", () => scoped({ scope: "org" }), ["org_id"]],
    ["the period", () => plain({ periodicity: "Day" }), ["period"]],
    ["one dimension", () => plain({ dimensions: integer("shelf") }), ["shelf"]],
    ["one resource", () => plain({ resources: integer("rate") }), ["rate"]],
    ["one attribute", () => plain({ attributes: integer("mark") }), ["mark"]],
  ])("%s alone is enough: a record has a column", async (_, files, columns) => {
    const result = await compile(files())
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const entry = buildRuntimeCatalog(result.model!).registers!.find(
      (r) => r.id === uuid(6)
    )!
    expect(entry.records!.columns.map((c) => c.column)).toEqual(columns)
  })

  it.each<[string, Record<string, unknown>, string]>([
    ["one dimension", { dimensions: integer("shelf") }, "shelf"],
    ["the period", { periodicity: "Day" }, "period"],
  ])(
    "%s alone is enough for a subordinate register: a movement returns it",
    async (_, register, name) => {
      const result = await compile(moved(register))
      expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual(
        []
      )
      const wrapper = result.model!.sqlUnits.find(
        (unit) => unit.name === "sale_notes_movements"
      )!
      // Тип колонки кейсові не важить: досить, що вона одна й саме ця.
      expect(/RETURNS TABLE \((\S+) [^,]*\)$/m.exec(wrapper.sql)?.[1]).toBe(
        name
      )
    }
  )

  // Одна помилка — одна діагностика: про скоуп чи ресурси вже сказано.
  it.each<[string, () => Map<string, string>, string[]]>([
    [
      "a missing scope declaration",
      () => scoped(),
      ["scope.declaration-missing"],
    ],
    [
      "an unknown scope",
      () => scoped({ scope: "crew" }),
      ["scope.unknown-kind"],
    ],
    [
      "an accumulation register without fields",
      () =>
        stockFiles({
          scope: "none",
          dimensions: [],
          resources: [],
        }),
      ["register.no-resources"],
    ],
  ])("%s is not reported as an empty register", async (_, files, codes) => {
    const { diagnostics } = await compile(files())
    expect(
      diagnostics
        .map((d) => d.code)
        .filter((code) => /^(register|scope)\./.test(code))
    ).toEqual(codes)
  })
})
