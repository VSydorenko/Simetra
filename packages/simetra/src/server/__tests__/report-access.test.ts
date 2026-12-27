import { beforeAll, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import type { RuntimeCatalog } from "simetra/model"
import { kitchenSink } from "../../compiler/__tests__/fixtures/kitchen-sink"
import { uuid } from "../../compiler/__tests__/helpers"
import { prepareReport, type ResolvedReport } from "../report"
import { judgeReport } from "../report-access"

// Публічне читання регістра в суді звіту (спека звітів §6): ознака каталогу, а
// не факт бази, тож база тут — рядок відповіді. Решту суду доводить
// `report-access.db.test.ts`.

const A = uuid(1)
const B = uuid(2)
const NOW = "2026-03-01T00:00:00.000000Z"

let catalog: RuntimeCatalog
beforeAll(async () => {
  catalog = buildRuntimeCatalog((await compile(kitchenSink())).model!)
})

function resolved(publicRead: boolean): ResolvedReport {
  const report = catalog.reports![0]!
  const result = prepareReport(catalog, "user", {
    report: report.id,
    settings: {
      variant: report.variants[0]!.id,
      period: { from: null, to: null },
      parts: [{ rows: [{ groups: [] }] }],
      measures: [report.measures[0]!.id],
    },
  })
  if ("error" in result) throw new Error(JSON.stringify(result.error))
  // Регістр фікстури публічний: ознаку тест ставить сам.
  const source = { ...result.source }
  delete source.publicRead
  if (publicRead) source.publicRead = true
  return { ...result, source }
}

const judge = (of: ResolvedReport, use: unknown[], read: unknown[]) =>
  judgeReport(of, () =>
    Promise.resolve([{ now: NOW, rights: JSON.stringify({ use, read }) }])
  )
const forbidden = (kind: string, name: string) => ({
  error: { code: "command.forbidden", object: { kind, name } },
})
const CLOSED = forbidden("AccumulationRegister", "Stock")

it("a public register is open in every scope with use, and gives no use", async () => {
  expect(await judge(resolved(false), [A, B], [])).toEqual(CLOSED)
  expect(await judge(resolved(true), [A, B], [])).toEqual({
    now: NOW,
    scopes: [A, B],
  })
  expect(await judge(resolved(true), [], [A])).toEqual(
    forbidden("Report", "StockFlow")
  )
})

it("a public register opens a source that is not narrowed", async () => {
  const unscoped = (publicRead: boolean): ResolvedReport => {
    const { report, ...rest } = resolved(publicRead)
    return { ...rest, report: { ...report, scopeKind: undefined } }
  }
  expect(await judge(unscoped(false), [1], [])).toEqual(CLOSED)
  expect(await judge(unscoped(true), [1], [])).toEqual({ now: NOW })
})
