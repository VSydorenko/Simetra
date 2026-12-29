import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
  REPORT_FORM_VERSION,
  REPORT_STANDARD_FIELDS,
  reportHeldFields,
  reportResultSchema,
  reportCrossings,
  reportKeyParts,
  reportNodes,
  reportPlace,
  reportRequestSettings,
  reportRequestSettingsSchema,
  reportSettingsSchema,
  type ReportKeyValue,
  type ReportPeriodStep,
} from "../runtime/report"
import {
  reportStartSettings,
  reportVariantSettings,
  type CatalogEntryReport,
} from "../runtime/catalog-report"
import { periodColumn, recorderColumns } from "../kinds/standard"
import { reportSchema } from "../schemas/report"
import { nested } from "./report-tree"

const id = (n: number) =>
  `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`

/** Приклад спеки звітів §5.1 із справжніми UUID. */
const example = () => ({
  id: id(1),
  kind: "Report",
  name: "StockFlow",
  kindLabel: "stock_flow",
  scope: "org",
  title: { en: "Stock flow" },
  sources: [
    {
      id: id(2),
      name: "stock",
      object: { kind: "AccumulationRegister", name: "Stock" },
    },
  ],
  fields: [
    { id: id(3), name: "warehouse", from: { stock: "warehouse" } },
    { id: id(4), name: "product", from: { stock: "product" } },
  ],
  measures: [
    {
      id: id(5),
      name: "opening",
      source: "stock",
      resource: "qty",
      value: "opening",
    },
    {
      id: id(6),
      name: "closing",
      source: "stock",
      resource: "qty",
      value: "closing",
      onlyBy: ["product"],
    },
    {
      id: id(7),
      name: "growth",
      formula: "(closing - opening) / opening",
      scale: 4,
    },
  ],
  variants: [
    {
      id: id(8),
      name: "main",
      period: { named: "thisMonth" },
      parts: [{ rows: [{ field: "warehouse", rows: [{ field: "product" }] }] }],
      measures: ["opening", "closing", "growth"],
      filters: [{ where: { attribute: "warehouse", op: "eq", value: id(9) } }],
      order: [{ by: "closing", direction: "desc" }],
    },
  ],
})

/** Відмови як `<шлях> <код правила>`; без коду — `<шлях>`. */
function refusals(schema: z.ZodType, value: unknown): string[] {
  const parsed = schema.safeParse(value)
  if (parsed.success) return []
  return parsed.error.issues.map((issue) => {
    const rule =
      issue.code === "custom" ? (issue.params?.rule as string) : undefined
    return [issue.path.join("."), rule].filter(Boolean).join(" ")
  })
}

type Example = ReturnType<typeof example>
type Change = (report: Example) => object

const variant =
  (patch: object): Change =>
  (report) => ({
    ...report,
    variants: [{ ...report.variants[0], ...patch }],
  })

const names = (count: number) =>
  Array.from({ length: count }, (_, i) => `m${i}`)

const leaf = { attribute: "warehouse", op: "eq", value: "x" }

const groups = (...fields: string[]) => fields.map((field) => ({ field }))
const list = (...fields: string[]) => ({
  rows: nested(...groups(...fields)),
})
const period = (step: ReportPeriodStep) => ({ field: "period", step })
const leafOf = (field: string) => ({ field })
/** Поле з `n` сусідами в ньому. */
const wide = (n: number) => ({ field: "x", rows: groups(...names(n)) })

const deep = (depth: number): object =>
  depth === 1 ? leaf : { not: deep(depth - 1) }
const nested8 = deep(8)

