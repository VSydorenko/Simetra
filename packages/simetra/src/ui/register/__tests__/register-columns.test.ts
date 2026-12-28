import { describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
} from "simetra/compiler"
import { catalogIndex } from "simetra/model"
import { kitchenSink } from "../../../compiler/__tests__/fixtures/kitchen-sink"
import { momentPeriodText, periodText } from "simetra/ui/model"
import { resolveRegister } from "../register-address"
import { registerColumns, registerLines, rowShape } from "../register-columns"
import { shownRows } from "../register-table"
import { PRICES, SALES, STOCK } from "./registers.support"

const names = (columns: readonly { name: string }[]) =>
  columns.map(({ name }) => name)

describe("колонки регістра", () => {
  it("період, вид руху, документ, виміри, ресурси, реквізити", () => {
    expect(names(registerColumns(STOCK))).toEqual([
      ...["period", "movementType", "recorder", "goods", "quantity", "note"],
    ])
    expect(names(registerColumns(PRICES))).toEqual(["period", "goods", "price"])
  })

  it("вузький рядок: вимір і число зверху, решта під ними", () => {
    const columns = registerColumns(PRICES)
    const shape = rowShape(PRICES, columns)
    const lines = registerLines(
      { period: "2026-12-27T00:00:00Z", goods: "k", price: "5" },
      columns,
      shape,
      () => undefined
    )
    expect(lines.first?.name).toBe("goods")
    expect(lines.value?.name).toBe("price")
    expect(names(lines.visible)).toEqual(["goods", "period"])
  })

  // Картка товару: вимір закріплено, і його серед колонок немає.
  it("вузький рядок без вимірів: період і число зверху", () => {
    const columns = registerColumns(PRICES).filter((c) => c.name !== "goods")
    const shape = rowShape(PRICES, columns)
    expect(names([shape.lead!, shape.value!])).toEqual(["period", "price"])
    const [price] = columns.filter(({ name }) => name === "price")
    expect(rowShape(PRICES, [price!]).value).toBeUndefined()
  })

  it("два ресурси чи забагато колонок — двох ліній немає", () => {
    const two = {
      ...PRICES,
      fields: PRICES.fields.map((one) => ({
        ...one,
        role: one.name === "price" ? one.role : ("dimension" as const),
      })),
    }
    expect(rowShape(two, registerColumns(two)).value?.name).toBe("price")
    const resources = {
      ...SALES,
      fields: SALES.fields.map((one) =>
        one.name === "note" ? { ...one, role: "resource" as const } : one
      ),
    }
    expect(
      rowShape(resources, registerColumns(resources)).value
    ).toBeUndefined()
    // У залишків шість колонок.
    expect(rowShape(STOCK, registerColumns(STOCK)).value).toBeUndefined()
  })
})

describe("адреса регістра", () => {
  const catalog = catalogIndex([], [PRICES, STOCK])
  const read = (register: typeof PRICES, search: object, timezone = "UTC") =>
    resolveRegister(register, catalog, registerColumns(register), {
      ...{ search, timezone, today: "2026-12-28", selectedScope: {} },
    })
  const newestFirst = [{ attribute: "period", direction: "desc" }]

  it("без адреси — усі записи, новіші згори", () => {
    expect(read(PRICES, {}).input.query).toEqual({
      register: { kind: "InformationRegister", name: "Prices" },
      ...{ source: "records", orderBy: newestFirst },
    })
    expect(read(STOCK, {}).input.query).toMatchObject({
      ...{ source: "movements", orderBy: newestFirst },
    })
  })

  it("чинні на дату — кінець дня в поясі проєкту, порядок той самий", () => {
    expect(read(PRICES, { at: "today" }, "Europe/Kyiv")).toMatchObject({
      date: "2026-12-28",
      input: {
        query: {
          source: {
            virtualTable: "sliceLast",
            at: "2026-12-28T21:59:59.999999Z",
          },
          orderBy: newestFirst,
        },
      },
    })
    expect(read(PRICES, { at: "2026-01-02" }).date).toBe("2026-01-02")
  })

  it.each([
    ["не дата", PRICES, "2026-02-30"],
    ["регістр без зрізу", STOCK, "today"],
  ])("хибне відпадає з назвою: %s", (_, register, at) => {
    const { input, address, date } = read(register, { at })
    expect(typeof input.query.source).toBe("string")
    expect(date).toBeUndefined()
    expect(address.dropped).toEqual(["at"])
  })
})

// Ядро спорожняє такий вигляд саме, та екран не лише покладається на нього.
it.each([
  ["purged", false],
  ["ready", true],
] as const)("вигляд %s, несумісний %s — жодного рядка", (status, isStale) => {
  const rows = [{ key: "1", values: {}, refs: {} }]
  expect(shownRows({ status, isStale, rows })).toEqual([])
  expect(shownRows({ status: "ready", isStale: false, rows })).toBe(rows)
})

// Каталог дає компілятор: носій скоупу регістра посилання не має, і вигадана
// колонка цього не показала б.
describe("вибраний скоуп", () => {
  it("звужує кожен скоуплений регістр, як і список", async () => {
    const { model } = await compile(kitchenSink())
    const client = buildClientCatalog(buildRuntimeCatalog(model!), model!)
    const catalog = catalogIndex(
      client.objects,
      client.registers,
      client.interface
    )
    const kinds = new Map(
      client.objects.map((one) => [one.scopeKindId, one.scopeKindName])
    )
    const scoped = client.registers!.filter((one) => one.scopeKind)
    expect(scoped).not.toHaveLength(0)
    for (const register of scoped) {
      const kind = kinds.get(register.scopeKind)!
      const conditionOf = (selectedScope: Record<string, string>) =>
        resolveRegister(register, catalog, registerColumns(register), {
          ...{ search: {}, timezone: "UTC", today: "2026-12-28" },
          selectedScope,
        }).input.query.where
      expect(conditionOf({ [kind]: "chosen" }), register.name).toEqual({
        ...{ attribute: expect.any(String) as string },
        ...{ op: "eq", value: "chosen" },
      })
      expect(conditionOf({}), register.name).toBeUndefined()
    }
  })
})

describe("період за кроком", () => {
  it.each([
    ["day", "27.12.2026", "2026-12-27"],
    ["month", "грудень 2026", "December 2026"],
    ["quarter", "IV квартал 2026", "Q4 2026"],
    ["year", "2026", "2026"],
  ] as const)("%s", (step, uk, en) => {
    expect(periodText("2026-12-27", step, { locale: "uk" })).toBe(uk)
    expect(periodText("2026-12-27", step, { locale: "en" })).toBe(en)
  })

  it("момент — у поясі проєкту; секунда має час", () => {
    const options = { locale: "uk", timezone: "Europe/Kyiv" }
    const moment = "2026-11-30T22:00:05Z"
    expect(momentPeriodText(moment, "month", options)).toBe("грудень 2026")
    expect(momentPeriodText(moment, "second", options)).toBe(
      "01.12.2026 00:00:05"
    )
  })
})
