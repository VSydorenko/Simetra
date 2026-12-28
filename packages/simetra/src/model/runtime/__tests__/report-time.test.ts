import { describe, expect, it } from "vitest"
import {
  finestPeriodStep,
  refusedReportSettings,
  reportDocumentFilter,
  reportRecorderAvailable,
  reportStandardFieldNamed,
  type ReportPeriodStep,
} from "simetra/model"

// Документ у налаштуваннях звіту: один суддя для файлу й запиту (спека звітів
// §5.4). Налаштування тут — за іменами, як у файлі.

const A = "00000000-0000-4000-8000-0000000000aa"
const B = "00000000-0000-4000-8000-0000000000bb"
const document = (id = A, type = "Document.Sale") => ({ type, id })
const is = (value: unknown = document()) => ({
  attribute: "recorder",
  op: "eq",
  value,
})
const item = { attribute: "item", op: "eq", value: "1" }
const filters = (...trees: unknown[]) => trees.map((where) => ({ where }))

const over = (attribute: string) => ({ attribute, op: "gt", value: "0" })

const measures: Record<string, { value?: string; of?: string[] }> = {
  opening: { value: "opening" },
  closing: { value: "closing" },
  receipt: { value: "receipt" },
  growth: { of: ["share"] },
  share: { of: ["receipt", "closing"] },
}
const refused = (
  change: Partial<Parameters<typeof refusedReportSettings>[0]>,
  available = true
) =>
  refusedReportSettings(
    { parts: [{ rows: [{ groups: [] }] }], measures: ["receipt"], ...change },
    reportStandardFieldNamed,
    available,
    {
      isMeasure: (name) => Object.hasOwn(measures, name),
      componentsOf: (name) => measures[name]?.of ?? [],
      valueOf: (name) => measures[name]?.value,
    }
  ).map(({ path, refusal }) => `${path.join(".")} ${refusal}`)

describe("refusedReportSettings: a balance and a filter by recorder", () => {
  const BALANCE = "report-recorder-balance"
  const rows = [{ groups: [] }]
  const byDate = filters({ attribute: "recorder", op: "isNull" })

  it.each<[string, object, boolean]>([
    ["turnovers alone", {}, false],
    ["an opening balance", { measures: ["opening"] }, true],
    ["a closing balance", { measures: ["closing"] }, true],
    ["a component of a component", { measures: ["growth"] }, true],
    [
      "own measures of a part",
      { parts: [{ rows, measures: ["closing"] }] },
      true,
    ],
    [
      "own measures of a part instead of a shared balance",
      { measures: ["closing"], parts: [{ rows, measures: ["receipt"] }] },
      false,
    ],
    [
      "a measure that only orders",
      { order: [{ by: "closing", direction: "asc" }] },
      true,
    ],
    [
      "a measure that only filters",
      { filters: [...byDate, { where: { not: over("closing") } }] },
      true,
    ],
    [
      "a filter by a measure without a balance",
      { filters: [...byDate, { where: over("receipt") }] },
      false,
    ],
    [
      "a field in the order",
      { order: [{ by: "item", direction: "asc" }] },
      false,
    ],
  ])("%s", (_, change, needs) => {
    expect(refused({ filters: byDate, ...change })).toEqual(
      needs ? [`filters.0.where.attribute ${BALANCE}`] : []
    )
  })

  it.each<[string, unknown[], string[]]>([
    ["one document", [is()], []],
    ["one document inside and", [{ and: [item, { and: [is()] }] }], []],
    [
      "the same document twice, in another case",
      [is(), { and: [is(document(A.toUpperCase()))] }],
      [],
    ],
    ["no filter by recorder", [{ or: [item, item] }], []],
    ["two documents", [is(), is(document(B))], ["1.where.attribute"]],
    [
      "one id of two kinds",
      [is(), is(document(A, "Document.Receipt"))],
      ["1.where.attribute"],
    ],
    ["or", [{ or: [is(), item] }], ["0.where.or.0.attribute"]],
    ["not", [{ and: [item, { not: is() }] }], ["0.where.and.1.not.attribute"]],
    [
      "in with one document",
      [{ attribute: "recorder", op: "in", value: [document()] }],
      ["0.where.attribute"],
    ],
    ["ne", [{ ...is(), op: "ne" }], ["0.where.attribute"]],
    // Значення іншого типу судить тип поля, а не цей суддя.
    ["a value that is not a document", [is("x")], []],
  ])("%s", (_, trees, paths) => {
    expect(
      refused({ measures: ["closing"], filters: filters(...trees) })
    ).toEqual(paths.map((path) => `filters.${path} ${BALANCE}`))
  })
})

