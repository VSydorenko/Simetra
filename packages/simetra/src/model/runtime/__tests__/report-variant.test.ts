import { describe, expect, it } from "vitest"
import type { CatalogEntryAttribute } from "../catalog"
import type { CatalogEntryReport } from "../catalog-report"
import { judgeDocumentBody } from "../document-bodies"
import { fittingReportChoice, type ReportVariantBody } from "../report-variant"
import { catalogEntryAttribute } from "./entries"
// Тіло, яке вже лежить у базах: новий вигляд форми мусить його читати.
import sample from "./samples/report-variant.1.json"

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const [CLIENT, DAY, STORE, MANAGER] = [id(1), id(2), id(3), id(4)]
const [SUM, COUNT] = [id(5), id(6)]
const BODY = sample as ReportVariantBody

type Part = ReportVariantBody["settings"]["parts"][number]
type Report = Pick<
  CatalogEntryReport,
  "sources" | "fields" | "measures" | "variants"
>
interface Element {
  id: string
  name: string
  replaces?: string[]
}
const field = (one: Element) => ({ ...one, from: [] })
const measure = (one: Element) => ({
  ...one,
  formula: { type: "number" as const, value: "1" },
})
const FIELDS = [
  { id: CLIENT, name: "client" },
  { id: DAY, name: "day" },
  { id: STORE, name: "store" },
  { id: MANAGER, name: "manager" },
]
const MEASURES = [
  { id: SUM, name: "sum" },
  { id: COUNT, name: "count" },
]
const reportOf = (
  fields: Element[] = FIELDS,
  measures: Element[] = MEASURES,
  variant = id(10)
): Report => ({
  sources: [{ id: id(20), name: "sales", register: id(21) }],
  fields: fields.map(field),
  measures: measures.map(measure),
  variants: [{ id: variant }] as Report["variants"],
})
const COLUMNS = new Map([
  [CLIENT, catalogEntryAttribute({ name: "client", type: "UUID" })],
  [DAY, catalogEntryAttribute({ name: "day", type: "Date" })],
  [STORE, catalogEntryAttribute({ name: "store", type: "String" })],
  [MANAGER, catalogEntryAttribute({ name: "manager", type: "String" })],
])
const [TREE, LIST] = BODY.settings.parts as [Part, Part]
const read = (
  report = reportOf(),
  columns: ReadonlyMap<string, CatalogEntryAttribute> = COLUMNS,
  body = BODY
) => fittingReportChoice(report, columns, body)
const lacking = (...gone: string[]) =>
  new Map([...COLUMNS].filter(([one]) => !gone.includes(one)))

describe("a saved body", () => {
  it("is read whole: the tree, the titles and what parts have of their own", () => {
    expect(judgeDocumentBody(sample)).toEqual({ ok: true })
    const { settings, off, look, ...rest } = read()
    expect({ settings, off, look }).toEqual({
      ...{ settings: BODY.settings, off: BODY.off, look: BODY.look },
    })
    expect(rest).toEqual({
      ...{ gone: [], moved: new Map(), stuck: [], isEmpty: false },
    })
  })

  it("of a newer format is told from a damaged one", () => {
    expect(judgeDocumentBody({ ...sample, format: 2 })).toMatchObject({
      reason: "format-unknown",
    })
    expect(
      judgeDocumentBody({ ...sample, settings: { variant: 1 } })
    ).toMatchObject({ reason: "body-shape" })
  })

  it("with the old blocks of groups is a damaged one", () => {
    const parts = [{ rows: [{ groups: [{ field: CLIENT }] }] }]
    const old = { ...sample, settings: { ...sample.settings, parts } }
    expect(judgeDocumentBody(old)).toMatchObject({ reason: "body-shape" })
  })
})

