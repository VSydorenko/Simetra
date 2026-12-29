import { reportSettingsRefusals, type ReportSettings } from "simetra/model"
import { expect, it } from "vitest"
import { reportColumns } from "../report-fields"
import {
  CLIENT,
  PRODUCT,
  QUANTITY,
  SUM,
  catalog,
  REPORT,
} from "./sheet-examples"

// Суд один на сервер і вікно: сервер бере першу відмову, вікно — всі.
const GONE = "00000000-0000-4000-8000-000000000999"
const VARIANT = "00000000-0000-4000-8000-000000000101"
const report = { ...REPORT, variants: [{ id: VARIANT }] as never }
const settings: ReportSettings = {
  ...{ variant: VARIANT, period: { from: null, to: null } },
  ...{ parts: [{ rows: [{ field: CLIENT }] }], measures: [SUM] },
}
const paths = (over: Partial<ReportSettings>) =>
  reportSettingsRefusals(
    report,
    { ...settings, ...over },
    {
      columns: reportColumns({ report, catalog }),
      ...{ recorderAvailable: true, sortLanguage: "en" },
    }
  ).map(({ path }) => path.join("."))

it("settings the report can form have no refusal", () => {
  expect(paths({ order: [{ by: SUM, direction: "desc" }] })).toEqual([])
})

it("every refusal is told, each at its own place, in the order of the request", () => {
  expect(
    paths({
      period: { from: "0000-01-01", to: null },
      parts: [
        { rows: [{ field: GONE }] },
        {
          rows: [{ field: PRODUCT, with: [{ field: GONE }] }],
          measures: [GONE],
        },
      ],
      measures: [QUANTITY, GONE],
      order: [{ by: GONE, direction: "asc" }],
      filters: [
        { where: { attribute: CLIENT, op: "in", value: [CLIENT] } },
        {
          where: { and: [{ attribute: CLIENT, op: "contains", value: "a" }] },
        },
      ],
    })
  ).toEqual([
    "period.from",
    "parts.0.rows.0.field",
    "parts.1.rows.0.with.0.field",
    "measures.1",
    "parts.1.measures.0",
    "order.0.by",
    "filters.1.where.and.0.op",
  ])
})

// Мутація: судять лише спільне й частини.
it("what a field has of its own is judged where it is written", () => {
  const own = {
    order: [{ by: GONE, direction: "asc" as const }],
    filters: [
      { where: { attribute: CLIENT, op: "contains" as const, value: "a" } },
    ],
  }
  const parts = [
    { rows: [{ field: PRODUCT, rows: [{ field: CLIENT, ...own }] }] },
    { rows: [], cols: [{ field: CLIENT, ...own }] },
  ]
  expect(paths({ parts })).toEqual([
    "parts.0.rows.0.rows.0.order.0.by",
    "parts.1.cols.0.order.0.by",
    "parts.0.rows.0.rows.0.filters.0.where.op",
    "parts.1.cols.0.filters.0.where.op",
  ])
})

it("a filter by a measure takes a number, stands apart from fields and names a measure of the report", () => {
  const more = (attribute: string, value: unknown) => ({
    where: { attribute, op: "gt" as const, value },
  })
  expect(paths({ filters: [more(SUM, "10.5"), more(QUANTITY, "0")] })).toEqual(
    []
  )
  const field = { attribute: CLIENT, op: "isNull" as const }
  expect(
    paths({
      filters: [
        more(SUM, "a lot"),
        more(GONE, "0"),
        { where: { or: [field, more(SUM, "0").where] } },
      ],
    })
  ).toEqual([
    "filters.0.where.value",
    "filters.1.where.attribute",
    "filters.2.where",
  ])
})

// Мутація: невідомий показник спиняє решту суду.
it("an unknown measure does not hide the limit of the fields computed by code", () => {
  const coded = [1, 2, 3, 4, 5].map((n) => ({
    ...{ id: `mark${n}`, name: `mark${n}` },
    computed: {},
  }))
  const of = { ...report, fields: [...report.fields, ...coded] } as never
  const rows = coded.map(({ id }) => ({ field: id }))
  // Суду потрібне лише те, що поля є: об'єкта значення з коду тут немає.
  const columns = { has: () => true, get: () => undefined }
  expect(
    reportSettingsRefusals(
      of,
      { ...settings, parts: [{ rows }], measures: [GONE] },
      { columns, recorderAvailable: true, sortLanguage: "en" }
    ).map(({ path, reason }) => [path.join("."), reason])
  ).toEqual([
    ["measures.0", undefined],
    ["parts.0.rows.4.field", "report-computed-fields"],
  ])
})