describe("reportSchema", () => {
  it("accepts the example of the spec", () => {
    expect(refusals(reportSchema, example())).toEqual([])
  })

  it.each<[string, Change]>([
    [
      "description and captions of elements",
      (r) => ({
        ...r,
        description: { en: "d" },
        fields: [
          { ...r.fields[0], title: { en: "t" }, description: { en: "d" } },
        ],
        measures: r.measures.map((m) => ({ ...m, title: { en: "t" } })),
      }),
    ],
    [
      "a range with an open bound",
      variant({ period: { from: "2026-01-01", to: null } }),
    ],
    ["a variant with a total only", variant({ parts: [{ rows: [] }] })],
  ])("accepts %s", (_, change) => {
    expect(refusals(reportSchema, change(example()))).toEqual([])
  })

  it.each<[string, Change, string[]]>([
    ["a physical name", (r) => ({ ...r, physicalName: "stock_flow" }), [""]],
    ["a PG schema", (r) => ({ ...r, schema: "app" }), [""]],
    [
      "no source",
      (r) => ({ ...r, sources: [] }),
      ["sources report.source-count"],
    ],
    [
      "two sources",
      (r) => ({ ...r, sources: [r.sources[0], r.sources[0]] }),
      ["sources report.source-count"],
    ],
    [
      "a title of a source",
      (r) => ({ ...r, sources: [{ ...r.sources[0], title: { en: "s" } }] }),
      ["sources.0"],
    ],
    [
      "a path of seven names",
      (r) => ({
        ...r,
        fields: [
          { name: "category", from: { stock: Array(7).fill("parent") } },
        ],
      }),
      ["fields.0.from.stock report.path-length"],
    ],
    [
      "a measure of both forms",
      (r) => ({ ...r, measures: [{ ...r.measures[0], formula: "closing" }] }),
      ["measures.0"],
    ],
    [
      "no variant",
      (r) => ({ ...r, variants: [] }),
      ["variants report.variant-empty"],
    ],
    [
      "a variant without measures",
      variant({ measures: [] }),
      ["variants.0.measures report.variant-empty"],
    ],
    ...(
      [
        ["no part", [], " report.part-empty"],
        ["5 parts", Array(5).fill(list("product")), " report.limits"],
        ["the old form", { rows: [] }, ""],
        [
          "the old blocks",
          [{ rows: [{ groups: [{ field: "product" }] }] }],
          [".0.rows.0.field", ".0.rows.0"],
        ],
        [
          "5 leaves of rows, also inside one field",
          [{ rows: Array(5).fill(leafOf("a")) }, { rows: [wide(5)] }],
          [".0.rows report.limits", ".1.rows report.limits"],
        ],
        [
          "an empty list of columns",
          [{ ...list("product"), cols: [] }],
          ".0.cols report.part-empty",
        ],
        [
          "5 leaves of columns",
          [{ rows: [], cols: Array(5).fill(leafOf("product")) }],
          ".0.cols report.limits",
        ],
        [
          "an empty list inside a field, in rows and in columns",
          [
            {
              rows: [{ field: "a", rows: [{ field: "b", rows: [] }] }],
              cols: [{ field: "c", rows: [] }],
            },
          ],
          [
            ".0.rows.0.rows.0.rows report.part-empty",
            ".0.cols.0.rows report.part-empty",
          ],
        ],
        [
          "too many fields one inside another",
          [list(...names(7))],
          `.0.rows${".0.rows".repeat(6)}.0.field report.limits`,
        ],
        [
          "too many fields of rows and columns together, in one of the branches",
          [
            {
              rows: [leafOf("x"), ...nested(...groups("a", "b", "c", "f"))],
              cols: [leafOf("d"), ...nested(...groups("d", "e", "g"))],
            },
          ],
          ".0.cols.1.rows.0.rows.0.field report.limits",
        ],
        [
          "17 crossings, 16 of them in one part",
          [{ rows: [wide(4)], cols: Array(4).fill(leafOf("y")) }, { rows: [] }],
          ".1 report.crossings",
        ],
        [
          "17 crossings of three parts, one of them the total alone",
          [
            { rows: [], cols: groups("d", "e", "f", "g") },
            { rows: groups("a", "b", "c", "f"), cols: groups("d", "e", "g") },
            { rows: [] },
          ],
          ".2 report.crossings",
        ],
        [
          "a field inside itself, also not at once",
          [list("product", "product"), list("product", "a", "product")],
          [
            ".0.rows.0.rows.0.field report.duplicate",
            ".1.rows.0.rows.0.rows.0.field report.duplicate",
          ],
        ],
        [
          "a field in rows and in columns",
          [
            {
              rows: [{ field: "a", rows: groups("b", "product") }],
              cols: nested(...groups("c", "product")),
            },
          ],
          ".0.cols.0.rows.0.field report.duplicate",
        ],
        [
          "a period without a step",
          [list("a", "period")],
          ".0.rows.0.rows.0.step report.period-step",
        ],
        [
          "a step of another field",
          [{ rows: [{ field: "product", step: "month" }] }],
          ".0.rows.0.step report.period-step",
        ],
        [
          "the same step of the period twice",
          [{ rows: nested(period("month"), period("month")) }],
          ".0.rows.0.rows.0.field report.duplicate",
        ],
        [
          "its own order, filters, switched off ones and look of a field",
          [
            {
              rows: [
                { field: "a", order: [] },
                { field: "b", filters: [] },
                { field: "c", off: [] },
                { field: "d", format: [] },
              ],
            },
          ],
          [0, 1, 2, 3].map((n) => `.0.rows.${n}`),
        ],
        [
          "a look of a part, its switched off filters and a title in no language",
          [
            { ...list("a"), format: [] },
            { ...list("a"), off: [] },
            { ...list("a"), title: "Sales" },
          ],
          [".0", ".1", ".2.title"],
        ],
        [
          "a filter by the period, a repeated member of the order of a part",
          [
            {
              ...list("a"),
              filters: [{ where: { ...leaf, attribute: "period" } }],
              order: [
                { by: "a", direction: "asc" },
                { by: "a", direction: "desc" },
              ],
            },
          ],
          [
            ".0.order.1.by report.duplicate",
            ".0.filters.0.where.attribute report.filter-period",
          ],
        ],
        [
          "a part without measures of its own list",
          [{ ...list("product"), measures: [] }],
          ".0.measures report.variant-empty",
        ],
      ] as [string, unknown, string | string[]][]
    ).map(([name, parts, at]): [string, Change, string[]] => [
      name,
      variant({ parts }),
      [at].flat().map((one) => `variants.0.parts${one}`),
    ]),
    [
      "a period in a filter",
      variant({
        filters: [{ where: { not: { ...leaf, attribute: "period" } } }],
      }),
      ["variants.0.filters.0.where.not.attribute report.filter-period"],
    ],
    [
      "a period among the quick settings",
      variant({ screen: ["product", "period"] }),
      ["variants.0.screen.1 report.filter-period"],
    ],
    [
      "two filters on a field of the quick settings",
      variant({
        screen: ["warehouse"],
        filters: [{ where: leaf }, { where: leaf }],
      }),
      ["variants.0.filters.1.where.attribute report.duplicate"],
    ],
    [
      "a rule of look over a tree",
      variant({ format: [{ when: { not: leaf }, style: "red" }] }),
      [
        "variants.0.format.0.when.attribute",
        "variants.0.format.0.when.op",
        "variants.0.format.0.when",
      ],
    ],
    [
      "a look of its own invention",
      variant({ view: { palette: "pink" } }),
      ["variants.0.view.palette"],
    ],
    [
      "a place of the quick settings of its own invention",
      (r) => ({ ...r, quickSettings: "left" }),
      ["quickSettings"],
    ],
    [
      "too many measures",
      variant({ measures: names(17) }),
      ["variants.0.measures report.limits"],
    ],
    [
      "a repeated measure",
      variant({ measures: ["closing", "closing"] }),
      ["variants.0.measures.1 report.duplicate"],
    ],
    [
      "too many order members",
      variant({
        order: names(5).map((by) => ({ by, direction: "asc" })),
      }),
      ["variants.0.order report.limits"],
    ],
    [
      "a repeated order member",
      variant({
        order: [
          { by: "closing", direction: "asc" },
          { by: "closing", direction: "desc" },
        ],
      }),
      ["variants.0.order.1.by report.duplicate"],
    ],
    [
      "a leaf with a value its operator does not take",
      variant({
        filters: [{ where: { attribute: "product", op: "isNull", value: 1 } }],
      }),
      ["variants.0.filters.0.where.value condition.value-invalid"],
    ],
    [
      "a tree too deep",
      variant({ filters: [{ where: deep(9) }] }),
      ["variants.0.filters condition.limits"],
    ],
    [
      "filters too large together",
      variant({
        filters: [{ where: deep(8) }, { where: deep(1) }],
      }),
      ["variants.0.filters condition.limits"],
    ],
    [
      "filters of a part too large with the shared ones",
      variant({
        filters: [{ where: nested8 }],
        parts: [
          { rows: [], filters: [] },
          { rows: [], filters: [{ where: leaf }] },
        ],
      }),
      ["variants.0.parts.1.filters condition.limits"],
    ],
    [
      "a named period that does not exist",
      variant({ period: { named: "lastWeek" } }),
      ["variants.0.period"],
    ],
    [
      "a range without one bound",
      variant({ period: { from: "2026-01-01" } }),
      ["variants.0.period"],
    ],
  ])("refuses %s", (_, change, expected) => {
    expect(refusals(reportSchema, change(example()))).toEqual(expected)
  })
})