describe("what the report no longer has", () => {
  it("a measure falls away with its rule and its place in the order", () => {
    const { settings, look, gone, stuck, isEmpty } = read(
      reportOf(FIELDS, [MEASURES[1]!])
    )
    expect(settings.measures).toEqual([COUNT])
    expect(settings.order).toEqual([])
    expect(settings.parts).toEqual(BODY.settings.parts)
    expect(look!.format).toEqual([])
    expect([gone, stuck, isEmpty]).toEqual([[SUM], [], false])
  })

  it("the only field of the columns leaves a list, the only one of the rows — the total", () => {
    const { settings, off, look, gone, stuck } = read(undefined, lacking(STORE))
    expect(settings.parts[0]).toEqual({ title: "Clients", rows: TREE.rows })
    // Вимкнений відбір частини відпадає, як і такий самий усього звіту.
    expect(settings.parts[1]).toEqual({ ...LIST, rows: [], off: [] })
    // Вимкнений відбір звіту не зупиняє: чисел він не міняв.
    expect([off, stuck]).toEqual([[], []])
    expect(look!.screen).toEqual([DAY])
    expect(gone).toEqual([STORE])
  })

  // Мутації: разом із вузлом зникають діти; лишається `rows: []`.
  it("the fields inside a gone one take its place; without them a field is a leaf", () => {
    const rowsOf = (...gone: string[]) => {
      const { settings, isEmpty } = read(undefined, lacking(...gone))
      expect(isEmpty).toBe(false)
      return settings.parts[0]!.rows
    }
    expect(rowsOf(CLIENT)).toEqual([{ field: DAY }, { field: MANAGER }])
    expect(rowsOf(DAY)).toEqual([{ field: CLIENT, rows: [{ field: MANAGER }] }])
    expect(rowsOf(DAY, MANAGER)).toEqual([{ field: CLIENT }])
    expect(rowsOf(CLIENT, DAY, MANAGER)).toEqual([])
  })

  // Мутація: зупиняють лише спільні відбори.
  it("a filter in force of a part stops the report and stays in the part", () => {
    const { settings, stuck, gone } = read(undefined, lacking(MANAGER))
    expect(gone).toEqual([MANAGER])
    expect(stuck).toEqual(LIST.filters)
    expect(settings.parts[1]).toEqual(LIST)
    expect(stuck[0]).toBe(settings.parts[1]!.filters![0])
  })

  it("a filter in force stops the report and stays where it was", () => {
    const { settings, stuck, gone } = read(undefined, lacking(DAY))
    expect(gone).toEqual([DAY])
    expect(stuck).toEqual(BODY.settings.filters)
    expect(settings.filters).toEqual(BODY.settings.filters)
  })

  // Мутація: показник судять за колонками полів.
  it("a filter by a measure holds while the report has the measure", () => {
    const over = {
      where: { attribute: SUM, op: "gt" as const, value: "10" },
    }
    const body = {
      ...{ ...BODY, off: [over] },
      settings: { ...BODY.settings, filters: [over] },
    }
    expect(read(undefined, undefined, body)).toMatchObject({
      ...{ settings: { filters: [over] }, off: [over] },
      ...{ stuck: [], gone: [] },
    })
    const without = reportOf(FIELDS, [MEASURES[1]!])
    const { stuck, off, gone } = read(without, undefined, body)
    expect({ stuck, off }).toEqual({ stuck: [over], off: [] })
    expect(gone).toContain(SUM)
  })

  it("so does one whose field takes other values now", () => {
    const columns = new Map(COLUMNS).set(
      DAY,
      catalogEntryAttribute({ name: "day", type: "Integer" })
    )
    // Поле є, не підходить лише умова.
    expect(read(undefined, columns)).toMatchObject({
      ...{ stuck: [{}], gone: [] },
    })
  })

  it("without the last measure the choice is kept as it was", () => {
    const { settings, isEmpty } = read(reportOf(FIELDS, []))
    expect(isEmpty).toBe(true)
    expect(settings).toEqual(BODY.settings)
  })

  it("the variant it was made from does not matter", () => {
    const { settings, gone } = read(reportOf(FIELDS, MEASURES, id(11)))
    expect(settings).toEqual({ ...BODY.settings, variant: id(11) })
    expect(gone).toEqual([])
  })
})