describe("refusedReportSettings: a balance by periods of rows across blocks of columns", () => {
  const block = (...of: string[]) => ({
    groups: of.map((field) =>
      field === "period" ? { field, step: "month" } : { field }
    ),
  })
  const part = (rows: string[], ...cols: string[]) => ({
    rows: [block(), block(...rows)],
    cols: cols.map((field) => block(field)),
  })
  const balance = { measures: ["growth"] }

  it.each<[string, object, boolean, string[]]>([
    [
      "a period in rows",
      { ...balance, parts: [part([]), part(["item", "period"], "a", "b")] },
      true,
      ["parts.1.cols.1"],
    ],
    [
      "without a document in the catalog",
      { ...balance, parts: [part(["period"], "a", "b")] },
      false,
      ["parts.0.cols.1"],
    ],
    [
      "a balance that only orders",
      {
        parts: [part(["period"], "a", "b")],
        order: [{ by: "closing", direction: "asc" }],
      },
      true,
      ["parts.0.cols.1"],
    ],
    ["turnovers", { parts: [part(["period"], "a", "b")] }, true, []],
    [
      "turnovers beside a balance of another part",
      {
        parts: [
          part(["period"], "a", "b"),
          { rows: [block()], measures: ["closing"] },
        ],
      },
      true,
      [],
    ],
    [
      "one block of columns",
      { ...balance, parts: [part(["period"], "a")] },
      true,
      [],
    ],
    [
      "a period in columns",
      { ...balance, parts: [part(["item"], "period", "b")] },
      true,
      [],
    ],
    [
      "a document in rows",
      { ...balance, parts: [part(["recorder"], "a", "b")] },
      true,
      [],
    ],
  ])("%s", (_, change, available, paths) => {
    expect(refused(change, available)).toEqual(
      paths.map((path) => `${path} report-blocks-balance`)
    )
  })
})

it("a filter names either fields or measures: the whole tree is judged, each filter alone", () => {
  const mixed = "report-filter-mixed"
  expect(refused({ filters: filters(item, over("receipt")) })).toEqual([])
  expect(
    refused({
      filters: filters(
        { and: [item, over("receipt")] },
        over("receipt"),
        { or: [over("receipt"), { not: item }] },
        { and: [is(), { or: [over("closing")] }] }
      ),
    })
  ).toEqual([0, 2, 3].map((i) => `filters.${i}.where ${mixed}`))
})

describe("refusedReportSettings: recorder that is not available", () => {
  const named = {
    parts: [
      {
        rows: [
          { groups: [{ field: "period", step: "day" }, { field: "recorder" }] },
        ],
        cols: [{ groups: [{ field: "recorder" }] }],
      },
    ],
    filters: filters(item, { not: is() }),
    order: [{ by: "recorder", direction: "asc" }],
    screen: ["item", "recorder"],
    format: [{ when: is(), style: "red" }],
  }

  it("refuses every place that names it", () => {
    expect(refused(named, false)).toEqual(
      [
        "parts.0.rows.0.groups.1.field",
        "parts.0.cols.0.groups.0.field",
        "filters.1.where.not.attribute",
        "order.0.by",
        "screen.1",
        "format.0.when.attribute",
      ].map((path) => `${path} report-recorder-unavailable`)
    )
    expect(refused(named)).toEqual([])
    expect(refused({ filters: filters(item) }, false)).toEqual([])
  })

  it("is available only when the catalog has every target", () => {
    const pair = (...names: string[]) => ({
      pair: {
        typeColumn: "recorder_type",
        targets: names.map((name) => ({
          object: { kind: "Document" as const, name },
          label: name,
        })),
      },
    })
    const inCatalog = ({ name }: { name: string }) => name === "Sale"
    expect(reportRecorderAvailable(pair("Sale"), inCatalog)).toBe(true)
    expect(reportRecorderAvailable(pair("Sale", "Old"), inCatalog)).toBe(false)
    expect(reportRecorderAvailable(pair(), inCatalog)).toBe(false)
    expect(reportRecorderAvailable({}, inCatalog)).toBe(false)
  })
})

describe("reportDocumentFilter", () => {
  const split = (...trees: unknown[]) =>
    reportDocumentFilter(filters(...trees), reportStandardFieldNamed)

  it("takes the document out and leaves the rest", () => {
    expect(
      split(
        { and: [is(document(A.toUpperCase())), { and: [is()] }, item] },
        is(),
        item
      )
    ).toEqual({
      document: document(),
      rest: [{ and: [item] }, item],
      loose: [],
    })
    expect(split({ and: [is()] })).toEqual({
      document: document(),
      rest: [],
      loose: [],
    })
  })

  it("leaves the filters as they are without one document", () => {
    const trees = [is(), { or: [is(), item] }]
    expect(split(...trees)).toEqual({
      rest: trees,
      loose: [["filters", 1, "where", "or", 0, "attribute"]],
    })
    expect(split(item)).toEqual({ rest: [item], loose: [] })
  })
})

it.each<[ReportPeriodStep[], ReportPeriodStep | undefined]>([
  [["year", "month"], "month"],
  [["quarter", "year"], "quarter"],
  [["month", "day"], "day"],
  [[], undefined],
])("the finest step of %j", (steps, finest) => {
  expect(finestPeriodStep([{}, ...steps.map((step) => ({ step }))])).toBe(
    finest
  )
})
