import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
  REPORT_FORM_VERSION,
  REPORT_STANDARD_FIELDS,
  reportHeldFields,
  reportStandardFieldOf,
  reportStandardPlaces,
  reportTreeFields,
  reportResultSchema,
  reportCrossings,
  reportKeyLevels,
  reportKeyParts,
  reportNodeFields,
  reportNodes,
  reportPlace,
  reportRequestSettings,
  reportRequestSettingsSchema,
  reportSettingsSchema,
  reportTimeNode,
  reportWritten,
  type ReportKeyValue,
  type ReportNode,
  type ReportPeriodStep,
} from "../runtime/report"
import {
  reportStartSettings,
  reportVariantSettings,
  type CatalogEntryReport,
} from "../runtime/catalog-report"
import { reportNamedRefs } from "../runtime/report-canonical"
import { reportComputedPlaces } from "../runtime/report-judge"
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
/** Поле з іншими в тому самому рядку. */
const pairOf = (field: string, ...beside: string[]) => ({
  ...{ field, with: groups(...beside) },
})
/** Поле з `n` сусідами в ньому. */
const wide = (n: number) => ({ field: "x", rows: groups(...names(n)) })

/** Поле й шість інших. */
const sevenOf = (field: string): [string, ...string[]] => [field, ...names(6)]

