import {
  document,
  metaFiles,
  organization,
  scopedProject,
  uuid,
  withMovements,
} from "../helpers"

export const REPORT_FILE = "reports/StockFlow/StockFlow.meta.json"

/** Формула з вільними пробілами й дужками: каскад мусить лишити їх як є. */
export const FORMULA = "( opening  +openingCost )*2 - opening / -(closing)"

/** Звіт, що називає кожен рід імені в кожному місці, де схема його приймає. */
export const stockReport = () => ({
  id: uuid(700_000),
  kind: "Report",
  name: "StockFlow",
  kindLabel: "stock_flow",
  scope: "org",
  sources: [
    {
      id: uuid(700_001),
      name: "stock",
      object: { kind: "AccumulationRegister", name: "Stock" },
    },
  ],
  fields: [
    { id: uuid(700_002), name: "warehouse", from: { stock: "warehouse" } },
    { id: uuid(700_003), name: "product", from: { stock: "product" } },
    { id: uuid(700_004), name: "company", from: { stock: "org" } },
  ],
  measures: [
    {
      id: uuid(700_005),
      name: "opening",
      source: "stock",
      resource: "qty",
      value: "opening",
    },
    {
      id: uuid(700_006),
      name: "openingCost",
      source: "stock",
      resource: "cost",
      value: "opening",
    },
    {
      id: uuid(700_007),
      name: "closing",
      source: "stock",
      resource: "qty",
      value: "closing",
      onlyBy: ["product"],
    },
    { id: uuid(700_008), name: "growth", formula: FORMULA, scale: 4 },
  ],
  variants: [
    {
      id: uuid(700_009),
      name: "main",
      period: { named: "thisMonth" },
      parts: [
        {
          rows: [{ groups: [{ field: "warehouse" }, { field: "product" }] }],
        },
      ],
      measures: ["opening", "closing", "growth"],
      filters: [
        {
          where: {
            and: [
              { attribute: "warehouse", op: "eq", value: "w1" },
              {
                or: [
                  { not: { attribute: "product", op: "isNull" } },
                  { attribute: "company", op: "isNull" },
                ],
              },
            ],
          },
        },
      ],
      order: [
        { by: "closing", direction: "desc" },
        { by: "warehouse", direction: "asc" },
      ],
    },
  ],
})

export type StockReport = ReturnType<typeof stockReport>

/** Скоуплений проєкт зі звітом над регістром залишків; `change` править звіт. */
export function stockReportFiles(
  change: (report: StockReport) => void = () => {}
): Map<string, string> {
  const report = stockReport()
  change(report)
  const field = (n: number, name: string, type: object) => ({
    id: uuid(n),
    name,
    physicalName: name,
    ...type,
  })
  return metaFiles(
    withMovements({
      "project.meta.json": scopedProject(),
      "catalogs/Organization/Organization.meta.json": organization(),
      "documents/Receipt/Receipt.meta.json": document("Receipt", {
        scope: "org",
      }),
      "accumulation-registers/Stock/Stock.meta.json": {
        id: uuid(700_020),
        kind: "AccumulationRegister",
        name: "Stock",
        physicalName: "stock",
        kindLabel: "stock",
        scope: "org",
        registerType: "Balance",
        recorderTypes: [{ kind: "Document", name: "Receipt" }],
        dimensions: [
          field(700_021, "warehouse", { type: "String", length: 8 }),
          field(700_022, "product", { type: "String", length: 8 }),
        ],
        resources: [
          field(700_023, "qty", { type: "Integer" }),
          field(700_024, "cost", { type: "Integer" }),
        ],
      },
      [REPORT_FILE]: report,
    })
  )
}
