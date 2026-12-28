import { beforeAll, describe, expect, it } from "vitest"
import {
  compile,
  registerKeyContracts,
  type CompiledModel,
} from "simetra/compiler"
import {
  judgeCatalogCompatibility,
  runtimeCatalogSchema,
  type RuntimeCatalog,
} from "simetra/model"
import { buildClientCatalog } from "../client-catalog"
import { buildRuntimeCatalog, registerReadHashOf } from "../runtime-catalog"
import { readReferenceDomain } from "./fixtures/reference-domain"

/**
 * Обмеження ключа запису регістра відомостей (`docs/architecture/registers.md`
 * «Періодичність регістра відомостей») і факти каталогів, які з нього виходять,
 * — на еталонних метаданих: незалежні `ExchangeRates` з періодом «секунда» і
 * місячний `Rates`, підлеглий `ContractRates` з періодом «за реєстратором».
 */

let model: CompiledModel
let catalog: RuntimeCatalog
beforeAll(async () => {
  const result = await compile(readReferenceDomain())
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  model = result.model!
  catalog = buildRuntimeCatalog(model)
}, 60_000)

const tableOf = (name: string) =>
  model.physical.tables.find((t) => t.name === name)!

describe("the record key of an information register", () => {
  it.each([
    ["exchange_rates", "second", ["org_id", "currency_id", "period"]],
    ["rates", "month", ["org_id", "performer_id", "period"]],
  ])("%s: the table keeps the start of the %s", (name, unit, columns) => {
    const contract = registerKeyContracts(model).find(
      (r) => r.table.name === name
    )!
    const expression = `period = date_trunc('${unit}', period, 'Europe/Kyiv')`
    expect(contract).toMatchObject({
      subordinate: false,
      key: { columns },
      period: { column: "period", expression, timezone: "Europe/Kyiv" },
    })
    // Імена — ті, під якими обмеження справді стоять у таблиці
    expect(tableOf(name).checks).toContainEqual({
      name: contract.period!.constraint,
      expression,
    })
    expect(tableOf(name).uniques).toContainEqual({
      name: contract.key!.constraint,
      columns,
      nullsNotDistinct: true,
    })
  })

  it("the period of a document: its own record, no start to keep", () => {
    const contract = registerKeyContracts(model).find(
      (r) => r.table.name === "contract_rates"
    )!
    const columns = [
      "org_id",
      "contract_id",
      "period",
      "recorder_type",
      "recorder_id",
    ]
    expect(contract).toMatchObject({ subordinate: true, key: { columns } })
    expect(contract.period).toBeUndefined()
    const table = tableOf("contract_rates")
    expect(table.uniques).toContainEqual({
      name: contract.key!.constraint,
      columns,
      nullsNotDistinct: true,
    })
    expect(JSON.stringify(table.checks)).not.toContain("date_trunc")
  })

  it("an accumulation register has no such key", () => {
    expect(registerKeyContracts(model).map((r) => r.table.name)).not.toContain(
      "income_expenses"
    )
  })
})

describe("the catalogs", () => {
  const document = (c: { objects: readonly { name: string }[] }) =>
    c.objects.find((o) => o.name === "RateChange")

  it("the document names the register it writes; the client gets no table", () => {
    const register = {
      kind: "InformationRegister",
      name: "ContractRates",
      title: { uk: "Ставки договорів" },
    }
    const names = ["org", "contract", "period", "recorder"]
    const server = document(catalog)
    expect(server).toMatchObject({
      recordKeys: [
        {
          register,
          fields: names.map((name) => ({ name })),
          table: { name: "contract_rates" },
        },
      ],
    })
    const [key] = (
      document(buildClientCatalog(catalog, model)) as unknown as {
        recordKeys: object[]
      }
    ).recordKeys
    expect(Object.keys(key!)).toEqual(["register", "fields"])
    expect(key).toMatchObject({
      register,
      fields: [{}, { title: { uk: "Договір" } }, {}, {}],
    })
  })

  it("a document that writes no such register has no key", () => {
    expect(
      catalog.objects.find((o) => o.name === "ServiceAccrual")
    ).not.toHaveProperty("recordKeys")
  })

  it("periodicity: only information registers; neither the read hash nor the judgement asks it", () => {
    const of = (name: string) =>
      catalog.registers!.find((r) => r.name === name)!
    expect(of("ExchangeRates").periodicity).toBe("Second")
    expect(of("Rates").periodicity).toBe("Month")
    expect(of("IncomeExpenses")).not.toHaveProperty("periodicity")
    expect(
      buildClientCatalog(catalog, model).registers!.find(
        (r) => r.name === "ExchangeRates"
      )!.periodicity
    ).toBe("Second")

    const { periodicity, ...without } = of("ExchangeRates")
    expect(periodicity).toBe("Second")
    expect(registerReadHashOf(without)).toBe(of("ExchangeRates").readHash)
    // Каталог до цієї версії платформи розбирається й лишається сумісним
    const before = runtimeCatalogSchema.parse({
      ...catalog,
      registers: catalog.registers!.map((r) => ({
        ...r,
        periodicity: undefined,
      })),
      objects: catalog.objects.map((o) => ({ ...o, recordKeys: undefined })),
    })
    expect(judgeCatalogCompatibility(catalog, before)).toEqual({
      status: "compatible",
    })
  })
})
