import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import { PROVIDER_API_ROLES } from "simetra/model"
import {
  expectClean,
  SALE_FILE,
  STOCK_FILE,
  attribute,
  catalog,
  customTable,
  document,
  metaFiles as plainMetaFiles,
  withMovements,
  numerator,
  organization,
  project,
  salesDocument,
  scopedProject,
  uuid,
} from "./helpers"
import { WALLET_ID, registersK4 } from "./fixtures/registers-k4"

/** Реєстратори, названі в `recorderTypes`, пишуть рухи в свої регістри. */
const metaFiles = (entries: Record<string, unknown>) =>
  plainMetaFiles(withMovements(entries))

async function contracts(entries: Record<string, unknown>) {
  const result = await compile(metaFiles(entries))
  expectClean(result, { allow: ["rights.scope-kind-unread"] })
  return result.model!.contracts
}

function scopedProject2(): Record<string, unknown> {
  return {
    "project.meta.json": scopedProject(),
    "catalogs/Organization/Organization.meta.json": organization(),
  }
}

function withStock(patch: Record<string, unknown>): Record<string, unknown> {
  const entries = salesDocument()
  Object.assign(entries[STOCK_FILE] as Record<string, unknown>, patch)
  return { "project.meta.json": project(), ...entries }
}

/** Оборотний регістр: документ не вказує вид руху. */
function turnoverStock(): Record<string, unknown> {
  const entries = withStock({ registerType: "Turnover" })
  const sale = entries[SALE_FILE] as {
    posting: { movements: Record<string, unknown>[] }
  }
  delete sale.posting.movements[0]!.movementType
  return entries
}

/**
 * Дослівна функція з іменем функції контракту: збіг імені в `pg_proc` —
 * колізія за будь-якої сигнатури (функції платформи RPC кличе за іменем).
 */
const CLASH_SQL = "sql/public/clash.sql"
function clashFunction(name: string): string {
  return `CREATE FUNCTION ${name}(a int) RETURNS int LANGUAGE sql STABLE AS $$ select 1 $$;`
}

const at = { name: "p_at", type: "timestamp with time zone" }
const from = { name: "p_from", type: "timestamp with time zone" }
const to = { name: "p_to", type: "timestamp with time zone" }
const periodicity = { name: "p_periodicity", type: "text" }
/** Колонки періоду `turnoversByPeriod`: стоять між вимірами й мірами. */
const periodParts = [
  { name: "period", type: "date", part: "period" },
  {
    name: "recorder_type",
    type: "text",
    collation: { name: "C" },
    part: "recorderType",
  },
  { name: "recorder_id", type: "uuid", part: "recorderId" },
  {
    name: "recorder_moment",
    type: "timestamp with time zone",
    part: "recorderMoment",
  },
]

describe("publicRead contracts", () => {
  it("access contracts carry publicRead", async () => {
    const entries = scopedProject2()
    const cp = catalog("Counterparty", { scope: "org", publicRead: "anon" })
    entries["catalogs/Counterparty/Counterparty.meta.json"] = cp
    const result = await compile(metaFiles(entries))
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
    const model = result.model!
    const counterpartyId = model.objects.find(
      (o) => o.name === "Counterparty"
    )!.id
    expect(
      model.contracts.access
        .filter((a) => a.objectId === counterpartyId)
        .map((a) => a.publicRead)
    ).toEqual([["anonymous", "user"]])
  })
})

describe("publicRead grantees", () => {
  it("public read reaches only request roles", async () => {
    const entries = scopedProject2()
    entries["catalogs/Counterparty/Counterparty.meta.json"] = catalog(
      "Counterparty",
      { scope: "org", publicRead: "authenticated" }
    )
    entries["catalogs/Region/Region.meta.json"] = catalog("Region", {
      scope: "none",
      publicRead: "anon",
    })
    const result = await compile(metaFiles(entries))
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
    const roles = PROVIDER_API_ROLES
    const grantees = [
      ...new Set(
        result.model!.contracts.access.flatMap(({ publicRead }) =>
          publicRead.map((purpose) => roles[purpose])
        )
      ),
    ].sort()
    expect(grantees).toEqual(["simetra_anon", "simetra_user"])
  })
})

describe("numbering contract", () => {
  it("document numbering contract", async () => {
    const { numbering } = await contracts({
      ...scopedProject2(),
      "documents/Invoice/Invoice.meta.json": document("Invoice", {
        id: "00000000-0000-4000-8000-000000000d01",
        scope: "org",
      }),
    })
    expect(numbering).toContainEqual({
      objectId: "00000000-0000-4000-8000-000000000d01",
      // Неявний нумератор: ключ лічильника — id самого об'єкта
      numeratorId: "00000000-0000-4000-8000-000000000d01",
      column: "number",
      type: "String",
      length: 11,
      autonumber: true,
      periodicity: "Year",
      unique: true,
      uniqueName: "invoice_number_unique",
      scoped: true,
      assignedAt: "firstWrite",
    })
  })

  it("catalog code numbering contract", async () => {
    const { numbering } = await contracts({
      "project.meta.json": project(),
      "catalogs/A/A.meta.json": catalog("A", {
        id: "00000000-0000-4000-8000-000000000a01",
      }),
      "catalogs/B/B.meta.json": catalog("B", {
        id: "00000000-0000-4000-8000-000000000b02",
        numbering: false,
      }),
    })
    expect(numbering).toEqual([
      {
        objectId: "00000000-0000-4000-8000-000000000a01",
        numeratorId: "00000000-0000-4000-8000-000000000a01",
        column: "code",
        type: "String",
        length: 9,
        autonumber: true,
        periodicity: "None",
        unique: true,
        uniqueName: "a_number_unique",
        scoped: false,
        assignedAt: "firstWrite",
      },
    ])
  })
})

