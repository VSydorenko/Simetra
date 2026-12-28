import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  reportCellSettings,
  reportDrillSettings,
  reportFieldColumns,
  reportGroupSettings,
  type ReportDrill,
  type ReportKeyPart,
  type ReportKeyValue,
  type ReportSettings,
  type RuntimeCatalog,
} from "simetra/model"
import { kitchenSink } from "../../compiler/__tests__/fixtures/kitchen-sink"
import { uuid } from "../../compiler/__tests__/helpers"
import { prepareReport } from "../report"

// Розшифровка клітинки (T0) над каталогом повної фікстури: вихід мусить
// пройти звірку запиту, а вона живе в T3.

const STOCK_FILE = "accumulation-registers/Stock/Stock.meta.json"
const FIELDS = {
  item: "item",
  company: "org",
  count: "count",
  active: "placeActive",
  seen: "placeSeen",
  owner: "placeOwner",
} as const

let catalog: RuntimeCatalog
let columns: ReportDrill["columns"]
beforeAll(async () => {
  const files = kitchenSink()
  const stock = JSON.parse(files.get(STOCK_FILE)!) as { dimensions: object[] }
  // Цілого виміру повна фікстура не має.
  stock.dimensions.push({
    id: uuid(710_000),
    name: "count",
    physicalName: "place_count",
    type: "Integer",
  })
  files.set(STOCK_FILE, JSON.stringify(stock))
  const { model, diagnostics } = await compile(files)
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
  catalog = structuredClone(buildRuntimeCatalog(model!))
  const report = catalog.reports![0]!
  const source = report.sources[0]!.id
  const register = catalog.registers!.find(
    (r) => r.id === report.sources[0]!.register
  )!
  const known = register.virtualTables[0]!.columns
  report.fields = Object.entries(FIELDS).map(([name, attribute], i) => ({
    id: uuid(700_000 + i),
    name,
    from: [
      {
        source,
        attribute,
        column: known.find((c) => c.name === attribute)!.column,
      },
    ],
  }))
  for (const measure of report.measures)
    if ("onlyBy" in measure) delete measure.onlyBy
  columns = reportFieldColumns(report, register, catalog.objects)
})

const report = () => catalog.reports![0]!
const field = (name: string) =>
  report().fields.find((f) => f.name === name)?.id ?? `${report().id}#${name}`
const measure = (name: string) =>
  report().measures.find((m) => m.name === name)!.id
const at = (name: string, value: ReportKeyValue, step?: "month" | "year") => ({
  field: field(name),
  ...(step === undefined ? {} : { step }),
  value,
})
const text = (value: string | boolean): ReportKeyValue => ({
  type: "value",
  value,
})
const month = (start: string) => at("period", text(start), "month")
const year = (start: string) => at("period", text(start), "year")
const ID = uuid(5)

/** Київ: 1 квітня вже настало, а в UTC ще 31 березня. */
const FORMED = "2026-03-31T22:30:00.000000Z"

const placeOf = (
  key: ReportKeyPart[],
  change: Partial<ReportSettings> = {}
): Omit<ReportDrill, "group" | "part"> => ({
  applied: {
    report: report().id,
    readHash: report().readHash,
    settings: {
      variant: report().variants[0]!.id,
      period: { from: "2026-01-15", to: "2026-05-10" },
      parts: [{ rows: [{ groups: [] }] }],
      measures: [measure("opening")],
      ...change,
    },
    // Моменти, а не дати: у відбір вони не йдуть.
    period: { from: "2020-01-01T00:00:00Z", to: null },
    scopes: [],
    formedAt: FORMED,
  },
  timezone: "Europe/Kyiv",
  columns,
  key,
  measures: report().measures,
})
const drill = (
  key: ReportKeyPart[],
  change: Partial<ReportSettings> = {},
  group: ReportDrill["group"] = { field: field("item") },
  part = 0
) => {
  const result = reportDrillSettings({ ...placeOf(key, change), group, part })
  return "refused" in result ? result.refused : result.settings
}
const prepared = (settings: ReturnType<typeof drill>) =>
  prepareReport(catalog, "user", { report: report().id, settings })

