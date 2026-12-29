import { standardElementId, type ReportNode } from "simetra/model"
import { expect, it } from "vitest"
import { catalogIndex } from "../../../../model/runtime"
import { catalogEntryAttribute } from "../../../../model/runtime/__tests__/entries"
import {
  BUYER,
  CLIENT,
  QUANTITY,
  REPORT,
  STORE,
  TARGET,
  catalog,
} from "../../__tests__/sheet-examples"
import { settingsRefusals } from "../settings-refusals"

// Поле з коду питає про запис, тож його об'єкт мусить бути в каталозі.
const index = catalogIndex(
  [...catalog.byId.values(), TARGET],
  [...catalog.registerById.values()]
)
const VARIANT = "00000000-0000-4000-8000-000000000101"
const report = {
  ...REPORT,
  variants: [
    {
      ...{ id: VARIANT, name: "main", measures: [QUANTITY] },
      parts: [{ rows: [{ field: CLIENT }] }],
    },
  ],
} as typeof REPORT
const refused = (
  rows: ReportNode[],
  order: { by: string }[] = [],
  filtered: string[] = [],
  entry = report
) =>
  settingsRefusals(
    { report: entry, catalog: index },
    {
      ...{ variant: VARIANT, period: { from: null, to: null } },
      ...{ parts: [{ rows }], measures: [QUANTITY] },
      filters: filtered.map((attribute) => ({
        where: { attribute, op: "eq" as const, value: "x" },
      })),
      order: order.map(({ by }) => ({ by, direction: "asc" as const })),
    },
    [],
    (key, params) =>
      params === undefined ? key : [key, ...Object.values(params)].join(" "),
    { locale: "en" }
  ).map(({ path, text }) => [path.join("."), text])

it("takes what the report takes", () => {
  expect(refused([{ field: CLIENT, rows: [{ field: STORE }] }])).toEqual([])
})

// Мутація: форма судить копію, а не її канонічний вигляд.
it("one field under two names is refused at its place", () => {
  const client = REPORT.fields.find(({ id }) => id === CLIENT)!
  if (!("from" in client)) throw new Error("the client is computed by code")
  const { dimension } = client.from[0]!
  expect(dimension).not.toBe(CLIENT)
  expect(refused([{ field: CLIENT, rows: [{ field: dimension! }] }])).toEqual([
    ["parts.0.rows.0.rows.0.field", "report.sameField"],
  ])
})

it("a path that leads nowhere is an unavailable field, in the rows, the order and the filters", () => {
  const gone = `${BUYER}/${VARIANT}`
  expect(refused([{ field: gone }], [{ by: gone }], [gone])).toEqual([
    ["parts.0.rows.0.field", "report.unavailable"],
    ["order.0.by", "report.unavailable"],
    ["filters.0.where.attribute", "report.unavailable"],
  ])
})

// Мутація: загальні слова замість поля, межі й місця.
it("the fifth field computed by code is refused by its name at every place", () => {
  const ids = [1, 2, 3, 4, 5].map(
    (n) => `00000000-0000-4000-8000-00000000020${n}`
  )
  const entry = {
    ...report,
    fields: [
      ...report.fields,
      ...ids.map((id, i) => ({
        ...{ id, name: `mark${i + 1}` },
        computed: {
          of: BUYER,
          attribute: catalogEntryAttribute({ id, name: `mark${i + 1}` }),
        },
      })),
    ],
  } as unknown as typeof REPORT
  const rows = ids.slice(0, 4).map((field) => ({ field }))
  const fifth = ids[4]!
  // Поруч стоїть щонайбільше чотири, тож п'яте — всередині останнього.
  const nested = rows.map((row, i) =>
    i === 3 ? { ...row, rows: [{ field: fifth }] } : row
  )
  const words = "report.computedFields buyer.mark5 buyer 4"
  expect(refused(rows, [], [], entry)).toEqual([])
  expect(refused(nested, [{ by: fifth }], [fifth], entry)).toEqual([
    ["parts.0.rows.3.rows.0.field", words],
    ["filters.0.where.attribute", words],
    ["order.0.by", words],
  ])
})

it("a period and a second document in a row of several fields are refused in words", () => {
  const standard = (logicalName: string) =>
    standardElementId(REPORT.id, { logicalName })
  const beside = [{ field: STORE }]
  const month = {
    ...{ field: standard("period"), step: "month" as const, with: beside },
  }
  expect(refused([month])).toEqual([
    ["parts.0.rows.0.field", "report.pairPeriod"],
  ])
  expect(
    refused([{ field: STORE, with: [{ field: standard("recorder") }] }])
  ).toEqual([["parts.0.rows.0.with.0.field", "report.pairDocument"]])
})