/** Усе своє, що поле має у файлі розробника. */
const ofField = (attribute: string) => ({
  order: [{ by: "closing", direction: "asc" }],
  filters: [{ where: { ...leaf, attribute } }],
  format: [{ when: { ...leaf, attribute }, style: "red" }],
})
/** 31 вузол: двічі разом — 63, межа — 64; ще один лист переходить її. */
const four = [{ where: { and: Array(30).fill(leaf) as object[] } }]
const two = [{ where: leaf }, { where: leaf }]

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
    [
      "own order, filters and look of a field, a look of a part",
      variant({
        parts: [
          {
            rows: [
              {
                ...{ field: "warehouse", order: [], filters: [] },
                rows: [{ field: "product", ...ofField("warehouse") }],
              },
            ],
            cols: [{ ...period("month"), ...ofField("product") }],
            format: ofField("product").format,
          },
        ],
      }),
    ],
    [
      "several fields in one row, the document first; its order by any of them",
      variant({
        parts: [
          {
            rows: [
              {
                ...pairOf("recorder", "warehouse"),
                rows: [{ ...pairOf("a", "b"), ...ofField("b") }],
              },
              // Сусідові повтор не завада, і сам він ширший чи вужчий.
              { ...leafOf("warehouse"), rows: [leafOf("a")] },
            ],
            cols: [pairOf("c", "d")],
          },
        ],
        order: [{ by: "warehouse", direction: "asc" }],
      }),
    ],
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
          "no other fields in the list of them",
          [{ rows: [pairOf("a")], cols: [pairOf("b")] }],
          [
            ".0.rows.0.with report.part-empty",
            ".0.cols.0.with report.part-empty",
          ],
        ],
        [
          "a period beside another field, in any place",
          [
            { rows: [{ ...pairOf("a", "b"), ...period("month") }] },
            { rows: [], cols: [pairOf("a", "b", "period")] },
            { rows: [{ ...leafOf("a"), with: [period("day")] }] },
          ],
          [
            ".1.cols.0.with.1.field report.pair-field",
            ".2.rows.0.with.0.field report.pair-field",
          ],
        ],
        [
          "a period first in a row of several fields",
          [{ rows: [{ ...pairOf("period", "b"), step: "month" }] }],
          ".0.rows.0.field report.pair-field",
        ],
        [
          "a document that is not the first",
          [{ rows: nested(leafOf("a"), pairOf("b", "recorder")) }],
          ".0.rows.0.rows.0.with.0.field report.pair-field",
        ],
        [
          "a field twice in a row, above it and in the columns",
          [
            { rows: [pairOf("a", "b", "a")] },
            { rows: nested(pairOf("a", "b"), pairOf("c", "b")) },
            { rows: nested(pairOf("a", "b"), leafOf("b")) },
            { rows: [pairOf("a", "b")], cols: [pairOf("c", "b")] },
          ],
          [
            ".0.rows.0.with.1.field report.duplicate",
            ".1.rows.0.rows.0.with.0.field report.duplicate",
            ".2.rows.0.rows.0.field report.duplicate",
            ".3.cols.0.with.0.field report.duplicate",
          ],
        ],
        [
          "more in a field of a row than the field itself",
          [{ rows: [{ field: "a", with: [{ field: "b", rows: [] }] }] }],
          ".0.rows.0.with.0",
        ],
        [
          "too many fields, those of one row together; the first extra is named",
          [
            {
              rows: [
                leafOf("x"),
                ...nested(pairOf("a", "b", "c"), pairOf(...sevenOf("d"))),
              ],
            },
          ],
          ".0.rows.1.rows.0.with.2.field report.limits",
        ],
        [
          "too many fields of rows and columns, those of one row together",
          [
            {
              rows: nested(leafOf("a"), pairOf("b", "c", "d")),
              cols: [pairOf("e", "f", "g")],
            },
          ],
          ".0.cols.0.with.1.field report.limits",
        ],
        [
          "switched off filters and a title of a field, measures too",
          [
            {
              rows: [
                { field: "a", off: [] },
                { field: "b", title: { en: "B" } },
              ],
              cols: [{ field: "c", rows: [{ field: "d", measures: ["m"] }] }],
            },
          ],
          [".0.rows.0", ".0.rows.1", ".0.cols.0.rows.0"],
        ],
        [
          "switched off filters of a part and a title in no language",
          [
            { ...list("a"), off: [] },
            { ...list("a"), title: "Sales" },
          ],
          [".0", ".1.title"],
        ],
        [
          "in a field: a period in a filter, a repeat in the order, a rule over a tree",
          [
            {
              rows: [
                {
                  field: "a",
                  filters: [{ where: { ...leaf, attribute: "period" } }],
                  order: ["b", "b"].map((by) => ({ by, direction: "asc" })),
                },
              ],
              cols: [
                { field: "c", format: [{ when: { not: leaf }, style: "red" }] },
              ],
            },
          ],
          [
            ".0.rows.0.order.1.by report.duplicate",
            ".0.rows.0.filters.0.where.attribute report.filter-period",
            ...["attribute", "op", undefined].map((one) =>
              [".0.cols.0.format.0.when", one].filter(Boolean).join(".")
            ),
          ],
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
    // Мутації: судять лише частину; лише рядки; лише листки; шлях — до частини.
    [
      "filters of fields too large with those above and across",
      variant({
        parts: [
          {
            rows: [
              {
                field: "a",
                filters: four,
                rows: [{ field: "b", filters: four }],
              },
              { field: "b" },
            ],
            cols: [{ field: "c", rows: [{ field: "d", filters: two }] }],
          },
          {
            rows: [{ field: "a", filters: four, rows: [{ field: "b" }] }],
            cols: [{ field: "c", filters: [...four, ...two] }],
          },
          {
            rows: [
              { field: "a", filters: four },
              { field: "b", filters: four },
            ],
          },
        ],
      }),
      [
        "variants.0.parts.0.cols.0.rows.0.filters condition.limits",
        "variants.0.parts.1.cols.0.filters condition.limits",
      ],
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
    7: "ecae4cd876c04c05ef57c9562f64d6a408028e4894abf09494ee46eecbbf7b3f",
    8: "4a81ab9f0dec08851800dbd57018b50a94308d9c320bcbd696353a75323ffdd2",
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

  // Мутації: зняте лише в частині; лише в корені дерева; лише в рядках.
  it("switched off filters and the look are kept in a part and in a field and do not go to a request", () => {
    const [filter] = settings().filters
    const own = { filters: [filter], order: settings().order }
    const only = {
      off: [filter],
      format: [{ when: filter!.where, style: "red" }],
    }
    const tree = (more: object) => ({
      ...settings(),
      parts: [
        {
          rows: [
            {
              ...{ field: id(3), ...own, ...more },
              rows: [{ field: id(4), ...own, ...more }],
            },
          ],
          cols: [{ field: id(2), ...more }],
          ...more,
        },
      ],
    })
    expect(refusals(reportSettingsSchema, tree(only))).toEqual([])
    expect(refusals(reportRequestSettingsSchema, tree(only))).not.toEqual([])
    const asked = reportSettingsSchema.parse(tree(only))
    expect(reportRequestSettings(asked)).toEqual(tree({}))
    // Копія, а не чистка: сформоване дерево тримає екран.
    expect(asked).toEqual(tree(only))
    expect(refusals(reportRequestSettingsSchema, tree({}))).toEqual([])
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
    ...{ measures: ["m"], filters: [shared], order: by("m"), format: [] },
    at: {
      ...{ filters: [["filters", 0]], format: [] },
      ...{ measures: ["measures"], order: ["order"] },
    },
  })
  expect(reportPlace(body, 1)).toEqual({
    ...{ measures: ["n"], filters: [shared, own], order: by("n"), format: [] },
    at: {
      format: [],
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

describe("reportPlace in a place of the tree", () => {
  /** Усе своє одного місця, названого `name`. */
  const own = (name: string) => ({
    ...{ filters: [`filter ${name}`], order: [`order ${name}`] },
    format: [`rule ${name}`],
  })
  const body = {
    ...{ measures: ["m"], ...own("shared") },
    parts: [
      { rows: [own("other")] },
      {
        ...own("part"),
        rows: [
          { rows: [{}] },
          {
            ...own("row"),
            rows: [{ filters: ["filter leaf"], rows: [own("deep")] }, {}],
          },
        ],
        cols: [{ ...own("col"), rows: [own("inner")] }],
      },
    ],
  }
  const at = (row?: number[], col?: number[]) => {
    const { filters, order, format } = reportPlace(body, 1, row, col)
    return [filters, order, format].map((list) =>
      list.map((one) => one.split(" ")[1])
    )
  }

  it.each<[string, number[] | undefined, number[] | undefined, string[][]]>([
    [
      "the part itself",
      undefined,
      undefined,
      [["shared", "part"], ["part"], ["shared", "part"]],
    ],
    [
      "a field with its own",
      [1],
      undefined,
      [["shared", "part", "row"], ["row"], ["shared", "part", "row"]],
    ],
    [
      "a field inside it: the filters reach it, the order and the rules do not",
      [1, 1],
      undefined,
      [["shared", "part", "row"], ["part"], ["shared", "part"]],
    ],
    [
      "the filters of every field on the way",
      [1, 0, 0],
      undefined,
      [
        ["shared", "part", "row", "leaf", "deep"],
        ["deep"],
        ["shared", "part", "deep"],
      ],
    ],
    [
      "a field beside it has nothing of it",
      [0, 0],
      undefined,
      [["shared", "part"], ["part"], ["shared", "part"]],
    ],
    [
      "columns alone",
      undefined,
      [0, 0],
      [
        ["shared", "part", "col", "inner"],
        ["inner"],
        ["shared", "part", "inner"],
      ],
    ],
    [
      "a row and a column: the order is of the row",
      [1],
      [0],
      [
        ["shared", "part", "row", "col"],
        ["row"],
        ["shared", "part", "row", "col"],
      ],
    ],
    [
      "a row without an order does not take that of the column",
      [1, 1],
      [0],
      [["shared", "part", "row", "col"], ["part"], ["shared", "part", "col"]],
    ],
  ])("%s", (_, row, col, expected) => {
    expect(at(row, col)).toEqual(expected)
  })

  it("every member leads to where the settings write it", () => {
    expect(reportPlace(body, 1, [1, 0, 0], [0]).at).toEqual({
      filters: [
        "filters.0",
        "parts.1.filters.0",
        "parts.1.rows.1.filters.0",
        "parts.1.rows.1.rows.0.filters.0",
        "parts.1.rows.1.rows.0.rows.0.filters.0",
        "parts.1.cols.0.filters.0",
      ].map(pathOf),
      measures: ["measures"],
      order: pathOf("parts.1.rows.1.rows.0.rows.0.order"),
      format: [
        "format.0",
        "parts.1.format.0",
        "parts.1.rows.1.rows.0.rows.0.format.0",
        "parts.1.cols.0.format.0",
      ].map(pathOf),
    })
  })

  it("an empty order of a field is its own too", () => {
    const parts = [{ order: ["part"], rows: [{ order: [] }] }]
    expect(reportPlace({ measures: [], parts }, 0, [0]).order).toEqual([])
  })

  it("everything written stands in the list of places, each once", () => {
    expect(
      reportWritten(body).map(({ at, order }) => [at.join("."), order?.[0]])
    ).toEqual([
      ["", "order shared"],
      ["parts.0", undefined],
      ["parts.0.rows.0", "order other"],
      ["parts.1", "order part"],
      ["parts.1.rows.0", undefined],
      ["parts.1.rows.0.rows.0", undefined],
      ["parts.1.rows.1", "order row"],
      ["parts.1.rows.1.rows.0", undefined],
      ["parts.1.rows.1.rows.0.rows.0", "order deep"],
      ["parts.1.rows.1.rows.1", undefined],
      ["parts.1.cols.0", "order col"],
      ["parts.1.cols.0.rows.0", "order inner"],
    ])
  })
})

const pathOf = (text: string) =>
  text.split(".").map((one) => (/^\d+$/.test(one) ? Number(one) : one))

describe("reportTimeNode", () => {
  const [time, document] = [`${id(1)}#period`, `${id(1)}#recorder`]
  const month = { field: time, step: "month" as const }
  const by = (name: string, direction: "asc" | "desc" = "desc") => ({
    ...{ by: name, direction },
  })
  const isMeasure = (ref: string) => ref === id(6)

  it.each([
    ["under an order by a measure", month, [by(id(6))], [by(time, "asc")]],
    [
      "the direction the order gives it",
      month,
      [by(id(6), "asc"), by(time)],
      [by(time)],
    ],
    [
      "a document, whatever of the period",
      { field: document },
      [by(time), by(id(6))],
      [by(document, "asc")],
    ],
    ["under an order by fields", month, [by(id(3)), by(time)], undefined],
    ["without an order", month, [], undefined],
    ["any other field", { field: id(3) }, [by(id(6))], undefined],
  ])("%s", (_, node, order, own) => {
    expect(reportTimeNode(node, order, isMeasure)).toEqual(
      own === undefined ? node : { ...node, order: own }
    )
  })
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

it("a node with several fields gives a key as many values, and one level", () => {
  const pair = { field: "b", with: [{ field: "c" }, { field: "d" }] }
  expect(reportNodeFields(pair)).toEqual([
    { field: "b", at: ["field"] },
    { field: "c", at: ["with", 0, "field"] },
    { field: "d", at: ["with", 1, "field"] },
  ])
  const inside = [{ field: "e" }]
  const value = (text: string): ReportKeyValue => ({
    type: "value",
    value: text,
  })
  const levels = (nodes: ReportNode[], node: number[], values: string[]) =>
    reportKeyLevels(reportKeyParts(nodes, node, values.map(value))).map(
      (level) =>
        level.map(({ field, value }) => [
          field,
          value.type === "value" && value.value,
        ])
    )
  const wide = [
    ["b", "1"],
    ["c", "2"],
    ["d", "3"],
  ]
  // Сусіди різної ширини під одним полем, у двох порядках.
  for (const at of [0, 1]) {
    const siblings = [
      { ...pair, rows: inside },
      { field: "x", rows: inside },
    ]
    if (at === 1) siblings.reverse()
    const tree = [{ field: "a", rows: siblings }]
    expect(levels(tree, [0, at, 0], ["0", "1", "2", "3", "4"])).toEqual([
      [["a", "0"]],
      wide,
      [["e", "4"]],
    ])
    expect(levels(tree, [0, 1 - at, 0], ["0", "1", "4"])).toEqual([
      [["a", "0"]],
      [["x", "1"]],
      [["e", "4"]],
    ])
  }
})

// Мутація на всіх: обхід бере лише `field`.
describe("a field that stands only among the others of a row", () => {
  const [one, two] = [`${id(1)}#recorder`, id(4)]
  const parts = [
    { rows: [leafOf(id(3))] },
    {
      rows: nested(leafOf(id(3)), pairOf(id(5), two!)),
      cols: [pairOf(id(6), id(7), one!)],
    },
  ]
  const body = { measures: [id(9)], parts }
  const [inRows, inCols] = [
    "parts.1.rows.0.rows.0.with.0.field",
    "parts.1.cols.0.with.1.field",
  ]
  const at = (places: readonly { path: readonly PropertyKey[] }[]) =>
    places.map(({ path }) => path.join("."))

  it("is a field of the tree at its own place", () => {
    const found = reportTreeFields(parts)
    expect(found.map(({ field }) => field)).toEqual(
      [3, 3, 5, 4, 6, 7].map(id).concat(one!)
    )
    expect(at(found.filter(({ field }) => [one, two].includes(field)))).toEqual(
      [inRows, inCols]
    )
  })

  it("is named to whoever asks for the document and for the values of code", () => {
    expect(at(reportStandardPlaces(body, reportStandardFieldOf))).toEqual([
      inCols,
    ])
    expect(at(reportComputedPlaces(body, (ref) => ref === two))).toEqual([
      inRows,
    ])
    expect(reportNamedRefs(body).has(two!)).toBe(true)
  })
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