describe("reportDrillSettings: the period", () => {
  const period = (key: ReportKeyPart[], change?: Partial<ReportSettings>) =>
    (drill(key, change) as ReportSettings).period

  it.each<[string, () => ReportKeyPart[], object]>([
    [
      "a month cut by the start of the report",
      () => [month("2026-01-01")],
      { from: "2026-01-15", to: "2026-01-31" },
    ],
    [
      "a month cut by its end",
      () => [month("2026-05-01")],
      { from: "2026-05-01", to: "2026-05-10" },
    ],
    [
      "a whole month in a year",
      () => [year("2026-01-01"), month("2026-02-01")],
      { from: "2026-02-01", to: "2026-02-28" },
    ],
    [
      "a month, then its year",
      () => [month("2026-02-01"), year("2026-01-01")],
      { from: "2026-02-01", to: "2026-02-28" },
    ],
    [
      "a quarter",
      () => [{ ...year("2026-01-01"), step: "quarter" }],
      { from: "2026-01-15", to: "2026-03-31" },
    ],
    [
      "a day",
      () => [{ ...year("2026-02-03"), step: "day" }],
      { from: "2026-02-03", to: "2026-02-03" },
    ],
  ])("%s", (_, key, dates) => {
    expect(period(key())).toEqual(dates)
  })

  it("open bounds give way to the step", () => {
    const open = { period: { from: null, to: null } }
    expect(period([year("2024-01-01")], open)).toEqual({
      from: "2024-01-01",
      to: "2024-12-31",
    })
  })

  it("a name means the day of the result in the zone of the project", () => {
    const named = { period: { named: "thisMonth" as const } }
    // Без періоду в ключі теж дати: завтра назва означала б інші дні.
    expect(period([], named)).toEqual({ from: "2026-04-01", to: "2026-04-30" })
    expect(period([], { period: { named: "today" } })).toEqual({
      from: "2026-04-01",
      to: "2026-04-01",
    })
    expect(period([month("2026-04-01")], named)).toEqual({
      from: "2026-04-01",
      to: "2026-04-30",
    })
    // У березні за UTC клітинки цього звіту бути не могло.
    expect(drill([month("2026-03-01")], named)).toMatchObject({
      code: "report.drill-period",
      field: field("period"),
    })
  })
})

describe("reportDrillSettings: the filters", () => {
  it.each<[string, () => ReportKeyPart, object]>([
    [
      "an integer as a number",
      () => at("count", text("-7")),
      { op: "eq", value: -7 },
    ],
    ["a boolean", () => at("active", text(false)), { op: "eq", value: false }],
    [
      "a moment",
      () => at("seen", text("2026-03-01T10:00:00.000000Z")),
      { op: "eq", value: "2026-03-01T10:00:00.000000Z" },
    ],
    [
      "a reference by its id",
      () =>
        at("item", {
          type: "ref",
          ref: { kind: "Catalog", name: "Item" },
          id: ID,
          presentation: "Tea",
        }),
      { op: "eq", value: ID },
    ],
    [
      "the root of a scope outside the metadata",
      () =>
        at("company", { type: "ref", ref: null, id: ID, presentation: null }),
      { op: "eq", value: ID },
    ],
    [
      "a pair",
      () =>
        at("owner", {
          type: "ref",
          ref: { kind: "Catalog", name: "Partner" },
          id: ID,
          presentation: null,
        }),
      { op: "eq", value: { type: "Catalog.Partner", id: ID } },
    ],
    [
      "a hidden pair",
      () =>
        at("owner", {
          type: "hiddenRef",
          ref: { kind: "Catalog", name: "Partner" },
          id: ID,
        }),
      { op: "eq", value: { type: "Catalog.Partner", id: ID } },
    ],
    ["an empty value", () => at("count", { type: "empty" }), { op: "isNull" }],
  ])("%s, and the request takes it", (_, part, condition) => {
    const own = { attribute: part().field, ...condition }
    const result = drill([part()])
    expect(result).toMatchObject({ filters: [{ where: own }] })
    const resolved = prepared(result)
    if ("error" in resolved) throw new Error(JSON.stringify(resolved.error))
    expect(resolved.where).toMatchObject(condition)
  })

  it("a hidden document is a filter by its pair, and the request takes it", () => {
    const result = drill([
      at("recorder", {
        type: "hiddenRef",
        ref: { kind: "Document", name: "Sale" },
        id: ID,
      }),
    ])
    expect(result).toMatchObject({
      filters: [
        {
          where: {
            attribute: field("recorder"),
            op: "eq",
            value: { type: "Document.Sale", id: ID },
          },
        },
      ],
    })
    expect(prepared(result)).toMatchObject({
      document: { label: "sale", id: ID },
    })
  })

  it.each<[string, () => ReportKeyPart]>([
    ["a text for an integer", () => at("count", text("many"))],
    ["an empty text for an integer", () => at("count", text(""))],
    [
      "a pair of an unknown kind",
      () => at("owner", { type: "hiddenRef", ref: null, id: ID }),
    ],
    ["a period without a step", () => at("period", text("2026-02-01"))],
    ["an empty period", () => at("period", { type: "empty" }, "month")],
    ["a period that is not a date", () => month("2026-02-30")],
  ])("%s is refused", (_, part) => {
    const refusal = drill([part()])
    expect(refusal).toMatchObject({
      code: "report.drill-value",
      field: part().field,
    })
    expect((refusal as { message: string }).message).toContain(
      "[report.drill-value]"
    )
  })
})