describe("numbering contract of a shared numerator", () => {
  it("keys the counter by the numerator, not by the object", async () => {
    const shared = "00000000-0000-4000-8000-000000000f01"
    const { numbering } = await contracts({
      "project.meta.json": project(),
      "numerators/Common/Common.meta.json": numerator("Common", {
        id: shared,
        numberType: "Number",
        numberLength: 12,
        numberPeriodicity: "None",
        unique: false,
        autonumber: true,
      }),
      "catalogs/A/A.meta.json": catalog("A", {
        id: "00000000-0000-4000-8000-000000000a01",
        numerator: { kind: "Numerator", name: "Common" },
      }),
      "catalogs/B/B.meta.json": catalog("B", {
        id: "00000000-0000-4000-8000-000000000b02",
        numerator: { kind: "Numerator", name: "Common" },
      }),
    })
    expect(
      numbering.map((c) => [
        c.objectId.slice(-3),
        c.numeratorId,
        c.type,
        c.length,
        c.unique,
        c.uniqueName,
      ])
    ).toEqual([
      ["a01", shared, "Number", 12, false, "a_number_unique"],
      ["b02", shared, "Number", 12, false, "b_number_unique"],
    ])
  })
})

describe("personalData contract", () => {
  it("contracts list personal columns per table", async () => {
    const section = {
      id: "00000000-0000-4000-8000-000000000c02",
      name: "contacts",
      physicalName: "person_contacts",
      attributes: [
        attribute("email", {
          type: "String",
          length: 50,
          personalData: true,
        }),
        attribute("kind", { type: "String", length: 10 }),
      ],
    }
    const { personalData } = await contracts({
      "project.meta.json": project(),
      "catalogs/Service/Service.meta.json": catalog("Service"),
      "catalogs/Person/Person.meta.json": catalog("Person", {
        id: "00000000-0000-4000-8000-000000000c01",
        attributes: [
          attribute("phone", {
            type: "String",
            length: 20,
            personalData: true,
          }),
          attribute("origin", {
            type: "Ref",
            allowedTypes: [
              { kind: "Catalog", name: "Service" },
              { kind: "Catalog", name: "Person" },
            ],
            personalData: true,
          }),
          attribute("note", { type: "String", length: 20 }),
        ],
        tabularSections: [section],
      }),
    })
    expect(personalData).toEqual([
      {
        objectId: "00000000-0000-4000-8000-000000000c01",
        table: { schema: "public", name: "person" },
        columns: ["phone", "origin_type", "origin_id"],
      },
      {
        objectId: "00000000-0000-4000-8000-000000000c01",
        table: { schema: "public", name: "person_contacts" },
        columns: ["email"],
      },
    ])
  })

  it("no personal attributes give an empty contract", async () => {
    const { personalData } = await contracts({
      "project.meta.json": project(),
      "catalogs/A/A.meta.json": catalog("A"),
    })
    expect(personalData).toEqual([])
  })
})

describe("predefined contract", () => {
  it("predefined contract lists items with labels in file order", async () => {
    const { predefined } = await contracts({
      "project.meta.json": project(),
      "catalogs/B/B.meta.json": catalog("B", {
        id: "00000000-0000-4000-8000-000000000b02",
        predefinedItems: [
          {
            id: "00000000-0000-4000-8000-0000000000e2",
            name: "Second",
            physicalName: "second",
          },
          {
            id: "00000000-0000-4000-8000-0000000000e1",
            name: "First",
            physicalName: "first",
          },
        ],
      }),
      "catalogs/A/A.meta.json": catalog("A", {
        id: "00000000-0000-4000-8000-000000000a01",
        predefinedItems: [
          {
            id: "00000000-0000-4000-8000-0000000000e3",
            name: "Only",
            physicalName: "only",
          },
        ],
      }),
      "catalogs/C/C.meta.json": catalog("C"),
    })
    expect(predefined).toEqual([
      {
        objectId: "00000000-0000-4000-8000-000000000a01",
        column: "predefined_name",
        lookupFunction: { schema: "public", name: "a_predefined" },
        items: [
          {
            id: "00000000-0000-4000-8000-0000000000e3",
            name: "Only",
            label: "only",
          },
        ],
      },
      {
        objectId: "00000000-0000-4000-8000-000000000b02",
        column: "predefined_name",
        lookupFunction: { schema: "public", name: "b_predefined" },
        items: [
          {
            id: "00000000-0000-4000-8000-0000000000e2",
            name: "Second",
            label: "second",
          },
          {
            id: "00000000-0000-4000-8000-0000000000e1",
            name: "First",
            label: "first",
          },
        ],
      },
    ])
  })
})