const settings = () => ({
  variant: id(8),
  period: { from: "2026-01-01", to: "2026-01-31" },
  parts: [{ rows: [{ field: id(3) }] }],
  measures: [id(6)],
  filters: [{ where: { attribute: id(3), op: "eq", value: id(9) } }],
  order: [{ by: id(6), direction: "asc" }],
})

describe("reportRequestSettingsSchema", () => {
  it.each<[string, object, string[]]>([
    ["ids everywhere", {}, []],
    ["no base variant", { variant: undefined }, ["variant"]],
    ["a name instead of an id", { measures: ["closing"] }, ["measures.0"]],
    ["a name of its own", { name: "main" }, [""]],
    [
      "the same limits as a variant",
      { measures: [] },
      ["measures report.variant-empty"],
    ],
    ["the look of a variant", { view: { palette: "blue" } }, [""]],
    [
      "the standard fields by their ids, and a repeated filter",
      {
        parts: [
          {
            rows: [
              { field: `${id(1)}#period`, step: "day" },
              { field: `${id(1)}#recorder` },
            ],
          },
        ],
        filters: [settings().filters[0], settings().filters[0]],
      },
      [],
    ],
    [
      "an id of another standard element",
      { order: [{ by: `${id(1)}#version`, direction: "asc" }] },
      ["order.0.by"],
    ],
    [
      "a period in a filter",
      {
        filters: [{ where: { attribute: `${id(1)}#period`, op: "isNull" } }],
      },
      ["filters.0.where.attribute report.filter-period"],
    ],
  ])("%s", (_, patch, expected) => {
    expect(
      refusals(reportRequestSettingsSchema, { ...settings(), ...patch })
    ).toEqual(expected)
  })
})