// Мутація: гілку прибрано — відмова була б загальною `report.drill-value`.
it("a value of a row the reader may not see is refused by its own code, wherever it stands in the chain", () => {
  const closed = at("owner", { type: "noAccess" })
  const seen = at("count", text("7"))
  for (const key of [[closed], [closed, seen], [seen, closed]])
    expect(drill(key)).toMatchObject({
      code: "report.drill-no-access",
      field: closed.field,
      message: expect.stringContaining("[report.drill-no-access]") as unknown,
    })
})

describe("reportDrillSettings: the rest of the settings", () => {
  const order = () => [{ by: measure("opening"), direction: "desc" as const }]

  it("keeps the filters of the report and the measures of its part", () => {
    const where = {
      attribute: field("count"),
      op: "gt" as const,
      value: 1,
    }
    const result = drill([at("count", text("7"))], {
      parts: [
        {
          rows: [{ groups: [{ field: field("count") }] }],
          measures: [measure("closing")],
        },
      ],
      filters: [{ where }],
      order: order(),
    })
    expect(result).toEqual({
      variant: report().variants[0]!.id,
      period: { from: "2026-01-15", to: "2026-05-10" },
      parts: [{ rows: [{ groups: [{ field: field("item") }] }] }],
      measures: [measure("closing")],
      filters: [
        { where },
        { where: { attribute: field("count"), op: "eq", value: 7 } },
      ],
      order: order(),
    })
    expect(prepared(result)).not.toHaveProperty("error")
  })

  // Мутації: відбір за показником іде в розшифровку; відбір за полем, якого
  // немає в колонках, зникає мовчки.
  it("a filter by measures does not go along, one by a field of no column does", () => {
    const over = (attribute: string) => ({
      where: { attribute, op: "gt" as const, value: 1 },
    })
    const byMeasure = over(measure("closing"))
    expect(drill([], { filters: [byMeasure] })).not.toHaveProperty("filters")
    const left = [over(field("count")), over(uuid(999_999))]
    expect(
      drill([], { filters: [left[0]!, byMeasure, left[1]!] })
    ).toMatchObject({ filters: left })
    // Решта дій лишає той самий звіт.
    const cell = reportCellSettings(placeOf([], { filters: [byMeasure] }))
    expect(cell).toMatchObject({ settings: { filters: [byMeasure] } })
  })

  it("does not repeat a condition the report has already", () => {
    const seven = at("count", text("7"))
    const where = { attribute: field("count"), op: "eq" as const, value: 7 }
    const other = { attribute: field("active"), op: "eq" as const, value: true }
    for (const filters of [[{ where }], [{ where: { and: [other, where] } }]])
      expect(drill([seven], { filters })).toMatchObject({ filters })
    // Під «або» умова нічого не закріплює.
    const either = [{ where: { or: [other, where] } }]
    expect(drill([seven], { filters: either })).toMatchObject({
      filters: [...either, { where }],
    })
  })

  it("the condition of the cell stands instead of the filter the person sees", () => {
    const seven = at("count", text("7"))
    const eq = { attribute: field("count"), op: "eq" as const, value: 7 }
    const wide = { attribute: field("count"), op: "in" as const, value: [7, 8] }
    const other = { attribute: field("active"), op: "eq" as const, value: true }
    const filters = [{ where: wide }, { where: other }]
    const narrowed = (shown?: ReportDrill["shown"]) => {
      const result = reportDrillSettings({
        ...placeOf([seven], { filters }),
        ...{ group: { field: field("item") }, part: 0, shown },
      })
      return "settings" in result && result.settings.filters
    }
    expect(narrowed([{ where: wide }, { where: other }])).toEqual([
      { where: other },
      { where: eq },
    ])
    // Відбору варіанта, якого екран не показує, людина не бачила: він лишається.
    expect(narrowed()).toEqual([...filters, { where: eq }])
  })

  // Мутація: завжди перша частина.
  it("takes the measures of the part of the cell", () => {
    const of = (...measures: string[]) => ({
      rows: [{ groups: [] }],
      ...(measures.length === 0 ? {} : { measures }),
    })
    const parts = [of(measure("closing")), of(measure("growth")), of()]
    const measuresOf = (part: number) =>
      (drill([], { parts }, undefined, part) as ReportSettings).measures
    expect([0, 1, 2].map(measuresOf)).toEqual([
      [measure("closing")],
      [measure("growth")],
      [measure("opening")],
    ])
  })

  it("drops the order for a drill by the period or the document", () => {
    const by = (group: ReportDrill["group"]) =>
      drill([], { order: order() }, group)
    const period = { field: field("period"), step: "month" as const }
    expect(by(period)).toMatchObject({
      parts: [{ rows: [{ groups: [period] }] }],
    })
    for (const group of [period, { field: field("recorder") }]) {
      expect(by(group)).not.toHaveProperty("order")
      expect(prepared(by(group))).toMatchObject({
        parts: [{ rows: [[group]] }],
      })
    }
    expect(by({ field: field("item") })).toHaveProperty("order")
  })

  it("refuses what makes no settings", () => {
    const leaf = { attribute: field("count"), op: "isNull" as const }
    const wide = { and: Array.from({ length: 62 }, () => leaf) }
    const seven = at("count", text("7"))
    // 63 вузли батька законні самі, а з клітинкою їх понад межу.
    expect(drill([], { filters: [{ where: wide }] })).toHaveProperty("filters")
    expect(drill([seven], { filters: [{ where: wide }] })).toMatchObject({
      code: "report.drill-limits",
    })
    expect(drill([], {}, { field: field("period") })).toMatchObject({
      code: "report.drill-group",
    })
    const foreign = `${uuid(9)}#recorder`
    expect(drill([], {}, { field: foreign })).toMatchObject({
      code: "report.drill-field",
      field: foreign,
    })
    expect(drill([{ field: foreign, value: { type: "empty" } }])).toMatchObject(
      { code: "report.drill-field", field: foreign }
    )
  })
})

