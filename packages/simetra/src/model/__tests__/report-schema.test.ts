import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
  REPORT_FORM_VERSION,
  REPORT_STANDARD_FIELDS,
  reportHeldFields,
  reportResultSchema,
  reportSettingsSchema,
} from "../runtime/report"
import { periodColumn, recorderColumns } from "../kinds/standard"
import { reportSchema } from "../schemas/report"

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
      parts: [
        { rows: [{ groups: [{ field: "warehouse" }, { field: "product" }] }] },
      ],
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
  rows: [{ groups: groups(...fields) }],
})
const period = (step: string) => ({ field: "period", step })

const nested = (depth: number): object =>
  depth === 1 ? leaf : { not: nested(depth - 1) }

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
    [
      "a variant with a total only",
      variant({ parts: [{ rows: [{ groups: [] }] }] }),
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
      "a path of three names",
      (r) => ({
        ...r,
        fields: [
          { name: "category", from: { stock: ["product", "kind", "name"] } },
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
        ["the old form", { rows: [{ groups: [] }] }, ""],
        ["no block of rows", [{ rows: [] }], ".0.rows report.part-empty"],
        [
          "5 blocks of rows",
          [{ rows: Array(5).fill({ groups: [] }) }],
          ".0.rows report.limits",
        ],
        [
          "an empty list of columns",
          [{ ...list("product"), cols: [] }],
          ".0.cols report.part-empty",
        ],
        [
          "5 blocks of columns",
          [
            {
              rows: [{ groups: [] }],
              cols: Array(5).fill({ groups: groups("product") }),
            },
          ],
          ".0.cols report.limits",
        ],
        [
          "a block of columns without groups",
          [{ ...list("product"), cols: [{ groups: [] }] }],
          ".0.cols.0.groups report.part-empty",
        ],
        [
          "too many groups of a block",
          [list(...names(5))],
          ".0.rows.0.groups report.limits",
        ],
        [
          "a repeated group",
          [list("product", "product")],
          ".0.rows.0.groups.1.field report.duplicate",
        ],
        [
          "too many groups of a block of rows with one of the blocks of columns",
          [
            {
              rows: [{ groups: groups("a", "b", "c") }],
              cols: [{ groups: groups("d") }, { groups: groups("d", "e") }],
            },
          ],
          ".0.cols.1.groups report.limits",
        ],
        [
          "a group in rows and in columns",
          [{ ...list("product"), cols: [{ groups: groups("product") }] }],
          ".0.cols.0.groups.0.field report.duplicate",
        ],
        [
          "a period without a step",
          [list("period")],
          ".0.rows.0.groups.0.step report.period-step",
        ],
        [
          "a step of another field",
          [{ rows: [{ groups: [{ field: "product", step: "month" }] }] }],
          ".0.rows.0.groups.0.step report.period-step",
        ],
        [
          "the same step of the period twice",
          [{ rows: [{ groups: [period("month"), period("month")] }] }],
          ".0.rows.0.groups.1.field report.duplicate",
        ],
        [
          "a part without measures of its own list",
          [{ ...list("product"), measures: [] }],
          ".0.measures report.variant-empty",
        ],
      ] as [string, unknown, string][]
    ).map(([name, parts, at]): [string, Change, string[]] => [
      name,
      variant({ parts }),
      [`variants.0.parts${at}`],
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
      variant({ filters: [{ where: nested(9) }] }),
      ["variants.0.filters condition.limits"],
    ],
    [
      "filters too large together",
      variant({
        filters: [{ where: nested(8) }, { where: nested(1) }],
      }),
      ["variants.0.filters condition.limits"],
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
  parts: [{ rows: [{ groups: [{ field: id(3) }] }] }],
  measures: [id(6)],
  filters: [{ where: { attribute: id(3), op: "eq", value: id(9) } }],
  order: [{ by: id(6), direction: "asc" }],
})

describe("reportSettingsSchema", () => {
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
              { groups: [{ field: `${id(1)}#period`, step: "day" }] },
              { groups: [{ field: `${id(1)}#recorder` }] },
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
    expect(refusals(reportSettingsSchema, { ...settings(), ...patch })).toEqual(
      expected
    )
  })
})

const part = () => ({
  columns: [
    {
      id: "c0",
      block: 0,
      measure: id(6),
      path: [
        {
          field: `${id(1)}#period`,
          step: "month",
          value: { type: "value", value: "2026-01-01" },
        },
      ],
    },
  ],
  rows: [
    {
      block: 0,
      level: 1,
      key: [
        {
          field: id(3),
          value: { type: "ref", ref: null, id: id(9), presentation: null },
        },
      ],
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
    ["a row that does not name its block", inPart({ block: undefined })],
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
  }
  const form = [reportSettingsSchema, reportResultSchema].map((schema) =>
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
  const block = { groups: [{ field: id(3) }] }
  const many = <T>(n: number, item: T): T[] => Array(n).fill(item) as T[]
  const wide = { rows: many(300, block), cols: many(300, block) }
  const long = { rows: [{ groups: many(300, block.groups[0]) }], cols: [block] }
  const refused = (parts: object[]) =>
    refusals(reportSettingsSchema, { ...settings(), parts })
  expect(refused([wide])).toEqual([
    "parts.0.rows report.limits",
    "parts.0.cols report.limits",
  ])
  expect(refused([long])).toEqual(["parts.0.rows.0.groups report.limits"])
  expect(refused(many(300, { rows: [block], cols: [block] }))).toEqual([
    "parts report.limits",
  ])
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