const part = () => ({
  columns: [
    {
      id: "c0",
      node: [0],
      measure: id(6),
      path: [{ type: "value", value: "2026-01-01" }],
    },
  ],
  rows: [
    {
      node: [0],
      key: [{ type: "ref", ref: null, id: id(9), presentation: null }],
      cells: [{ value: "1.5" }, { missing: "notApplicable" }],
    },
  ],
})

const result = () => ({
  applied: {
    report: id(1),
    readHash: "hash",
    settings: settings(),
    period: { from: "2026-01-01T00:00:00Z", to: null },
    scopes: [{ source: id(2), ids: [id(10)] }],
    formedAt: "2026-02-01T00:00:00Z",
  },
  parts: [part()],
})

const inPart = (row: object) => ({
  parts: [{ ...part(), rows: [{ ...part().rows[0], ...row }] }],
})

describe("reportResultSchema", () => {
  it("accepts a result of the spec shape", () => {
    expect(refusals(reportResultSchema, result())).toEqual([])
  })

  it.each<[string, object]>([
    [
      "a variant beside the settings",
      { applied: { ...result().applied, variant: id(8) } },
    ],
    [
      "a narrowed source without a scope",
      {
        applied: {
          ...result().applied,
          scopes: [{ source: id(2), ids: [] }],
        },
      },
    ],
    [
      "a cell of both forms",
      inPart({ cells: [{ value: "1", missing: "none" }] }),
    ],
    ["a number as a cell value", inPart({ cells: [{ value: 1 }] })],
    ["a row that does not name its node", inPart({ node: undefined })],
    [
      "a key that names its field",
      inPart({ key: [{ field: id(3), value: { type: "empty" } }] }),
    ],
  ])("refuses %s", (_, patch) => {
    expect(
      reportResultSchema.safeParse({ ...result(), ...patch }).success
    ).toBe(false)
  })
})