describe("reportCellSettings and reportGroupSettings", () => {
  const settings = (): ReportSettings => ({
    variant: report().variants[0]!.id,
    period: { from: "2026-01-15", to: "2026-05-10" },
    parts: [
      {
        rows: [{ groups: [{ field: field("count") }] }],
        measures: [measure("closing")],
      },
    ],
    measures: [measure("opening")],
    order: [{ by: measure("opening"), direction: "desc" }],
  })

  it("a cell narrows the report and leaves its groups, measures and order", () => {
    const result = reportCellSettings({
      applied: {
        report: report().id,
        readHash: report().readHash,
        settings: settings(),
        period: { from: null, to: null },
        scopes: [],
        formedAt: FORMED,
      },
      timezone: "Europe/Kyiv",
      columns,
      key: [at("count", text("7")), month("2026-02-01")],
    })
    expect(result).toEqual({
      settings: {
        ...settings(),
        period: { from: "2026-02-01", to: "2026-02-28" },
        filters: [{ where: { attribute: field("count"), op: "eq", value: 7 } }],
      },
    })
  })

  it("a new group goes under the rows; the order does not outlive a time group", () => {
    const item = { field: field("item") }
    const [part] = settings().parts
    const rows = (group: object) => [
      { ...part, rows: [{ groups: [{ field: field("count") }, group] }] },
    ]
    expect(reportGroupSettings(settings(), item, 0)).toEqual({
      settings: { ...settings(), parts: rows(item) },
    })
    // Решта частин лишається, якою була.
    const two = { ...settings(), parts: [part!, part!] }
    expect(reportGroupSettings(two, item, 1)).toEqual({
      settings: { ...two, parts: [part, ...rows(item)] },
    })
    const period = { field: field("period"), step: "month" as const }
    expect(reportGroupSettings(settings(), period, 0)).toEqual({
      settings: { ...settings(), order: undefined, parts: rows(period) },
    })
    expect(
      reportGroupSettings(settings(), { field: field("count") }, 0)
    ).toMatchObject({ refused: { code: "report.drill-group" } })
  })
})
