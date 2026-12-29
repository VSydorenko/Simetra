import { describe, expect, it } from "vitest"
import {
  finestPeriodStep,
  refusedReportSettings,
  reportDocumentFilter,
  reportRecorderAvailable,
  reportStandardFieldNamed,
  type Filter,
  type ReportNode,
  type ReportPeriodStep,
} from "simetra/model"
import { nested } from "../../__tests__/report-tree"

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
    { parts: [{ rows: [] }], measures: ["receipt"], ...change },
    reportStandardFieldNamed,
    available,
    {
      isMeasure: (name) => Object.hasOwn(measures, name),
      componentsOf: (name) => measures[name]?.of ?? [],
      valueOf: (name) => measures[name]?.value,
      isComputed: (name) => name.startsWith("computed"),
    }
  ).map(({ path, refusal }) => `${path.join(".")} ${refusal}`)

describe("refusedReportSettings: a balance and a filter by recorder", () => {
  const BALANCE = "report-recorder-balance"
  const rows: ReportNode[] = []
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

describe("refusedReportSettings: a balance by periods of rows across branches of columns", () => {
  const block = (...of: string[]) =>
    nested(
      ...of.map((field) =>
        field === "period" ? { field, step: "month" as const } : { field }
      )
    )
  const part = (rows: string[], ...cols: string[]) => ({
    rows: block(...rows),
    cols: cols.flatMap((field) => block(field)),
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
          { rows: block(), measures: ["closing"] },
        ],
      },
      true,
      [],
    ],
    [
      "two branches inside one field of columns",
      {
        ...balance,
        parts: [
          {
            rows: [{ field: "item", rows: block("period") }],
            cols: [{ field: "a", rows: [...block("b"), ...block("c")] }],
          },
        ],
      },
      true,
      ["parts.0.cols.0.rows.1"],
    ],
    [
      "one branch of columns",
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

// Мутація: суддя бачить лише спільні відбори й порядок.
describe("refusedReportSettings: what a part has of its own", () => {
  const BALANCE = "report-recorder-balance"
  const by = (name: string) => [{ by: name, direction: "asc" as const }]

  it("a filter of a part is judged with the shared ones, at its own place", () => {
    const parts = [
      { rows: [] },
      { rows: [], filters: filters(is(document(B))), measures: ["closing"] },
    ]
    expect(refused({ filters: filters(is()), parts })).toEqual([
      `parts.1.filters.0.where.attribute ${BALANCE}`,
    ])
    // Обороти кількох документів відмови не мають: залишку в частині немає.
    expect(
      refused({
        filters: filters(is()),
        parts: parts.map((part) => ({ ...part, measures: ["receipt"] })),
      })
    ).toEqual([])
    const mixed = filters({ and: [item, over("receipt")] })
    expect(refused({ parts: [{ rows: [], filters: mixed }] })).toEqual([
      "parts.0.filters.0.where report-filter-mixed",
    ])
  })

  it("a shared filter that several parts refuse is named once", () => {
    const parts = [{ rows: [] }, { rows: [] }]
    const loose = filters({ not: is() })
    expect(refused({ filters: loose, parts, measures: ["closing"] })).toEqual([
      `filters.0.where.not.attribute ${BALANCE}`,
    ])
  })

  it("an order of a part adds a balance to it alone, and frees it from the shared one", () => {
    const loose = filters({ not: is() })
    const part = { rows: [], filters: loose }
    expect(refused({ parts: [{ ...part, order: by("closing") }] })).toEqual([
      `parts.0.filters.0.where.not.attribute ${BALANCE}`,
    ])
    expect(
      refused({ order: by("closing"), parts: [{ ...part, order: [] }] })
    ).toEqual([])
  })

  it("every place of a part that names an absent document", () => {
    const parts = [
      {
        rows: [],
        filters: filters(is()),
        order: by("recorder"),
      },
    ]
    expect(refused({ parts }, false)).toEqual(
      ["filters.0.where.attribute", "order.0.by"].map(
        (path) => `parts.0.${path} report-recorder-unavailable`
      )
    )
  })
})

// Мутації: власне поля не судять; лише рядки; лише корінь дерева.
describe("refusedReportSettings: what a field has of its own", () => {
  const BALANCE = "report-recorder-balance"
  const by = (name: string) => [{ by: name, direction: "asc" as const }]
  const of = (own: object) => ({ field: "a", ...own })
  /** Те саме поле в корені рядків, усередині рядків і в колонках. */
  const everywhere = (own: object) => [
    { rows: [of(own)] },
    { rows: [{ field: "b", rows: [of(own)] }] },
    { rows: [], cols: [{ field: "b", rows: [of(own)] }] },
  ]
  const PLACES = ["0.rows.0", "1.rows.0.rows.0", "2.cols.0.rows.0"]
  const refusedAt = (inside: string, reason: string) =>
    PLACES.map((place) => `parts.${place}.${inside} ${reason}`)

  // Мутація: поле судять, як частину, — один `eq` проходить.
  it.each([
    ["one document", is(), "attribute"],
    ["inside and", { and: [item, is()] }, "and.1.attribute"],
    ["in", { ...is(), op: "in", value: [document()] }, "attribute"],
    ["under or", { or: [is(), item] }, "or.0.attribute"],
    ["under not", { not: is() }, "not.attribute"],
  ])("a balance refuses a document in its filters: %s", (_, where, leaf) => {
    const parts = everywhere({ filters: filters(where) })
    expect(refused({ measures: ["growth"], parts })).toEqual(
      refusedAt(`filters.0.where.${leaf}`, BALANCE)
    )
    expect(refused({ parts })).toEqual([])
  })

  // Мутації: залишок шукають лише в показаних і в порядку й відборах частини.
  it.each([
    ["orders", { order: by("closing") }],
    ["filters", { filters: filters({ not: over("share") }) }],
  ])("a balance that only %s a field is one of the whole part", (_, own) => {
    const document: ReportNode = {
      ...{ field: "c", filters: [{ where: is() as Filter }] },
    }
    const place = { rows: [{ field: "b", rows: [of(own)] }, document] }
    expect(refused({ parts: [place, { rows: [document] }] })).toEqual([
      `parts.0.rows.1.filters.0.where.attribute ${BALANCE}`,
    ])
    expect(
      refused({
        parts: [{ ...place, rows: [of(own)], filters: filters({ not: is() }) }],
      })
    ).toEqual([`parts.0.filters.0.where.not.attribute ${BALANCE}`])
  })

  it("a filter by both a field and a measure is refused where it is written", () => {
    const parts = everywhere({
      filters: filters(item, { or: [item, over("receipt")] }),
    })
    expect(refused({ parts })).toEqual(
      refusedAt("filters.1.where", "report-filter-mixed")
    )
  })

  it("a measure neither filters nor orders a field of columns; of rows it does both", () => {
    const parts = everywhere({
      filters: filters(item, { not: over("receipt") }),
      order: [...by("item"), ...by("receipt")],
    })
    expect(refused({ parts })).toEqual(
      ["filters.1.where", "order.1.by"].map(
        (at) => `parts.${PLACES[2]}.${at} report-columns-measure`
      )
    )
  })

  it("every place of a field that names an absent document", () => {
    const own = {
      ...{ filters: filters(is()), order: by("recorder") },
      format: [{ when: is(), style: "red" as const }],
    }
    expect(
      refused({ parts: [{ rows: [of(own)], format: own.format }] }, false)
    ).toEqual(
      [
        "rows.0.filters.0.where.attribute",
        "rows.0.order.0.by",
        "format.0.when.attribute",
        "rows.0.format.0.when.attribute",
      ].map((at) => `parts.0.${at} report-recorder-unavailable`)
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
          {
            field: "period",
            step: "day" as const,
            rows: [{ field: "recorder" }],
          },
        ],
        cols: [{ field: "recorder" }],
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
        "parts.0.rows.0.rows.0.field",
        "parts.0.cols.0.field",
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
      loose: [[1, "where", "or", 0, "attribute"]],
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

describe("refusedReportSettings: fields computed by code", () => {
  const rows = (...names: string[]) =>
    names.map((name) => ({ field: `computed ${name}` }))

  it("the fifth different one is refused at its place, whatever else is", () => {
    expect(
      refused({ parts: [{ rows: rows("a", "b", "c", "d") }] }, true)
    ).toEqual([])
    const [e] = rows("e")
    const beside = { field: "client", with: [e!] }
    const mixed = filters({
      or: [
        { attribute: "client", op: "isNull" },
        { attribute: "receipt", op: "gt", value: "1" },
      ],
    })
    expect(
      refused(
        {
          parts: [{ rows: [...rows("a", "b", "c", "d", "a"), beside] }],
          filters: mixed,
        },
        true
      )
    ).toEqual([
      "parts.0.rows.5.with.0.field report-computed-fields",
      "filters.0.where report-filter-mixed",
    ])
  })
})