describe("posting and register contracts", () => {
  it("posting contract of a document", async () => {
    const { posting } = await contracts(withStock({}))
    expect(posting).toHaveLength(1)
    const [sale] = posting
    expect(sale).toMatchObject({
      post: { schema: "public", name: "sale_post" },
      unpost: { schema: "public", name: "sale_unpost" },
      movements: [
        {
          source: "constructor",
          function: { schema: "public", name: "sale_stock_movements" },
        },
      ],
    })
  })

  it("posting contract carries the kind label of the document", async () => {
    const { posting } = await contracts(withStock({}))
    expect(posting[0]!.kindLabel).toBe("sale")
  })

  it("posting contract has no save: the name belongs to the command core", async () => {
    const { posting } = await contracts(withStock({}))
    expect(posting[0]).not.toHaveProperty("save")
  })

  it("required on post lists header and rows", async () => {
    const entries = withStock({})
    const sale = entries[SALE_FILE] as {
      attributes?: unknown[]
      tabularSections: { attributes: Record<string, unknown>[]; id: string }[]
    }
    const customer = attribute("customer", {
      physicalName: "customer_id",
      type: "Ref",
      ref: { kind: "Catalog", name: "Item" },
      required: true,
    })
    sale.attributes = [customer]
    sale.tabularSections[0]!.attributes[1]!.required = true
    const result = await compile(metaFiles(entries))
    expect(result.diagnostics).toEqual([])
    const [posting] = result.model!.contracts.posting
    const table = result.model!.physical.tables.find((t) => t.name === "sale")!
    const check = table.checks.find((c) => c.name.endsWith("_required"))!
    expect(posting!.requiredOnPost.header).toEqual([
      { attributeId: customer.id, columns: ["customer_id"], check: check.name },
    ])
    const goods = sale.tabularSections[0]!
    expect(posting!.requiredOnPost.sections).toEqual([
      {
        sectionId: goods.id,
        table: { schema: "public", name: "goods" },
        columns: [{ attributeId: goods.attributes[1]!.id, columns: ["qty"] }],
      },
    ])
  })

  it("required string header contract takes the required check, not nonempty", async () => {
    const entries = withStock({})
    const sale = entries[SALE_FILE] as { attributes?: unknown[] }
    const note = attribute("note", {
      type: "String",
      length: 20,
      required: true,
    })
    sale.attributes = [note]
    const result = await compile(metaFiles(entries))
    expect(result.diagnostics).toEqual([])
    const [posting] = result.model!.contracts.posting
    expect(posting!.requiredOnPost.header).toEqual([
      { attributeId: note.id, columns: ["note"], check: "sale_note_required" },
    ])
  })

  it("required check name comes from the name assignment", async () => {
    const entries = withStock({})
    const sale = entries[SALE_FILE] as { attributes?: unknown[] }
    const customer = attribute("customer", {
      physicalName: "customer_id",
      type: "Ref",
      ref: { kind: "Catalog", name: "Item" },
      required: true,
    })
    sale.attributes = [customer]
    // Явне ім'я в схемі займає стандартне `sale_customer_id_required`, тож
    // призначення дає суфікс; контракт мусить повернути саме призначене ім'я.
    entries["custom-tables/Taken/Taken.meta.json"] = customTable("Taken", {
      checks: [{ name: "sale_customer_id_required", expression: "true" }],
    })
    const result = await compile(metaFiles(entries))
    expect(result.diagnostics).toEqual([])
    const [posting] = result.model!.contracts.posting
    expect(posting!.requiredOnPost.header).toEqual([
      {
        attributeId: customer.id,
        columns: ["customer_id"],
        check: "sale_customer_id_required1",
      },
    ])
    const table = result.model!.physical.tables.find((t) => t.name === "sale")!
    expect(table.checks.map((c) => c.name)).toContain(
      "sale_customer_id_required1"
    )
  })

  it("posting contract has the posting shape: kernels, privileged functions, no ADR-0017 fields", async () => {
    const { posting } = await contracts(withStock({}))
    expect(posting[0]).toMatchObject({
      post: { schema: "public", name: "sale_post" },
      unpost: { schema: "public", name: "sale_unpost" },
      lock: { schema: "public", name: "sale_lock" },
      reopen: { schema: "public", name: "sale_reopen" },
      markLock: { schema: "public", name: "sale_mark_lock" },
      postMovements: { schema: "public", name: "sale_post_movements" },
      unpostMovements: { schema: "public", name: "sale_unpost_movements" },
    })
    expect(posting[0]).not.toHaveProperty("immutability")
  })

  it("balanceCheck is gated by the register contract facts: balance and keyCode", async () => {
    const built = await contracts(withStock({}))
    const [register] = built.registers
    expect(register!.keyCode).toBeDefined()
    expect(register!.virtualTables.map((t) => t.kind)).toContain("balance")
    expect(built.posting[0]!.movements[0]!.balanceCheck).toEqual({
      schema: "public",
      name: "sale_stock_balance_check",
    })
  })

  it("turnover register has no balance: no balanceCheck", async () => {
    const built = await contracts(turnoverStock())
    expect(built.registers[0]!.virtualTables.map((t) => t.kind)).not.toContain(
      "balance"
    )
    expect(built.posting[0]!.movements[0]).not.toHaveProperty("balanceCheck")
  })

  it("recorder foreign keys of the movement table carry the stage 3 names", async () => {
    const result = await compile(metaFiles(withStock({})))
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
    const model = result.model!
    const stock = model.physical.tables.find((t) => t.name === "stock")!
    const fk = stock.foreignKeys.find((f) =>
      f.columns.includes("recorder_posted")
    )!
    expect(model.contracts.posting[0]!.recorderForeignKeys).toEqual([
      {
        registerId: model.contracts.registers[0]!.registerId,
        table: { schema: "public", name: "stock" },
        name: fk.name,
      },
    ])
  })

  it("save name collision: the name belongs to the command core", async () => {
    const entries = withStock({})
    entries[CLASH_SQL] = clashFunction("sale_save")
    const found = (await compile(metaFiles(entries))).diagnostics.filter(
      (d) => d.code === "physical.function-duplicate"
    )
    expect(found).toHaveLength(1)
  })

  it("post name collision", async () => {
    const entries = withStock({})
    entries[CLASH_SQL] = clashFunction("sale_post")
    const found = (await compile(metaFiles(entries))).diagnostics.filter(
      (d) => d.code === "physical.function-duplicate"
    )
    expect(found).toHaveLength(1)
  })

  it("balance register contract", async () => {
    const { registers } = await contracts(withStock({}))
    expect(registers).toHaveLength(1)
    const [stock] = registers
    expect(stock).toMatchObject({
      movements: { schema: "public", name: "stock" },
      totals: { schema: "public", name: "stock_totals" },
      totalsMaintenance: {
        recalculate: { schema: "public", name: "stock_totals_recalculate" },
        verify: { schema: "public", name: "stock_totals_verify" },
      },
    })
    expect(stock!.virtualTables).toEqual([
      {
        kind: "balance",
        function: { schema: "public", name: "stock_balance" },
        rows: { schema: "public", name: "stock_balance_rows" },
        parameters: [
          at,
          { name: "p_recorder_type", type: "text" },
          { name: "p_recorder_id", type: "uuid" },
          { name: "p_inclusive", type: "boolean" },
        ],
        momentCollation: "C",
        key: ["item_id"],
        columns: [
          { name: "item_id", type: "uuid" },
          {
            name: "qty",
            type: "numeric",
            source: { resourceId: expect.any(String), measure: "closing" },
          },
        ],
      },
      {
        kind: "balanceAndTurnovers",
        function: { schema: "public", name: "stock_balance_and_turnovers" },
        parameters: [from, to],
        key: ["item_id"],
        columns: [
          { name: "item_id", type: "uuid" },
          {
            name: "qty_opening",
            type: "numeric",
            source: {
              resourceId: expect.any(String),
              measure: "opening",
              ownName: true,
            },
          },
          {
            name: "qty_receipt",
            type: "numeric",
            source: {
              resourceId: expect.any(String),
              measure: "receipt",
              ownName: true,
            },
          },
          {
            name: "qty_expense",
            type: "numeric",
            source: {
              resourceId: expect.any(String),
              measure: "expense",
              ownName: true,
            },
          },
          {
            name: "qty_closing",
            type: "numeric",
            source: {
              resourceId: expect.any(String),
              measure: "closing",
              ownName: true,
            },
          },
        ],
      },
      {
        kind: "turnoversByPeriod",
        function: { schema: "public", name: "stock_turnovers_by_period" },
        rows: { schema: "public", name: "stock_turnovers_by_period_rows" },
        parameters: [from, to, periodicity],
        key: ["item_id", "period", "recorder_type", "recorder_id"],
        columns: [
          { name: "item_id", type: "uuid" },
          ...periodParts,
          {
            name: "qty_receipt",
            type: "numeric",
            source: {
              resourceId: expect.any(String),
              measure: "receipt",
              ownName: true,
            },
          },
          {
            name: "qty_expense",
            type: "numeric",
            source: {
              resourceId: expect.any(String),
              measure: "expense",
              ownName: true,
            },
          },
        ],
      },
    ])
  })

  it("balance register contract carries key code, project time zone and the key", async () => {
    const { registers } = await contracts(withStock({}))
    const [stock] = registers
    expect(stock!.keyCode).toEqual({
      schema: "public",
      name: "stock_simetra_key_code",
    })
    expect(stock!.turnoversMonth!.timezone).toBe("UTC")
    expect(stock!.turnoversMonth!.monthExpression).toContain("UTC")
    // `p_inclusive` лише в `balance`.
    for (const t of stock!.virtualTables) {
      expect(t.parameters.some((p) => p.name === "p_inclusive")).toBe(
        t.kind === "balance"
      )
    }
  })

  it("turnover register has a key but no key code", async () => {
    const { registers } = await contracts(turnoverStock())
    expect(registers[0]).not.toHaveProperty("keyCode")
    expect(registers[0]!.virtualTables[0]!.key).toEqual(["item_id"])
  })

  it("scoped balance key lists the result columns in key code argument order", async () => {
    const result = await compile(registersK4())
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
    const model = result.model!
    const wallet = model.contracts.registers.find(
      (r) => r.registerId === WALLET_ID
    )!
    const movements = model.physical.tables.find(
      (t) => t.name === wallet.movements.name
    )!
    // Аргументи функції коду беремо з виразу індексу знімка, а не з порядку
    // колонок контракту.
    const fn = `${wallet.keyCode!.name}(`
    const expression = movements.indexes
      .flatMap((i) => i.keys)
      .map((k) => ("expression" in k ? k.expression : ""))
      .find((e) => e.includes(fn))!
    const args = expression
      .slice(expression.indexOf(fn) + fn.length, expression.lastIndexOf(")"))
      .split(", ")
      // Колонка з typmod стоїть у виразі як `(колонка)::базовий тип`.
      .map((a) => a.replace(/^\((.*)\)::.*$/, "$1").replace(/^"|"$/g, ""))
    expect(args.length).toBeGreaterThan(1)
    for (const t of wallet.virtualTables)
      expect(t.key, t.kind).toEqual(
        t.kind === "turnoversByPeriod"
          ? [...args, "period", "recorder_type", "recorder_id"]
          : args
      )
  })

  it("turnover and information registers", async () => {
    const entries = withStock({ registerType: "Turnover" })
    const sale = entries[SALE_FILE] as {
      posting: { movements: Record<string, unknown>[] }
    }
    delete sale.posting.movements[0]!.movementType
    const turnover = await contracts(entries)
    expect(turnover.registers[0]).not.toHaveProperty("totals")
    expect(turnover.registers[0]).toHaveProperty("totalsMaintenance")
    expect(turnover.registers[0]!.virtualTables).toEqual([
      {
        kind: "turnovers",
        function: { schema: "public", name: "stock_turnovers" },
        rows: { schema: "public", name: "stock_turnovers_rows" },
        parameters: [from, to],
        key: ["item_id"],
        columns: [
          { name: "item_id", type: "uuid" },
          {
            name: "qty",
            type: "numeric",
            source: { resourceId: expect.any(String), measure: "turnover" },
          },
        ],
      },
      {
        kind: "turnoversByPeriod",
        function: { schema: "public", name: "stock_turnovers_by_period" },
        rows: { schema: "public", name: "stock_turnovers_by_period_rows" },
        parameters: [from, to, periodicity],
        key: ["item_id", "period", "recorder_type", "recorder_id"],
        columns: [
          { name: "item_id", type: "uuid" },
          ...periodParts,
          {
            name: "qty",
            type: "numeric",
            source: { resourceId: expect.any(String), measure: "turnover" },
          },
        ],
      },
    ])

    const info = async (periodicity: string) =>
      (
        await contracts({
          "project.meta.json": project(),
          "information-registers/Price/Price.meta.json": {
            id: "00000000-0000-4000-8000-000000000999",
            kind: "InformationRegister",
            name: "Price",
            physicalName: "price",
            kindLabel: "price",
            periodicity,
            dimensions: [attribute("code", { type: "String", length: 10 })],
            resources: [
              attribute("value", { type: "Numeric", precision: 15, scale: 2 }),
            ],
          },
        })
      ).registers[0]!
    expect((await info("Month")).virtualTables).toEqual([
      {
        kind: "sliceLast",
        function: { schema: "public", name: "price_slice_last" },
        parameters: [{ name: "p_at", type: "timestamp with time zone" }],
        key: ["code"],
        // Ключ — перші колонки результату, тож період стоїть за вимірами.
        columns: [
          { name: "code", type: "character varying(10)" },
          { name: "period", type: "timestamp with time zone" },
          { name: "value", type: "numeric(15,2)" },
        ],
      },
    ])
    expect((await info("NonPeriodic")).virtualTables).toEqual([])
  })

  // Одинак без вимірів і періоду тримає ключ PK чи UNIQUE самого одинака,
  // тож колонка `singleton` у ключ запису не входить.
  it.each([
    { scoped: false, periodicity: "Month", dimensions: true },
    { scoped: true, periodicity: "Month", dimensions: true },
    { scoped: false, periodicity: "NonPeriodic", dimensions: true },
    { scoped: true, periodicity: "NonPeriodic", dimensions: true },
    { scoped: false, periodicity: "Month", dimensions: false },
    { scoped: true, periodicity: "Month", dimensions: false },
    { scoped: false, periodicity: "NonPeriodic", dimensions: false },
    { scoped: true, periodicity: "NonPeriodic", dimensions: false },
  ])(
    "record key is the unique key of the snapshot: scoped $scoped, $periodicity, dimensions $dimensions",
    async ({ scoped, periodicity, dimensions }) => {
      const result = await compile(
        metaFiles({
          ...(scoped ? scopedProject2() : { "project.meta.json": project() }),
          "information-registers/Price/Price.meta.json": {
            id: "00000000-0000-4000-8000-000000000999",
            kind: "InformationRegister",
            name: "Price",
            physicalName: "price",
            kindLabel: "price",
            periodicity,
            ...(scoped ? { scope: "org" } : {}),
            dimensions: dimensions
              ? [
                  attribute("code", { type: "String", length: 10 }),
                  attribute("grade", { type: "Integer" }),
                ]
              : [],
            resources: [
              attribute("value", { type: "Numeric", precision: 15, scale: 2 }),
            ],
          },
        })
      )
      expectClean(result, { allow: ["rights.scope-kind-unread"] })
      const [register] = result.model!.contracts.registers
      const table = result.model!.physical.tables.find(
        (t) => t.name === register!.movements.name
      )!
      const singletons = table.columns
        .filter((c) => c.origin.standard === "singleton")
        .map((c) => c.name)
      const constraint =
        table.uniques.find((u) => u.nullsNotDistinct === true) ??
        table.primaryKey!
      const expected = [
        ...(scoped ? ["org_id"] : []),
        ...(dimensions ? ["code", "grade"] : []),
        ...(periodicity === "NonPeriodic" ? [] : ["period"]),
      ]
      expect(constraint.columns.filter((c) => !singletons.includes(c))).toEqual(
        expected
      )
      expect(register!.recordKey).toEqual(expected)
      expect(register!.source).toBe("records")
      // Ключ зрізу — ключ запису без періоду; без періоду зрізу немає.
      expect(register!.virtualTables.map((t) => [t.kind, t.key])).toEqual(
        periodicity === "NonPeriodic"
          ? []
          : [["sliceLast", expected.filter((c) => c !== "period")]]
      )
    }
  )

  // Поліморфний вимір — дві колонки ключа, а порядок — оголошення, не алфавіт:
  // за ним іде порядок сторінки, і його тримає індекс обмеження.
  it("record key keeps both columns of a pair and the declared order of dimensions", async () => {
    const result = await compile(
      metaFiles({
        "project.meta.json": project(),
        "catalogs/Item/Item.meta.json": catalog("Item"),
        "catalogs/Place/Place.meta.json": catalog("Place"),
        "information-registers/Price/Price.meta.json": {
          id: uuid(987),
          kind: "InformationRegister",
          name: "Price",
          physicalName: "price",
          kindLabel: "price",
          dimensions: [
            attribute("zone", { type: "String", length: 10 }),
            attribute("owner", {
              type: "Ref",
              allowedTypes: [
                { kind: "Catalog", name: "Item" },
                { kind: "Catalog", name: "Place" },
              ],
            }),
            attribute("code", { type: "String", length: 10 }),
          ],
          resources: [
            attribute("value", { type: "Numeric", precision: 15, scale: 2 }),
          ],
        },
      })
    )
    expectClean(result)
    const [register] = result.model!.contracts.registers
    const expected = ["zone", "owner_type", "owner_id", "code"]
    expect(
      result
        .model!.physical.tables.find((t) => t.name === "price")!
        .uniques.find((u) => u.nullsNotDistinct === true)!.columns
    ).toEqual(expected)
    expect(register!.recordKey).toEqual(expected)
  })

  it("record key follows the snapshot constraint, source follows the write path", async () => {
    // Рухи накопичення повторюються за (виміри, період): ключа запису немає.
    const stock = (await contracts(withStock({}))).registers[0]!
    expect(stock.source).toBe("movements")
    expect(stock).not.toHaveProperty("recordKey")
    // Підлеглий регістр тримає UNIQUE ключа запису, але сам не читається.
    const entries = withStock({})
    entries["information-registers/Rates/Rates.meta.json"] = {
      id: "00000000-0000-4000-8000-000000000982",
      kind: "InformationRegister",
      name: "Rates",
      physicalName: "rates",
      kindLabel: "rates",
      periodicity: "Day",
      writeMode: "RecorderSubordinate",
      recorderTypes: [{ kind: "Document", name: "Sale" }],
      resources: [
        attribute("rate", { type: "Numeric", precision: 15, scale: 4 }),
      ],
    }
    const rates = (await contracts(entries)).registers.find(
      (r) => r.movements.name === "rates"
    )!
    expect(rates).not.toHaveProperty("source")
    expect(rates.recordKey).toEqual(["period"])
  })

  it("balance virtual table has recorder bound", async () => {
    const { registers } = await contracts(withStock({}))
    const balance = registers[0]!.virtualTables.find(
      (t) => t.kind === "balance"
    )
    expect(balance!.parameters).toEqual([
      at,
      { name: "p_recorder_type", type: "text" },
      { name: "p_recorder_id", type: "uuid" },
      { name: "p_inclusive", type: "boolean" },
    ])
  })

  it("monthly turnovers contract", async () => {
    const expression =
      "date_trunc('month', (period AT TIME ZONE 'Europe/Kyiv'))::date"
    const balance = (
      await contracts({
        ...withStock({}),
        "project.meta.json": project({ timezone: "Europe/Kyiv" }),
      })
    ).registers[0]!
    expect(balance.turnoversMonth).toEqual({
      table: { schema: "public", name: "stock_turnovers_month" },
      monthExpression: expression,
      timezone: "Europe/Kyiv",
      split: true,
      resources: [
        {
          resourceId: expect.any(String),
          receipt: "qty_receipt",
          expense: "qty_expense",
        },
      ],
    })
    const turnover = (
      await contracts({
        ...turnoverStock(),
        "project.meta.json": project({ timezone: "Europe/Kyiv" }),
      })
    ).registers[0]!
    expect(turnover.turnoversMonth).toEqual({
      table: { schema: "public", name: "stock_turnovers_month" },
      monthExpression: expression,
      timezone: "Europe/Kyiv",
      split: false,
      resources: [{ resourceId: expect.any(String), column: "qty" }],
    })
  })

  it("resources map to their columns by id, not by name suffix", async () => {
    // Різні id й порядок `amount`, `qty` у файлі: відповідність береться з
    // origin колонок, а не з імен (спека П2 §8.3).
    const resourcesOf = (amountId: string, qtyId: string) => [
      attribute("amount", {
        id: amountId,
        type: "Numeric",
        precision: 15,
        scale: 2,
      }),
      attribute("qty", {
        id: qtyId,
        type: "Numeric",
        precision: 15,
        scale: 3,
      }),
    ]
    const [amountId, qtyId, salesAmountId, salesQtyId] = [
      901, 902, 903, 904,
    ].map(uuid) as [string, string, string, string]
    const register = (id: string, name: string, extra: object) => ({
      [`accumulation-registers/${name}/${name}.meta.json`]: {
        id,
        kind: "AccumulationRegister",
        name,
        physicalName: name.toLowerCase(),
        kindLabel: name.toLowerCase(),
        recorderTypes: [{ kind: "Document", name: "Sale" }],
        ...extra,
      },
    })
    const { registers } = await contracts({
      "project.meta.json": project(),
      "documents/Sale/Sale.meta.json": document("Sale"),
      ...register(uuid(1), "Stock", {
        resources: resourcesOf(amountId, qtyId),
      }),
      ...register(uuid(2), "Sales", {
        registerType: "Turnover",
        resources: resourcesOf(salesAmountId, salesQtyId),
      }),
    })
    const stock = registers.find((r) => r.movements.name === "stock")!
    const sales = registers.find((r) => r.movements.name === "sales")!

    expect(stock.turnoversMonth!.resources).toEqual([
      {
        resourceId: amountId,
        receipt: "amount_receipt",
        expense: "amount_expense",
      },
      { resourceId: qtyId, receipt: "qty_receipt", expense: "qty_expense" },
    ])
    expect(sales.turnoversMonth!.resources).toEqual([
      { resourceId: salesAmountId, column: "amount" },
      { resourceId: salesQtyId, column: "qty" },
    ])

    const columns = (
      contract: (typeof registers)[number],
      kind: string
    ): { name: string; source?: unknown }[] =>
      contract.virtualTables.find((t) => t.kind === kind)!.columns
    const sourced = (contract: (typeof registers)[number], kind: string) =>
      columns(contract, kind).map(({ name, source }) => [name, source ?? null])

    expect(sourced(stock, "balance")).toEqual([
      ["amount", { resourceId: amountId, measure: "closing" }],
      ["qty", { resourceId: qtyId, measure: "closing" }],
    ])
    expect(sourced(stock, "balanceAndTurnovers")).toEqual(
      [
        ["amount", amountId],
        ["qty", qtyId],
      ].flatMap(([name, resourceId]) =>
        ["opening", "receipt", "expense", "closing"].map((measure) => [
          `${name}_${measure}`,
          { resourceId, measure, ownName: true },
        ])
      )
    )
    expect(sourced(sales, "turnovers")).toEqual([
      ["amount", { resourceId: salesAmountId, measure: "turnover" }],
      ["qty", { resourceId: salesQtyId, measure: "turnover" }],
    ])
  })

  // Тип міри — розширений тип ресурсу (`docs/architecture/registers.md`
  // «Віртуальні таблиці»): сума за багато місяців і залишок на минулий момент
  // виходять за тип ресурсу.
  it.each([
    [{ type: "Integer" }, "bigint"],
    [{ type: "Numeric", precision: 15, scale: 3 }, "numeric"],
  ])(
    "every measure of a %o resource is the widened type",
    async (resource, measure) => {
      const { registers } = await contracts({
        "project.meta.json": project(),
        "documents/Sale/Sale.meta.json": document("Sale"),
        "accumulation-registers/Stock/Stock.meta.json": {
          id: uuid(905),
          kind: "AccumulationRegister",
          name: "Stock",
          physicalName: "stock",
          kindLabel: "stock",
          recorderTypes: [{ kind: "Document", name: "Sale" }],
          resources: [attribute("qty", resource)],
        },
        "accumulation-registers/Sales/Sales.meta.json": {
          id: uuid(906),
          kind: "AccumulationRegister",
          name: "Sales",
          physicalName: "sales",
          kindLabel: "sales",
          registerType: "Turnover",
          recorderTypes: [{ kind: "Document", name: "Sale" }],
          resources: [attribute("qty", resource)],
        },
      })
      expect(
        registers.flatMap((r) =>
          r.virtualTables.flatMap((t) =>
            t.columns
              .filter((c) => c.part === undefined)
              .map((c) => [t.kind, c.name, c.type])
          )
        )
      ).toEqual([
        ["balance", "qty", measure],
        ["balanceAndTurnovers", "qty_opening", measure],
        ["balanceAndTurnovers", "qty_receipt", measure],
        ["balanceAndTurnovers", "qty_expense", measure],
        ["balanceAndTurnovers", "qty_closing", measure],
        ["turnoversByPeriod", "qty_receipt", measure],
        ["turnoversByPeriod", "qty_expense", measure],
        ["turnovers", "qty", measure],
        ["turnoversByPeriod", "qty", measure],
      ])
    }
  )

  it("turnover register maintains derived tables", async () => {
    const register = (await contracts(turnoverStock())).registers[0]!
    expect(register).not.toHaveProperty("totals")
    expect(register.turnoversMonth).toEqual({
      table: { schema: "public", name: "stock_turnovers_month" },
      monthExpression: expect.any(String),
      timezone: expect.any(String),
      split: false,
      resources: [{ resourceId: expect.any(String), column: "qty" }],
    })
    expect(register.totalsMaintenance).toEqual({
      recalculate: { schema: "public", name: "stock_totals_recalculate" },
      verify: { schema: "public", name: "stock_totals_verify" },
    })
  })

  it("maintenance function name collision", async () => {
    const entries = turnoverStock()
    entries[CLASH_SQL] = clashFunction("stock_totals_verify")
    const found = (await compile(metaFiles(entries))).diagnostics.filter(
      (d) => d.code === "physical.function-duplicate"
    )
    expect(found).toHaveLength(1)
  })

  it("function name collision", async () => {
    const entries = withStock({})
    entries[CLASH_SQL] = clashFunction("stock_balance")
    const result = await compile(metaFiles(entries))
    expect(result.ok).toBe(false)
    expect(result.model).toBeUndefined()
    expect(
      result.diagnostics.filter((d) => d.code === "physical.function-duplicate")
    ).toHaveLength(1)
  })

  // Імена колізій стадії 4 і імена контракту мусять бути одними й тими
  // самими: розбіжність пропустила б колізію, яку П3 зустріне на CREATE.
  it("every contract function is checked for collisions, unpost included", async () => {
    const built = await contracts(withStock({}))
    const [posting] = built.posting
    const [register] = built.registers
    const names = [
      posting!.post.name,
      posting!.unpost.name,
      posting!.lock.name,
      posting!.reopen.name,
      posting!.markLock.name,
      posting!.postMovements.name,
      posting!.unpostMovements.name,
      posting!.movements[0]!.balanceCheck!.name,
      ...register!.virtualTables.map((t) => t.function.name),
      ...register!.virtualTables.flatMap((t) => t.rows?.name ?? []),
      register!.totalsMaintenance!.recalculate.name,
      register!.totalsMaintenance!.verify.name,
    ]
    expect(names).toContain("sale_unpost")
    expect(names).toContain("sale_stock_balance_check")
    expect(names).toContain("stock_balance_rows")
    for (const name of names) {
      const entries = withStock({})
      entries[CLASH_SQL] = clashFunction(name)
      const found = (await compile(metaFiles(entries))).diagnostics.filter(
        (d) => d.code === "physical.function-duplicate"
      )
      expect(found.map((d) => d.params?.name)).toEqual([name])
    }
  })

  it("the slice function name is reserved for a periodic independent register", async () => {
    const clashes = async (periodicity: string) =>
      (
        await compile(
          metaFiles({
            "project.meta.json": project(),
            "information-registers/Price/Price.meta.json": {
              id: uuid(986),
              kind: "InformationRegister",
              name: "Price",
              physicalName: "price",
              kindLabel: "price",
              periodicity,
              resources: [attribute("open")],
            },
            [CLASH_SQL]: clashFunction("price_slice_last"),
          })
        )
      ).diagnostics
        .filter((d) => d.code === "physical.function-duplicate")
        .map((d) => d.params?.name)
    expect(await clashes("Day")).toEqual(["price_slice_last"])
    expect(await clashes("NonPeriodic")).toEqual([])
  })

  it("scope carrier is the first column of every virtual table", async () => {
    // Регістр залишків дає balance і balanceAndTurnovers, оборотний —
    // turnovers, обидва — turnoversByPeriod.
    const build = async (scoped: boolean) => {
      const entries = withStock({ dimensions: [] })
      const sale = entries[SALE_FILE] as {
        posting: { movements: { fields: Record<string, string> }[] }
      }
      sale.posting.movements[0]!.fields = { qty: "row.qty" }
      const scope = scoped ? { scope: "org" } : {}
      entries["accumulation-registers/Sales/Sales.meta.json"] = {
        id: "00000000-0000-4000-8000-000000000981",
        kind: "AccumulationRegister",
        name: "Sales",
        physicalName: "sales",
        kindLabel: "sales",
        registerType: "Turnover",
        recorderTypes: [{ kind: "Document", name: "Sale" }],
        resources: [
          attribute("amount", { type: "Numeric", precision: 15, scale: 2 }),
        ],
        ...scope,
      }
      if (scoped) {
        Object.assign(entries[SALE_FILE] as object, scope)
        Object.assign(entries[STOCK_FILE] as object, scope)
        entries["project.meta.json"] = scopedProject()
        entries["catalogs/Organization/Organization.meta.json"] = organization()
        entries["catalogs/Item/Item.meta.json"] = catalog("Item", scope)
      }
      return (await contracts(entries)).registers.flatMap(
        (r) => r.virtualTables
      )
    }
    const carrier = { name: "org_id", type: "uuid" }
    const scoped = await build(true)
    expect(
      Object.fromEntries(scoped.map((t) => [t.kind, t.columns[0]]))
    ).toEqual({
      balance: carrier,
      balanceAndTurnovers: carrier,
      turnovers: carrier,
      turnoversByPeriod: carrier,
    })
    // Носій — колонка, а не параметр: RLS ріже рядки сам.
    for (const table of scoped) {
      expect(table.parameters.map((p) => p.name)).not.toContain("org_id")
      expect(table.columns.filter((c) => c.name === "org_id").length).toBe(1)
    }
    const plain = await build(false)
    expect(plain.map((t) => t.kind).sort()).toEqual(
      scoped.map((t) => t.kind).sort()
    )
    expect(plain.flatMap((t) => t.columns.map((c) => c.name))).not.toContain(
      "org_id"
    )
  })

  it("polymorphic dimension gives both pair columns", async () => {
    const entries = withStock({})
    entries["catalogs/Service/Service.meta.json"] = catalog("Service")
    const stock = entries[STOCK_FILE] as { dimensions: unknown[] }
    stock.dimensions.push(
      attribute("origin", {
        physicalName: "origin",
        type: "Ref",
        allowedTypes: [
          { kind: "Catalog", name: "Item" },
          { kind: "Catalog", name: "Service" },
        ],
      })
    )
    const sale = entries[SALE_FILE] as {
      tabularSections: { attributes: unknown[] }[]
      posting: { movements: { fields: Record<string, string> }[] }
    }
    sale.tabularSections[0]!.attributes.push(
      attribute("origin", {
        physicalName: "origin",
        type: "Ref",
        allowedTypes: [
          { kind: "Catalog", name: "Item" },
          { kind: "Catalog", name: "Service" },
        ],
      })
    )
    sale.posting.movements[0]!.fields.origin = "row.origin"
    const result = await compile(metaFiles(entries))
    expect(result.diagnostics).toEqual([])
    const [balance] = result.model!.contracts.registers[0]!.virtualTables
    expect(balance!.columns.map((c) => c.name)).toEqual([
      "item_id",
      "origin_type",
      "origin_id",
      "qty",
    ])
    // Обидві колонки пари мають елемент виміру своїм origin.
    const table = result.model!.physical.tables.find((t) => t.name === "stock")!
    const dimension = (stock.dimensions[1] as { id: string }).id
    expect(
      table.columns
        .filter((c) => c.origin.elementId === dimension)
        .map((c) => c.name)
    ).toEqual(["origin_type", "origin_id"])
  })

  it("wrapper name may equal a table name", async () => {
    // Обгортка — у `pg_proc`, таблиця — у `pg_class`: простори різні.
    const entries = withStock({})
    entries["catalogs/Clash/Clash.meta.json"] = catalog("Clash", {
      physicalName: "sale_stock_movements",
    })
    const result = await compile(metaFiles(entries))
    expect(result.diagnostics).toEqual([])
  })

  it("wrapper name collides with another wrapper", async () => {
    // Довгі імена документів скорочуються до однакового початку, тож дві
    // обгортки в один регістр мають однакове ім'я.
    const entries = withStock({})
    const prefix = "D" + "d".repeat(57)
    const sale = entries[SALE_FILE] as Record<string, unknown>
    const other = (name: string, n: number) => ({
      ...sale,
      id: `00000000-0000-4000-8000-00000000097${n}`,
      name,
      physicalName: name.toLowerCase(),
      kindLabel: name.toLowerCase(),
      tabularSections: [],
      posting: {
        movements: [
          {
            register: { kind: "AccumulationRegister", name: "Stock" },
            source: "document",
            movementType: "Expense",
            fields: { item: "doc.ref", qty: "1" },
          },
        ],
      },
    })
    delete entries[SALE_FILE]
    Object.assign(entries[STOCK_FILE] as object, {
      recorderTypes: [
        { kind: "Document", name: `${prefix}Aa` },
        { kind: "Document", name: `${prefix}Bb` },
      ],
    })
    entries[`documents/${prefix}Aa/${prefix}Aa.meta.json`] = other(
      `${prefix}Aa`,
      1
    )
    entries[`documents/${prefix}Bb/${prefix}Bb.meta.json`] = other(
      `${prefix}Bb`,
      2
    )
    const found = (await compile(metaFiles(entries))).diagnostics.filter(
      (d) => d.code === "physical.function-duplicate"
    )
    expect(found.some((d) => d.message.includes("movement query"))).toBe(true)
    expect(found.some((d) => d.message.includes("function of"))).toBe(true)
  })

  it("contract function collides with contract function", async () => {
    // Мітка `_turnovers` скорочує ім'я регістра до 53 байтів, тож два довгі
    // регістри з однаковим початком дають однакові функції за різних таблиць.
    const register = (name: string, n: number) => ({
      id: `00000000-0000-4000-8000-00000000099${n}`,
      kind: "AccumulationRegister",
      name,
      physicalName: name.toLowerCase(),
      kindLabel: name.toLowerCase(),
      registerType: "Turnover",
      resources: [
        attribute("qty", { type: "Numeric", precision: 15, scale: 3 }),
      ],
    })
    const prefix = "R" + "r".repeat(57)
    const found = (
      await compile(
        metaFiles({
          "project.meta.json": project(),
          [`accumulation-registers/${prefix}Aa/${prefix}Aa.meta.json`]:
            register(`${prefix}Aa`, 1),
          [`accumulation-registers/${prefix}Bb/${prefix}Bb.meta.json`]:
            register(`${prefix}Bb`, 2),
        })
      )
    ).diagnostics.filter((d) => d.code === "physical.function-duplicate")
    // Оборотний регістр веде похідні таблиці, тож з функціями обох
    // віртуальних таблиць і їхніми двійниками збігаються й обидві функції
    // перерахунку та звірки.
    expect(found).toHaveLength(6)
    expect(found.every((d) => d.message.includes("function of"))).toBe(true)
  })
})