describe("a replaced one", () => {
  const [NEW, DATE] = [id(7), id(8)]

  it("stands in every place of the old one, also over two replacements", () => {
    const { settings, look, moved, gone } = read(
      reportOf(FIELDS, [
        { id: NEW, name: "sum", replaces: [id(99), SUM] },
        MEASURES[1]!,
      ])
    )
    expect(settings.measures).toEqual([NEW, COUNT])
    expect(settings.order).toEqual([{ by: NEW, direction: "desc" }])
    expect(look!.format![0]!.when.attribute).toBe(NEW)
    expect([[...moved], gone]).toEqual([[[SUM, NEW]], []])
  })

  // Мутації: порядок чи відбори частини читають без заміни.
  it("stands in what a part has of its own, and a gone measure leaves its order", () => {
    const own = {
      rows: [],
      order: [{ by: SUM, direction: "asc" as const }],
      filters: [{ where: { attribute: SUM, op: "gt" as const, value: "1" } }],
    }
    const body = {
      ...BODY,
      settings: { ...BODY.settings, parts: [own] },
    }
    const moved = read(
      reportOf(FIELDS, [
        { id: NEW, name: "sum", replaces: [SUM] },
        MEASURES[1]!,
      ]),
      undefined,
      body
    )
    expect(moved.settings.parts).toEqual([
      {
        ...{ rows: [], order: [{ by: NEW, direction: "asc" }] },
        filters: [{ where: { ...own.filters[0]!.where, attribute: NEW } }],
      },
    ])
    expect([moved.stuck, moved.gone]).toEqual([[], []])
    const lost = read(reportOf(FIELDS, [MEASURES[1]!]), undefined, body)
    expect(lost.settings.parts[0]!.order).toEqual([])
    expect(lost.stuck).toEqual(own.filters)
  })

  it("stands once where both were", () => {
    const { settings, isEmpty } = read(
      reportOf(FIELDS, [{ ...MEASURES[1]!, replaces: [SUM] }])
    )
    expect([settings.measures, isEmpty]).toEqual([[COUNT], false])
  })

  it("a field takes the filter along; of another type it stops the report", () => {
    const report = reportOf([
      ...[FIELDS[0]!, FIELDS[2]!, FIELDS[3]!],
      { id: DATE, name: "day", replaces: [DAY] },
    ])
    const columnsOf = (type: "Date" | "Integer") =>
      new Map(lacking(DAY)).set(
        DATE,
        catalogEntryAttribute({ name: "day", type })
      )
    const good = read(report, columnsOf("Date"))
    expect(good.settings.filters![0]!.where).toMatchObject({ attribute: DATE })
    expect(good.settings.parts[0]!.rows[0]!.rows![0]).toEqual({ field: DATE })
    expect([good.stuck, good.gone]).toEqual([[], []])
    expect(read(report, columnsOf("Integer")).stuck).toHaveLength(1)
  })

  it("stands once on a path where it was above the old one, and the rest comes up", () => {
    const report = reportOf([
      { id: CLIENT, name: "client", replaces: [DAY] },
      ...FIELDS.slice(2),
    ])
    const body = {
      ...BODY,
      settings: {
        ...BODY.settings,
        parts: [
          {
            rows: [
              {
                field: CLIENT,
                rows: [{ field: DAY, rows: [{ field: STORE }] }],
              },
              { field: DAY },
            ],
          },
        ],
        filters: [],
      },
    }
    const { settings, isEmpty } = read(report, lacking(DAY), body)
    expect(isEmpty).toBe(false)
    expect(settings.parts[0]!.rows).toEqual([
      { field: CLIENT, rows: [{ field: STORE }] },
      { field: CLIENT },
    ])
  })

  it("an old id that lives on stays itself", () => {
    const { settings } = read(
      reportOf(FIELDS, [
        ...MEASURES,
        { id: NEW, name: "other", replaces: [SUM] },
      ])
    )
    expect(settings.measures).toEqual([SUM, COUNT])
  })
})