// Стара вкладка дізнається про нову форму лише з `readHash`, а форму в ньому
// каже стала. Форма змінилась несумісно — підніміть сталу й додайте рядок.
// Новий необов'язковий ключ сумісний лише в налаштуваннях: там досить замінити
// відбиток. У результаті — ні: вкладка розбирає відповідь суворою схемою.
it("a change of the form of settings or result asks for the version", () => {
  const FORMS: Record<number, string> = {
    1: "39ee80737a902c8b3216db42542860c77d92e38383c9245b943e015041b69d61",
    2: "d830b57d25dc35d8d6452f077a1b75bd659560c5011655d42d514e607635839c",
    3: "91dbcc8556bbb4c83f77ebe35b6196d04d6ee648bd1425f691c4e0fafb20dc71",
    4: "422a684af1d3427c9b3fb65ec260d998ac5415456613ded607938e05272a7162",
    5: "89307e96544cdbfd0ae9c8d0fd4a18c0d77d2231957135458602b6d3a8d9ba34",
    // Змінилась форма поля в каталозі, а не налаштувань і результату.
    6: "89307e96544cdbfd0ae9c8d0fd4a18c0d77d2231957135458602b6d3a8d9ba34",
  }
  const form = [reportRequestSettingsSchema, reportResultSchema].map((schema) =>
    z.toJSONSchema(schema, { io: "input", unrepresentable: "any" })
  )
  expect(createHash("sha256").update(JSON.stringify(form)).digest("hex")).toBe(
    FORMS[REPORT_FORM_VERSION]
  )
})

it("the standard fields are the columns a register has", () => {
  const columns = [periodColumn(), ...recorderColumns()].map(
    (column) => column.logicalName
  )
  expect(columns).toEqual(expect.arrayContaining([...REPORT_STANDARD_FIELDS]))
})

// Форму запиту судять до сесії й прав: понад межу робота не сміє рости з
// перетинами, бо пам'ять сервера скінчилась би раніше за відмову.
it("lists over the limits are refused without the work of their crossings", () => {
  const field = { field: id(3) }
  const many = <T>(n: number, item: T): T[] => Array(n).fill(item) as T[]
  const refused = (parts: object[]) =>
    refusals(reportRequestSettingsSchema, { ...settings(), parts })
  expect(refused([{ rows: many(300, field), cols: many(300, field) }])).toEqual(
    ["parts.0.rows report.limits", "parts.0.cols report.limits"]
  )
  expect(refused(many(300, { rows: [field], cols: [field] }))).toEqual([
    "parts report.limits",
  ])
})

// Мутація: межу судить уже розібране дерево — розбір скінчився б стеком.
it.each(["rows", "cols"])(
  "a tree of 10,000 levels in %s is refused in words",
  (side) => {
    let rows: object[] = [{ field: id(3) }]
    for (let n = 1; n < 10_000; n++) rows = [{ field: id(3), rows }]
    const parts = [{ rows: [], [side]: rows }]
    const at = `parts.0.${side}${".0.rows".repeat(6)}.0.field report.limits`
    for (const schema of [reportRequestSettingsSchema, reportSettingsSchema])
      expect(refusals(schema, { ...settings(), parts })).toEqual([at])
  }
)

// Мутації: найбільша частина замість суми; без колонок — нуль.
it("the crossings are the sum over the parts, and a tree without fields counts as one", () => {
  const some = (n: number) => groups(...names(n))
  const parts = [
    { rows: some(3) },
    { rows: [], cols: [] },
    { rows: [wide(4)], cols: some(3) },
  ]
  expect(parts.map((one) => reportCrossings([one]))).toEqual([3, 1, 12])
  expect(reportCrossings(parts)).toBe(16)
  expect(reportCrossings([])).toBe(0)
  const written = parts.map(({ rows }, p) => ({
    rows,
    ...(p === 2 ? { cols: some(3).map(() => leafOf("y")) } : {}),
  }))
  expect(
    refusals(reportSchema, variant({ parts: written })(example()))
  ).toEqual([])
})

