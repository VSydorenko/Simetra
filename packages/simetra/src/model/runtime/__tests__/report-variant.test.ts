import { describe, expect, it } from "vitest"
import type { CatalogEntryAttribute } from "../catalog"
import type { CatalogEntryReport } from "../catalog-report"
import { judgeDocumentBody } from "../document-bodies"
import { fittingReportChoice, type ReportVariantBody } from "../report-variant"
import { catalogEntryAttribute } from "./entries"
// Тіло, яке вже лежить у базах: новий вигляд форми мусить його читати.
import sample from "./samples/report-variant.1.json"
import sampleOfOwn from "./samples/report-variant.1.own.json"

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const [CLIENT, DAY, STORE, MANAGER] = [id(1), id(2), id(3), id(4)]
const [SUM, COUNT] = [id(5), id(6)]
const BODY = sample as ReportVariantBody
/** Своє в кожного поля й правила частини; старе тіло вище лишається, як було. */
const OWN = sampleOfOwn as ReportVariantBody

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
      ...{ gone: [], moved: new Map(), stuck: [], stuckAt: [] },
      isEmpty: false,
    })
  })

  it("is read whole with what its fields have of their own", () => {
    expect(judgeDocumentBody(sampleOfOwn)).toEqual({ ok: true })
    const { settings, ...rest } = read(undefined, undefined, OWN)
    // Текстом: налаштування рівняють текстом.
    expect(JSON.stringify(settings)).toBe(JSON.stringify(OWN.settings))
    expect(rest).toMatchObject({
      ...{ gone: [], moved: new Map(), stuck: [], isEmpty: false },
    })
  })

  it("keeps the stripes a person took off; an older body has no word of them", () => {
    const view = { ...BODY.look.view, stripes: false }
    const body = { ...sample, look: { ...BODY.look, view } }
    expect(BODY.look.view).not.toHaveProperty("stripes")
    expect(judgeDocumentBody(body)).toEqual({ ok: true })
    expect(
      read(undefined, undefined, { ...BODY, look: { ...BODY.look, view } }).look
        ?.view
    ).toEqual(view)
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

describe("a gone field of a row with several", () => {
  const child = { field: DAY }
  const own = { order: [{ by: MANAGER, direction: "asc" as const }] }
  const PAIR = {
    ...{ field: CLIENT, with: [{ field: STORE }, { field: MANAGER }] },
    rows: [child],
    ...own,
  }
  const readRows = (
    node: Part["rows"][number],
    gone: string[],
    report?: Report,
    columns = lacking(...gone)
  ) => {
    const got = read(report, columns, {
      ...BODY,
      settings: { ...BODY.settings, parts: [{ rows: [node] }], filters: [] },
    })
    expect(got.isEmpty).toBe(false)
    return { rows: got.settings.parts[0]!.rows, got }
  }

  // Мутації: зникле лишається; разом із ним зникає весь рядок; діти піднімаються.
  it.each<[string, string[], object]>([
    ["nothing", [], PAIR],
    ["one of the others", [STORE], { ...PAIR, with: [{ field: MANAGER }] }],
    [
      "the first: the next one takes its place with all it has",
      [CLIENT],
      { ...PAIR, field: STORE, with: [{ field: MANAGER }] },
    ],
    [
      "all but one: it stands alone",
      [CLIENT, STORE],
      { field: MANAGER, rows: [child], ...own },
    ],
    ["all of them: what is inside goes up", [CLIENT, STORE, MANAGER], child],
  ])("%s", (_, gone, row) => {
    const { rows, got } = readRows(PAIR, gone)
    expect(rows).toEqual([row])
    expect(new Set(got.gone)).toEqual(new Set(gone))
    expect(got.stuck).toEqual([])
  })

  it("the text of the settings keeps the order of the keys", () => {
    expect(JSON.stringify(readRows(PAIR, []).rows)).toBe(JSON.stringify([PAIR]))
  })

  it("a filter in force stops the report only when the first is gone, and keeps it", () => {
    const filters = [{ where: { attribute: MANAGER, op: "isNull" as const } }]
    const node = { ...PAIR, filters }
    const first = readRows(node, [CLIENT, STORE])
    expect(first.got.stuck).toEqual(filters)
    expect(first.rows).toEqual([{ ...node, with: [{ field: MANAGER }] }])
    const other = readRows(node, [STORE])
    expect(other.got.stuck).toEqual([])
    expect(other.rows).toEqual([{ ...node, with: [{ field: MANAGER }] }])
    // Відбір прибрано: далі — як без нього.
    const { filters: dropped, ...rest } = first.rows[0]!
    expect(dropped).toEqual(filters)
    expect(readRows(rest, [CLIENT, STORE]).rows).toEqual([
      { field: MANAGER, rows: [child], ...own },
    ])
  })

  it("a replaced one is taken with its new name, and once", () => {
    const AREA = id(8)
    const report = reportOf([
      ...FIELDS.filter(({ id: one }) => one !== STORE),
      { id: AREA, name: "area", replaces: [STORE] },
    ])
    const columns = new Map(lacking(STORE)).set(AREA, COLUMNS.get(STORE)!)
    const { rows, got } = readRows(PAIR, [], report, columns)
    expect(rows).toEqual([
      { ...PAIR, with: [{ field: AREA }, { field: MANAGER }] },
    ])
    expect([...got.moved]).toEqual([[STORE, AREA]])
    const twice = { field: AREA, with: [{ field: STORE }], rows: [child] }
    expect(readRows(twice, [], report, columns).rows).toEqual([
      { field: AREA, rows: [child] },
    ])
  })

  it("a field inside does not repeat any of them", () => {
    const inside = { field: MANAGER, rows: [child] }
    const node = { field: CLIENT, with: [{ field: STORE }], rows: [inside] }
    expect(readRows(node, []).rows).toEqual([node])
    const report = reportOf([
      { id: MANAGER, name: "manager", replaces: [STORE] },
      FIELDS[0]!,
      FIELDS[1]!,
    ])
    expect(readRows(node, [], report, lacking(STORE)).rows).toEqual([
      { field: CLIENT, with: [{ field: MANAGER }], rows: [child] },
    ])
  })
})

describe("what a gone field has of its own", () => {
  type Node = Part["rows"][number]
  const [PART] = OWN.settings.parts as [Part]
  const [ROOT] = PART.rows as [Node]
  const [INNER, CLIENTS] = ROOT.rows as [Node, Node]
  const [COLUMN] = PART.cols as [Node]
  /** Тіло з однією частиною: `rows` — її поля. */
  const withRows = (rows: Node[]): ReportVariantBody => ({
    ...OWN,
    settings: { ...OWN.settings, parts: [{ rows }] },
  })
  const without = <K extends keyof Node>(node: Node, ...keys: K[]) => {
    const own = { ...node }
    for (const key of keys) delete own[key]
    return own
  }

  // Мутації (Е6): відбір зникає з вузлом; діти піднялись, і звіт не спинився;
  // спиняє лише відбір за зниклим полем.
  it("a filter in force stops the report, whatever it names, and keeps the field", () => {
    const other = { where: { attribute: CLIENT, op: "isNull" as const } }
    const node = { ...ROOT, filters: [other] }
    const got = read(undefined, lacking(STORE), withRows([node]))
    expect(got.stuck).toEqual([other])
    const [kept] = got.settings.parts[0]!.rows
    expect(kept).toMatchObject({ field: STORE, rows: ROOT.rows })
    expect(got.stuck[0]).toBe(kept!.filters![0])
    expect([got.gone, got.isEmpty]).toEqual([[STORE], false])
    // Ще раз над уже прочитаним: сховище судить вибране щоразу наново.
    const again = fittingReportChoice(reportOf(), lacking(STORE), got)
    expect(again.stuck).toEqual([other])
    expect(again.settings).toEqual(got.settings)
  })

  it("without one the fields inside take its place, each with its own", () => {
    const node = without(ROOT, "filters")
    const got = read(undefined, lacking(STORE), withRows([node]))
    expect(got.settings.parts[0]!.rows).toEqual([INNER, CLIENTS])
    // Вимкнені відбори зниклого поля чисел не міняли: пішли разом із ним.
    expect([got.stuck, got.gone]).toEqual([[], [STORE]])
    const empty = { ...ROOT, filters: [] }
    expect(read(undefined, lacking(STORE), withRows([empty])).settings).toEqual(
      got.settings
    )
  })

  it("so in the columns", () => {
    const got = read(undefined, lacking(DAY), OWN)
    expect(got.stuck).toEqual(COLUMN.filters)
    expect(got.settings.parts[0]!.cols![0]).toMatchObject({ field: DAY })
  })

  // Мутація: своє в полі читають як є.
  // Мутація: порожній порядок лишається й вимикає порядок частини.
  it("an own order without a member left gives way to the one above, an empty one stays", () => {
    const own = [{ by: SUM, direction: "asc" as const }]
    const withOwn = (order: typeof own) => ({
      ...BODY,
      settings: {
        ...BODY.settings,
        parts: [{ rows: [{ field: CLIENT, order }], order }],
      },
    })
    const report = reportOf(FIELDS, [MEASURES[1]!])
    const { settings, gone } = read(report, COLUMNS, withOwn(own))
    expect(settings.parts).toEqual([{ rows: [{ field: CLIENT }] }])
    expect(gone).toContain(SUM)
    expect(read(report, COLUMNS, withOwn([])).settings.parts).toEqual([
      { rows: [{ field: CLIENT, order: [] }], order: [] },
    ])
  })

  it("a gone member leaves the order, the look and the switched off filters of a field", () => {
    const columns = lacking(MANAGER, DAY)
    const node = {
      ...without(ROOT, "rows", "filters"),
      order: [...ROOT.order!, { by: MANAGER, direction: "asc" as const }],
    }
    const { settings, gone, stuck } = read(
      reportOf(FIELDS, [MEASURES[1]!]),
      columns,
      {
        ...OWN,
        settings: {
          ...OWN.settings,
          parts: [{ rows: [node], format: PART.format! }],
        },
      }
    )
    expect(settings.parts).toEqual([
      {
        rows: [
          {
            field: STORE,
            order: [{ by: STORE, direction: "asc" }],
            off: [ROOT.off![0]],
            format: [ROOT.format![1]],
          },
        ],
        format: [],
      },
    ])
    expect(new Set(gone)).toEqual(new Set([SUM, MANAGER, DAY]))
    expect(stuck).toEqual([])
  })

  it("a filter of a field that does not hold stops the report in its place", () => {
    const { stuck, settings } = read(undefined, lacking(MANAGER), {
      ...withRows([without(ROOT, "rows")]),
    })
    expect(stuck).toEqual([ROOT.filters![0]])
    expect(settings.parts[0]!.rows).toEqual([
      { ...without(ROOT, "rows"), off: ROOT.off },
    ])
  })

  it("a replaced field and measure take all of it along", () => {
    const [NEW, AREA] = [id(7), id(8)]
    const report = reportOf(
      [
        ...FIELDS.filter(({ id: one }) => one !== STORE),
        { id: AREA, name: "area", replaces: [STORE] },
      ],
      [{ id: NEW, name: "sum", replaces: [SUM] }, MEASURES[1]!]
    )
    const columns = new Map(lacking(STORE)).set(AREA, COLUMNS.get(STORE)!)
    const { settings, stuck, gone } = read(report, columns, OWN)
    const moved = JSON.parse(
      JSON.stringify(OWN.settings).replaceAll(STORE, AREA).replaceAll(SUM, NEW)
    ) as unknown
    expect(settings).toEqual(moved)
    expect([stuck, gone]).toEqual([[], []])
  })

  // Мутація: повтор предка зникає разом зі своїм відбором.
  it("a field that repeats the one above after a replacement keeps its filter in sight", () => {
    const report = reportOf([
      { id: STORE, name: "store", replaces: [MANAGER] },
      ...FIELDS.slice(0, 2),
    ])
    const inner = { field: MANAGER, rows: [{ field: DAY }] }
    const rowsOf = (more: Partial<Node>) =>
      read(
        report,
        lacking(MANAGER),
        withRows([{ field: STORE, rows: [{ ...inner, ...more }] }])
      )
    const { filters } = COLUMN
    const held = rowsOf({ filters })
    expect([held.stuck, held.isEmpty]).toEqual([filters, false])
    expect(held.settings.parts[0]!.rows).toEqual([
      { field: STORE, rows: [{ ...inner, filters }] },
    ])
    expect(rowsOf({}).settings.parts[0]!.rows).toEqual([
      { field: STORE, rows: [{ field: DAY }] },
    ])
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
    expect(lost.settings.parts[0]).not.toHaveProperty("order")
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
