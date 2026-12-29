import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  reportCellSettings,
  reportDrillSettings,
  reportFields,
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
  columns = reportFields(report, register, catalog.objects)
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
      parts: [{ rows: [] }],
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
    expect(resolved.parts[0]!.where).toMatchObject(condition)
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
      parts: [{ document: { label: "sale", id: ID } }],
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

describe("a key with several values of one row", () => {
  /** Товар і його одиниця: шлях другого йде далі за першим. */
  const [UNIT, SEEN] = [() => pathOf("itemSku"), () => field("count")]
  const pathOf = (name: string) => {
    const root = catalog.registers!.flatMap((one) =>
      one.id === report().sources[0]!.register ? one.fields : []
    )
    const item = catalog.objects.find((one) => one.name === "Item")!
    const own = item.attributes.find((one) => one.name === name)!
    return `${root.find((one) => one.name === "item")!.id!}/${own.id!}`
  }
  const ref: ReportKeyValue = {
    ...{ type: "ref", id: ID, presentation: "Tea" },
    ref: { kind: "Catalog", name: "Item" },
  }
  const keyOf = (fields: string[], ...values: ReportKeyValue[]) =>
    fields.map((one, i) => ({ field: one, beside: fields, value: values[i]! }))
  const whereOf = (key: ReportKeyPart[]) => {
    const result = drill(key, {}, { field: field("company") })
    return "code" in result
      ? result
      : result.filters!.map(
          ({ where }) => (where as { attribute: string }).attribute
        )
  }

  // Мутації: умова за кожним полем; залежність судять за першим місцем.
  it("only the independent ones become filters, in any order", () => {
    const item = field("item")
    expect(whereOf(keyOf([item, UNIT()], ref, text("pcs")))).toEqual([item])
    expect(whereOf(keyOf([UNIT(), item], text("pcs"), ref))).toEqual([item])
    expect(whereOf(keyOf([item, SEEN()], ref, text("7")))).toEqual([
      ...[item, SEEN()],
    ])
  })

  it("a dependent one the reader may not see does not take the drill down away", () => {
    const item = field("item")
    const closed: ReportKeyValue = { type: "noAccess" }
    expect(whereOf(keyOf([item, UNIT()], ref, closed))).toEqual([item])
    expect(whereOf(keyOf([item, SEEN()], ref, closed))).toMatchObject({
      ...{ code: "report.drill-no-access", field: SEEN() },
    })
  })

  it("the same fields one inside another are filters both", () => {
    const item = field("item")
    const key = keyOf([item, UNIT()], ref, text("pcs")).map(
      ({ field: one, value }) => ({ field: one, value })
    )
    expect(whereOf(key)).toEqual([item, UNIT()])
  })

  it("the dependent one alone is a filter by itself", () => {
    const [, unit] = keyOf([field("item"), UNIT()], ref, text("pcs"))
    expect(whereOf([unit!])).toEqual([UNIT()])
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
          rows: [{ field: field("count") }],
          measures: [measure("closing")],
        },
      ],
      filters: [{ where }],
      order: order(),
    })
    expect(result).toEqual({
      variant: report().variants[0]!.id,
      period: { from: "2026-01-15", to: "2026-05-10" },
      parts: [{ rows: [{ field: field("item") }] }],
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

  // Мутації: береться лише спільне; свій порядок частини губиться; відбір
  // частини за показником іде далі.
  it("the filters, the measures and the order of the part become those of the report", () => {
    const over = (attribute: string) => ({
      where: { attribute, op: "gt" as const, value: 1 },
    })
    const shared = over(field("count"))
    const own = {
      where: { attribute: field("active"), op: "eq" as const, value: true },
    }
    const parts = [
      { rows: [], filters: [{ where: { not: shared.where } }] },
      {
        rows: [{ field: field("company") }],
        filters: [over(measure("closing")), own],
        order: order(),
        measures: [measure("growth")],
      },
    ]
    const result = drill(
      [at("count", text("7"))],
      {
        ...{ parts, filters: [shared] },
        order: [{ by: measure("closing"), direction: "asc" }],
      },
      undefined,
      1
    )
    expect(result).toEqual({
      variant: report().variants[0]!.id,
      period: { from: "2026-01-15", to: "2026-05-10" },
      parts: [{ rows: [{ field: field("item") }] }],
      measures: [measure("growth")],
      filters: [
        shared,
        own,
        { where: { attribute: field("count"), op: "eq", value: 7 } },
      ],
      order: order(),
    })
    expect(prepared(result)).not.toHaveProperty("error")
  })

  // Мутація: завжди перша частина.
  it("takes the measures of the part of the cell", () => {
    const of = (...measures: string[]) => ({
      rows: [],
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

  // Мутації: порядок стирають; поле часу лишають під порядком за показником.
  it("a drill by the period or the document keeps the order and gives the field its own", () => {
    const by = (group: ReportDrill["group"], change = {}) =>
      drill([], { order: order(), ...change }, group)
    const period = { field: field("period"), step: "month" as const }
    for (const group of [period, { field: field("recorder") }]) {
      const own = [{ by: group.field, direction: "asc" }]
      expect(by(group)).toMatchObject({
        parts: [{ rows: [{ ...group, order: own }] }],
        order: order(),
      })
      expect(prepared(by(group))).toMatchObject({
        parts: [{ rows: { nodes: [{ groups: [group], order: own }] } }],
      })
      const fields = by(group, { order: own })
      expect(fields).toMatchObject({ parts: [{ rows: [group] }], order: own })
      expect(prepared(fields)).toMatchObject({
        parts: [{ rows: { chains: [{ levels: [[group]] }] } }],
      })
    }
    const item = { field: field("item") }
    expect(by(item)).toMatchObject({ parts: [{ rows: [item] }] })
  })

  // Мутації: відбори полів рядка чи колонки губляться; береться порядок поля (Е5);
  // відбори поля стоять у вузлі нового звіту.
  it("the filters of the fields of the cell stand in the new report, their order does not", () => {
    const by = (attribute: string, value: unknown = 1) => ({
      where: { attribute, op: "gt" as const, value },
    })
    const inside = {
      field: field("item"),
      filters: [by(measure("closing"), "0"), by(field("count"), 3)],
    }
    const document = { type: "Document.Sale", id: ID }
    const rows = [
      { field: field("item"), filters: [by(field("count"), 9)] },
      {
        ...{ field: field("company"), filters: [by(field("count"), 2)] },
        order: [{ by: measure("growth"), direction: "asc" as const }],
        off: [by(field("count"), 8)],
        rows: [inside],
      },
    ]
    const where = {
      attribute: field("recorder"),
      op: "eq" as const,
      value: document,
    }
    const cols = [{ field: field("active"), filters: [{ where }] }]
    const format = [
      { when: by(measure("opening")).where, style: "red" as const },
    ]
    const change = {
      parts: [{ rows, cols, format, filters: [by(field("count"), 1)] }],
      order: order(),
    }
    const settingsAt = (row?: number[], col?: number[]) =>
      reportDrillSettings({
        ...placeOf([], change),
        ...{ group: { field: field("item") }, part: 0 },
        ...{ ...(row && { row }), ...(col && { col }) },
      })
    const [part, outer] = [by(field("count"), 1), by(field("count"), 2)]
    const [own, ofColumn] = [by(field("count"), 3), { where }]
    for (const [row, col, filters] of [
      [undefined, undefined, [part]],
      [[1], undefined, [part, outer]],
      [[1, 0], undefined, [part, outer, own]],
      [[1, 0], [0], [part, outer, own, ofColumn]],
      [undefined, [0], [part, ofColumn]],
    ] as const)
      expect(settingsAt(row && [...row], col && [...col])).toMatchObject({
        settings: {
          ...{ filters, order: order() },
          parts: [{ rows: [{ field: field("item") }], format }],
        },
      })
    expect(settingsAt([1, 0], [0])).toHaveProperty("settings.parts.0", {
      ...{ rows: [{ field: field("item") }], format },
    })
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
        rows: [{ field: field("count") }],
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

  // Мутації: поле стає в кожну гілку; стає першим; береться корінь.
  it("a new field goes inside the named one, after those it has; other parts stay", () => {
    const [item, active] = [
      { field: field("item") },
      { field: field("active") },
    ]
    const [first, second] = [field("count"), field("company")]
    const part = { rows: [{ field: first, rows: [active] }, { field: second }] }
    const two = { ...settings(), parts: [part, part] }
    const rowsOf = (node: number[], group: ReportDrill["group"] = item) => {
      const place = { part: 1, node }
      const result = reportGroupSettings(two, group, place, report().measures)
      if ("refused" in result) return result.refused.code
      expect(result.settings).toEqual({
        ...two,
        parts: [part, { rows: expect.anything() as unknown }],
      })
      return result.settings.parts[1]!.rows
    }
    expect(rowsOf([0])).toEqual([
      { field: first, rows: [active, item] },
      { field: second },
    ])
    expect(rowsOf([1])).toEqual([part.rows[0], { field: second, rows: [item] }])
    expect(rowsOf([0, 0])).toEqual([
      { field: first, rows: [{ ...active, rows: [item] }] },
      { field: second },
    ])
    expect(rowsOf([])).toEqual([...part.rows, item])
    expect(rowsOf([0], { field: first })).toBe("report.drill-group")
    // Сусідня гілка того самого поля не забороняє.
    expect(rowsOf([1], { field: first })).toHaveLength(2)
  })

  // Мутації: стирається спільний порядок чи порядок частини; береться порядок
  // поля вище — він не діє на рядки всередині.
  it("a time field takes an order of its own, and every other order stays", () => {
    const period = { field: field("period"), step: "month" as const }
    const time = (direction: "asc" | "desc") => ({
      ...{ ...period, order: [{ by: period.field, direction }] },
    })
    const [part] = settings().parts
    const rowsUnder = (change: Partial<ReportSettings>, node = [0]) => {
      const before = { ...settings(), ...change }
      const result = reportGroupSettings(
        ...([before, period, { part: 0, node }] as const),
        report().measures
      )
      if ("refused" in result) throw new Error(result.refused.message)
      const { rows } = result.settings.parts[0]!
      expect(result.settings).toEqual({
        ...before,
        parts: [{ ...before.parts[0], rows }],
      })
      return node.length === 0 ? rows.at(-1) : rows[0]!.rows!.at(-1)
    }
    expect(rowsUnder({})).toEqual(time("asc"))
    expect(rowsUnder({}, [])).toEqual(time("asc"))
    const own = [
      ...settings().order!,
      { by: period.field, direction: "desc" as const },
    ]
    expect(rowsUnder({ parts: [{ ...part!, order: own }] })).toEqual(
      time("desc")
    )
    // Порядок частини за полем часу не заважає, хоч спільний — за показником.
    const byField = [{ by: field("count"), direction: "asc" as const }]
    expect(rowsUnder({ parts: [{ ...part!, order: byField }] })).toEqual(period)
    const above = { ...part!.rows[0]!, order: settings().order }
    expect(rowsUnder({ order: byField, parts: [{ rows: [above] }] })).toEqual(
      period
    )
  })

  it("a cell is refused when its condition with the filters of a part is over the limits", () => {
    const leaf = { attribute: field("count"), op: "isNull" as const }
    const wide = { and: Array.from({ length: 62 }, () => leaf) }
    const cell = (filters: ReportSettings["filters"]) =>
      reportCellSettings(
        placeOf([at("count", text("7"))], {
          parts: [{ rows: [] }, { rows: [], filters }],
        })
      )
    expect(cell([{ where: { and: wide.and.slice(1) } }])).toHaveProperty(
      "settings"
    )
    expect(cell([{ where: wide }])).toMatchObject({
      refused: { code: "report.drill-limits" },
    })
    const rows = [{ field: field("item"), filters: [{ where: wide }] }]
    expect(
      reportCellSettings(
        placeOf([at("count", text("7"))], { parts: [{ rows }] })
      )
    ).toMatchObject({ refused: { code: "report.drill-limits" } })
  })
})