describe("what only the client reads", () => {
  const kept = () => ({
    ...settings(),
    parts: [
      { ...settings().parts[0]!, title: "Sales", off: settings().filters },
    ],
  })

  it("a title and switched off filters of a part are kept and do not go to a request", () => {
    expect(refusals(reportSettingsSchema, kept())).toEqual([])
    expect(refusals(reportRequestSettingsSchema, kept())).toEqual(["parts.0"])
    const request = reportRequestSettings(reportSettingsSchema.parse(kept()))
    expect(request).toEqual(settings())
    expect(refusals(reportRequestSettingsSchema, request)).toEqual([])
    const long = [{ ...kept().parts[0], title: "x".repeat(201) }]
    expect(
      refusals(reportSettingsSchema, { ...settings(), parts: long })
    ).toEqual(["parts.0.title"])
  })

  it("a title of the developer goes with its part in all languages, and not to a request", () => {
    const title = { uk: "Дохід", en: "Income" }
    const { variant, ...body } = settings()
    const declared = {
      ...{ id: variant, name: "main", ...body },
      parts: [{ ...body.parts[0]!, title }],
    } as unknown as CatalogEntryReport["variants"][number]
    const start = reportStartSettings(declared)
    expect(start.parts[0]!.title).toEqual(title)
    expect(reportSettingsSchema.parse(start)).toEqual(start)
    expect(reportVariantSettings(declared)).toEqual(settings())
    const none = [{ ...start.parts[0], title: {} }]
    expect(refusals(reportSettingsSchema, { ...start, parts: none })).toEqual([
      "parts.0.title",
    ])
  })
})

it("own measures and order of a part stand instead of the shared ones, its filters are added", () => {
  const [shared, own] = ["a", "b"].map((attribute) => ({
    where: { attribute },
  }))
  const by = (name: string) => [{ by: name }]
  const body = {
    ...{ measures: ["m"], filters: [shared!], order: by("m") },
    parts: [
      {},
      { measures: ["n"], filters: [own!], order: by("n") },
      { order: [] },
    ],
  }
  expect(reportPlace(body, 0)).toEqual({
    ...{ measures: ["m"], filters: [shared], order: by("m") },
    at: {
      filters: [["filters", 0]],
      ...{ measures: ["measures"], order: ["order"] },
    },
  })
  expect(reportPlace(body, 1)).toEqual({
    ...{ measures: ["n"], filters: [shared, own], order: by("n") },
    at: {
      filters: [
        ["filters", 0],
        ["parts", 1, "filters", 0],
      ],
      measures: ["parts", 1, "measures"],
      order: ["parts", 1, "order"],
    },
  })
  // Порожній порядок — теж свій.
  expect(reportPlace(body, 2).order).toEqual([])
})

it("a node is found by its place, and a key gets the fields of the way to it", () => {
  const tree = [
    { field: "a", rows: [{ field: "b" }, period("month")] },
    { field: "c" },
  ]
  expect(reportNodes(tree).map(({ node, isLeaf }) => [node, isLeaf])).toEqual([
    [[0], false],
    [[0, 0], true],
    [[0, 1], true],
    [[1], true],
  ])
  const [one, two]: ReportKeyValue[] = [
    { type: "empty" },
    { type: "value", value: "2026-01-01" },
  ]
  expect(reportKeyParts(tree, [0, 1], [one!, two!])).toEqual([
    { field: "a", value: one },
    { field: "period", step: "month", value: two },
  ])
  expect(reportKeyParts(tree, [], [])).toEqual([])
})

describe("reportHeldFields", () => {
  const eq = { attribute: "a", op: "eq", value: "1" }
  const one = { attribute: "b", op: "in", value: ["1"] }
  it.each<[string, object[], string[]]>([
    [
      "eq, isNull and in with one value",
      [eq, one, { attribute: "c", op: "isNull" }],
      ["a", "b", "c"],
    ],
    ["an and inside an and", [{ and: [{ and: [eq] }, one] }], ["a", "b"]],
    ["in with two values", [{ ...one, value: ["1", "2"] }], []],
    ["ne", [{ ...eq, op: "ne" }], []],
    ["or, also inside an and", [{ and: [{ or: [eq, one] }] }], []],
    ["not", [{ not: { and: [eq] } }], []],
  ])("%s", (_, trees, held) => {
    expect([...reportHeldFields(trees.map((where) => ({ where })))]).toEqual(
      held
    )
  })
})
