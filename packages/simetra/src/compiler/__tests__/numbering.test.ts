import { describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import { entityFields, objectEntity } from "../entity-fields"
import type { PhysicalTable } from "simetra/model"
import {
  TICKET_FILE,
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import {
  catalog,
  document,
  languagesCatalog,
  metaFiles,
  numerator,
  organization,
  project,
  scopedProject,
  uuid,
} from "./helpers"

/**
 * Нумератор і його призначення (`docs/architecture/numbering.md` «Нумератор і
 * призначення»): правила компілятора, ефективний нумератор і те, що від нього
 * залежить у знімку й контрактах.
 */

const ORDERS = "numerators/Orders/Orders.meta.json"
const INVOICE = "documents/Invoice/Invoice.meta.json"
const RECEIPT = "documents/Receipt/Receipt.meta.json"
const ITEM = "catalogs/Item/Item.meta.json"
const TAG = "catalogs/Tag/Tag.meta.json"
const LANGUAGES = "catalogs/Languages/Languages.meta.json"
const WITH_LANGUAGES = {
  "project.meta.json": project({ primaryDataLanguage: "uk" }),
}
const SHARED = { kind: "Numerator", name: "Orders" }

const base = (entries: Record<string, unknown> = {}) => ({
  "project.meta.json": project(),
  ...entries,
})

const compiled = (entries: Record<string, unknown>) =>
  compile(metaFiles(base(entries)))

/** Діагностики (код, файл, вказівник) помилок нумерації. */
const refusals = async (entries: Record<string, unknown>) =>
  (await compiled(entries)).diagnostics
    .filter(
      (d) =>
        d.severity === "error" &&
        (d.code.startsWith("numerator.") ||
          d.code.startsWith("numbering.") ||
          d.code === "file.schema" ||
          d.code === "languages.code-form")
    )
    .map((d) => [d.code, d.file, d.pointer])

async function physical(entries: Record<string, unknown>) {
  const result = await compiled(entries)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result
}

const tableOf = (
  tables: readonly PhysicalTable[],
  name: string
): PhysicalTable => {
  const table = tables.find((t) => t.name === name)
  expect(table, name).toBeDefined()
  return table!
}

const columnOf = (table: PhysicalTable, name: string) =>
  table.columns.find((c) => c.name === name)

describe("numbering rules (нумерація «Нумератор і призначення»)", () => {
  it.each<[string, Record<string, unknown>, [string, string, string]]>([
    [
      "numerator naming an object of another kind",
      {
        [ITEM]: catalog("Item"),
        [INVOICE]: document("Invoice", {
          numerator: { kind: "Catalog", name: "Item" },
        }),
      },
      ["numerator.target-kind", INVOICE, "/numerator"],
    ],
    [
      "numerator together with numbering",
      {
        [ORDERS]: numerator("Orders"),
        [INVOICE]: document("Invoice", {
          numerator: SHARED,
          numbering: { numberLength: 5 },
        }),
      },
      ["numbering.exclusive", INVOICE, "/numbering"],
    ],
    [
      "numbering false on a document",
      { [INVOICE]: document("Invoice", { numbering: false }) },
      ["file.schema", INVOICE, "/numbering"],
    ],
    [
      "a periodic numerator assigned to a catalog",
      {
        [ORDERS]: numerator("Orders", { numberPeriodicity: "Year" }),
        [ITEM]: catalog("Item", { numerator: SHARED }),
      },
      ["numerator.catalog-periodicity", ITEM, "/numerator"],
    ],
    [
      "periodicity in the own numbering of a catalog",
      { [ITEM]: catalog("Item", { numbering: { numberPeriodicity: "Day" } }) },
      ["numerator.catalog-periodicity", ITEM, "/numbering/numberPeriodicity"],
    ],
    [
      "a numerator shared by a system-role catalog",
      {
        ...WITH_LANGUAGES,
        [ORDERS]: numerator("Orders", { numberPeriodicity: "None" }),
        [LANGUAGES]: languagesCatalog({
          id: uuid(80),
          numbering: undefined,
          numerator: SHARED,
        }),
      },
      ["numerator.role-shared", LANGUAGES, "/numerator"],
    ],
    [
      "a Number numerator longer than 18",
      {
        [ORDERS]: numerator("Orders", {
          numberType: "Number",
          numberLength: 19,
        }),
      },
      ["numbering.number-length", ORDERS, "/numberLength"],
    ],
    [
      "a Number own numbering longer than 18",
      {
        [INVOICE]: document("Invoice", {
          numbering: { numberType: "Number", numberLength: 19 },
        }),
      },
      ["numbering.number-length", INVOICE, "/numbering/numberLength"],
    ],
  ])("refuses %s", async (_name, entries, [code, file, pointer]) => {
    expect(await refusals(entries)).toContainEqual([code, file, pointer])
  })

  it("accepts a Number numerator of 18 digits", async () => {
    expect(
      await refusals({
        [ORDERS]: numerator("Orders", {
          numberType: "Number",
          numberLength: 18,
        }),
        [INVOICE]: document("Invoice", { numerator: SHARED }),
      })
    ).toEqual([])
  })

  it("refuses a numerator shared by objects of different scope kinds", async () => {
    const scoped = scopedProject()
    expect(
      await refusals({
        "project.meta.json": scoped,
        "catalogs/Organization/Organization.meta.json": organization(),
        [ORDERS]: numerator("Orders"),
        [INVOICE]: document("Invoice", { scope: "org", numerator: SHARED }),
        [RECEIPT]: document("Receipt", { scope: "none", numerator: SHARED }),
      })
    ).toContainEqual(["numerator.scope-kind", RECEIPT, "/numerator"])
  })

  it("lets objects of one scope kind share a numerator", async () => {
    const scoped = scopedProject()
    expect(
      await refusals({
        "project.meta.json": scoped,
        "catalogs/Organization/Organization.meta.json": organization(),
        [ORDERS]: numerator("Orders"),
        [INVOICE]: document("Invoice", { scope: "org", numerator: SHARED }),
        [RECEIPT]: document("Receipt", { scope: "org", numerator: SHARED }),
      })
    ).toEqual([])
  })
})

describe("effective numerator", () => {
  it("a shared numerator sets the column type of every object it is assigned to (нумерація «Нумератор і призначення»)", async () => {
    const result = await physical({
      [ORDERS]: numerator("Orders", { numberType: "Number", numberLength: 12 }),
      [INVOICE]: document("Invoice", { numerator: SHARED }),
      [RECEIPT]: document("Receipt", { numerator: SHARED }),
    })
    const { tables } = result.model!.physical
    for (const name of ["invoice", "receipt"]) {
      expect(columnOf(tableOf(tables, name), "number")?.type).toBe("bigint")
    }
  })

  it("a shared String numerator sets the length of the physical code column", async () => {
    const result = await physical({
      [ORDERS]: numerator("Orders", {
        numberLength: 20,
        numberPeriodicity: "None",
      }),
      [ITEM]: catalog("Item", { numerator: SHARED }),
    })
    expect(
      columnOf(tableOf(result.model!.physical.tables, "item"), "code")?.type
    ).toBe("character varying(20)")
  })

  it("a shared numerator sets maxLength of the runtime catalog attribute and the entity field (нумерація «Нумератор і призначення»)", async () => {
    // Довідник з ядром команд: каталог рантайму будується лише для таких.
    const { model, diagnostics } = await compileRights(
      policyDomain(writeRoles(), commandCoreLayer(), {
        [TICKET_FILE]: { numerator: { kind: "Numerator", name: "Codes" } },
        "numerators/Codes/Codes.meta.json": numerator("Codes", {
          numberLength: 20,
          numberPeriodicity: "None",
        }),
      })
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const attributes = buildRuntimeCatalog(model!).objects.find(
      (o) => o.name === "Ticket"
    )!.attributes
    expect(attributes.find((a) => a.name === "code")).toMatchObject({
      maxLength: 20,
    })
    // Тип поля сутності — з того самого визначення стандартної колонки.
    const ticket = model!.objects.find((o) => o.name === "Ticket")!
    const entity = objectEntity(model!, ticket)!
    expect(
      entityFields(model!, entity.main, entity).find((f) => f.name === "code")
        ?.standard?.type
    ).toEqual({ type: "String", length: 20 })
  })

  it("a numeric shared numerator keeps the code out of the normalized search", async () => {
    // Основне представлення — код: за типом власного нумератора (рядок) його
    // нормалізовано б, за спільним числовим — ні.
    const result = await physical({
      [ORDERS]: numerator("Orders", {
        numberType: "Number",
        numberLength: 8,
        numberPeriodicity: "None",
      }),
      [ITEM]: catalog("Item", { numerator: SHARED, mainPresentation: "Code" }),
    })
    const table = tableOf(result.model!.physical.tables, "item")
    expect(columnOf(table, "code")?.type).toBe("integer")
    expect(
      table.columns.filter((c) => c.origin.searchOf !== undefined)
    ).toEqual([])
  })

  it.each<[string, Record<string, unknown>, string]>([
    [
      "Number up to 9 digits",
      { numberType: "Number", numberLength: 9 },
      "integer",
    ],
    [
      "Number of 10 digits",
      { numberType: "Number", numberLength: 10 },
      "bigint",
    ],
    [
      "Number of 18 digits",
      { numberType: "Number", numberLength: 18 },
      "bigint",
    ],
  ])(
    "column type of %s (нумерація «Нумератор і призначення»)",
    async (_name, settings, logical) => {
      const result = await physical({
        [INVOICE]: document("Invoice", { numbering: settings }),
      })
      expect(
        columnOf(tableOf(result.model!.physical.tables, "invoice"), "number")
          ?.type
      ).toBe(logical)
    }
  )

  // нумерація «Лічильник і реєстр номерів»: унікальність номера тримає реєстр
  // номерів за ефективним нумератором, а таблиця шапки не має ні `UNIQUE`, ні
  // колонки періоду
  it.each([true, false])(
    "the header has no UNIQUE and no period column whatever the unique flag of the effective numerator (%s)",
    async (unique) => {
      const result = await physical({
        [ORDERS]: numerator("Orders", { unique }),
        [INVOICE]: document("Invoice", { numerator: SHARED }),
        [RECEIPT]: document("Receipt"),
      })
      const { tables } = result.model!.physical
      for (const name of ["invoice", "receipt"]) {
        // Єдиний UNIQUE шапки — ціль FK рухів реєстратора
        // (`docs/architecture/posting.md` «Інваріант реєстратора»).
        expect(tableOf(tables, name).uniques.map((u) => u.columns)).toEqual([
          ["id", "posted"],
        ])
        expect(tableOf(tables, name).columns.map((c) => c.name)).not.toContain(
          "number_period"
        )
      }
      expect(
        result.model!.contracts.numbering.map((c) => [c.objectId, c.unique])
      ).toEqual(expect.arrayContaining([[expect.any(String), unique]]))
    }
  )

  it("the contract carries the settings of the shared numerator", async () => {
    const result = await physical({
      [ORDERS]: numerator("Orders", {
        numberType: "Number",
        numberLength: 12,
        numberPeriodicity: "Month",
        autonumber: false,
      }),
      [INVOICE]: document("Invoice", { numerator: SHARED }),
    })
    const orders = result.model!.objects.find((o) => o.name === "Orders")!
    expect(result.model!.contracts.numbering).toEqual([
      expect.objectContaining({
        column: "number",
        // Ключ лічильника — id спільного нумератора, а не документа
        numeratorId: orders.id,
        type: "Number",
        length: 12,
        autonumber: false,
        periodicity: "Month",
      }),
    ])
  })

  it("an object without numerator or numbering has the implicit own numerator of its kind", async () => {
    const result = await physical({
      [INVOICE]: document("Invoice"),
      [TAG]: catalog("Tag"),
    })
    expect(result.model!.contracts.numbering).toHaveLength(2)
    expect(result.model!.contracts.numbering).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          column: "code",
          type: "String",
          length: 9,
          periodicity: "None",
          autonumber: true,
        }),
        expect.objectContaining({
          column: "number",
          type: "String",
          length: 11,
          periodicity: "Year",
          autonumber: true,
        }),
      ])
    )
    const ids = [...result.model!.numberings.entries()]
    for (const [objectId, numbering] of ids) {
      expect(numbering.numeratorId).toBe(objectId)
    }
  })

  it("a shared numerator keys the counter by the id of the numerator", async () => {
    const result = await physical({
      [ORDERS]: numerator("Orders", { id: uuid(7001) }),
      [INVOICE]: document("Invoice", { numerator: SHARED }),
      [RECEIPT]: document("Receipt", { numerator: SHARED }),
    })
    expect(
      [...result.model!.numberings.values()].map((n) => n.numeratorId)
    ).toEqual([uuid(7001), uuid(7001)])
  })

  it("a shared numerator follows a rename of the numerator", async () => {
    // Ефективний нумератор шукають за id розв'язаного посилання, не за іменем.
    const result = await physical({
      [ORDERS]: numerator("Orders", { id: uuid(7002), numberLength: 15 }),
      [INVOICE]: document("Invoice", { numerator: SHARED }),
    })
    const invoice = result.model!.objects.find((o) => o.name === "Invoice")!
    expect(result.model!.numberings.get(invoice.id)?.length).toBe(15)
  })
})
