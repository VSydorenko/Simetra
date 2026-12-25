import { describe, expect, it } from "vitest"
import type { z } from "zod"
import { reportResultSchema, reportSettingsSchema } from "../runtime/report"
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
      rows: [{ groups: [{ field: "warehouse" }, { field: "product" }] }],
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
    ["a variant with a total only", variant({ rows: [{ groups: [] }] })],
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
      "a path through a dimension",
      (r) => ({
        ...r,
        fields: [{ name: "category", from: { stock: ["product", "kind"] } }],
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
    [
      "no block of rows",
      variant({ rows: [] }),
      ["variants.0.rows report.rows-count"],
    ],
    [
      "two blocks of rows",
      variant({ rows: [{ groups: [] }, { groups: [] }] }),
      ["variants.0.rows report.rows-count"],
    ],
    [
      "too many groups",
      variant({ rows: [{ groups: names(5).map((field) => ({ field })) }] }),
      ["variants.0.rows report.limits"],
    ],
    [
      "a repeated group",
      variant({
        rows: [{ groups: [{ field: "product" }, { field: "product" }] }],
      }),
      ["variants.0.rows.0.groups.1.field report.duplicate"],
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
  rows: [{ groups: [{ field: id(3) }] }],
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
  ])("%s", (_, patch, expected) => {
    expect(refusals(reportSettingsSchema, { ...settings(), ...patch })).toEqual(
      expected
    )
  })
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
  columns: [{ id: "c0", measure: id(6), path: [] }],
  rows: [
    {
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
      {
        rows: [{ level: 0, key: [], cells: [{ value: "1", missing: "none" }] }],
      },
    ],
    [
      "a number as a cell value",
      { rows: [{ level: 0, key: [], cells: [{ value: 1 }] }] },
    ],
  ])("refuses %s", (_, patch) => {
    expect(
      reportResultSchema.safeParse({ ...result(), ...patch }).success
    ).toBe(false)
  })
})
