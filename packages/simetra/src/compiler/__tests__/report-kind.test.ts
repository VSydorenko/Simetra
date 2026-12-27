import { describe, expect, it } from "vitest"
import { applyChanges, compile, fixFiles } from "simetra/compiler"
import {
  diagnosticBrief,
  document,
  expectClean,
  metaFiles,
  organization,
  project,
  scopedProject,
  uuid,
  withMovements,
} from "./helpers"

// Вид `Report` у стадіях 1–2 (спека звітів §5.1): `fix` дає ідентичність,
// модель з оголошенням компілюється. Посилання й перевірки змісту — не тут.

const REPORT = "reports/StockFlow/StockFlow.meta.json"

const report = (patch: Record<string, unknown> = {}) => ({
  kind: "Report",
  name: "StockFlow",
  sources: [
    {
      name: "stock",
      object: { kind: "AccumulationRegister", name: "Stock" },
    },
  ],
  fields: [{ name: "warehouse", from: { stock: "warehouse" } }],
  measures: [
    { name: "closing", source: "stock", resource: "qty", value: "closing" },
  ],
  variants: [
    {
      name: "main",
      period: { named: "thisMonth" },
      parts: [{ rows: [{ groups: [{ field: "warehouse" }] }] }],
      measures: ["closing"],
    },
  ],
  ...patch,
})

function files(patch: Record<string, unknown> = {}) {
  return metaFiles(
    withMovements({
      "project.meta.json": project(),
      "documents/Receipt/Receipt.meta.json": document("Receipt"),
      "accumulation-registers/Stock/Stock.meta.json": {
        kind: "AccumulationRegister",
        name: "Stock",
        registerType: "Balance",
        recorderTypes: [{ kind: "Document", name: "Receipt" }],
        dimensions: [{ name: "warehouse", type: "String", length: 8 }],
        resources: [{ name: "qty", type: "Integer" }],
      },
      [REPORT]: report(patch),
    })
  )
}

async function fixed(patch: Record<string, unknown> = {}) {
  let n = 500_000
  const source = files(patch)
  const result = await fixFiles(source, {
    schemaPath: (_, schemaFile) => schemaFile,
    newId: () => uuid(++n),
  })
  return applyChanges(source, result.changes)
}

describe("Report kind", () => {
  it("fix assigns ids and the kind label, and the model compiles", async () => {
    const after = await fixed()
    const data = JSON.parse(after.get(REPORT)!) as ReturnType<typeof report> & {
      id?: string
      kindLabel?: string
    }

    expect(data.kindLabel).toBe("stock_flow")
    expect(data).not.toHaveProperty("physicalName")
    for (const element of [
      data,
      ...data.sources,
      ...data.fields,
      ...data.measures,
      ...data.variants,
    ]) {
      expect(element).toHaveProperty("id")
    }
    expectClean(await compile(after))
  })

  it.each([
    ["org", "none"],
    ["none", "org"],
  ])(
    "a report of scope %s reads a source of scope %s",
    async (reportScope, sourceScope) => {
      const source = files({ scope: reportScope })
      const withScope = (path: string, scope: string) =>
        source.set(
          path,
          JSON.stringify({ ...JSON.parse(source.get(path)!), scope })
        )
      withScope("documents/Receipt/Receipt.meta.json", sourceScope)
      withScope("accumulation-registers/Stock/Stock.meta.json", sourceScope)
      const scoped = metaFiles({
        ...Object.fromEntries(source),
        "project.meta.json": scopedProject(),
        "catalogs/Organization/Organization.meta.json": organization(),
      })
      let n = 600_000
      const result = await fixFiles(scoped, {
        schemaPath: (_, schemaFile) => schemaFile,
        newId: () => uuid(++n),
      })
      const { diagnostics } = await compile(
        applyChanges(scoped, result.changes)
      )
      expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    }
  )

  it("names of fields and measures share one namespace", async () => {
    const after = await fixed({
      measures: [{ name: "warehouse", formula: "1" }],
    })
    const { diagnostics } = await compile(after)
    expect(diagnosticBrief(diagnostics, ["identity.name-duplicate"])).toEqual([
      expect.objectContaining({ file: REPORT }),
    ])
  })

  it("a schema bound is a diagnostic with its own code", async () => {
    const { diagnostics } = await compile(files({ sources: [] }))
    expect(diagnosticBrief(diagnostics, ["report.source-count"])).toEqual([
      expect.objectContaining({ file: REPORT }),
    ])
  })
})
