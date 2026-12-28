import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import type { Filter, ReportSettings, RuntimeCatalog } from "simetra/model"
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

function resolved(
  publicRead: boolean,
  parts: ReportSettings["parts"] = [{ rows: [] }]
): ResolvedReport {
  const report = catalog.reports![0]!
  const result = prepareReport(catalog, "user", {
    report: report.id,
    settings: {
      variant: report.variants[0]!.id,
      period: { from: null, to: null },
      parts,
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

// Право (умова П3): суд бачить відбори всіх частин, до першого числа. Мутації:
// суддя бере лише першу частину; лише спільні відбори; не заходить у `not`.
describe("a scope named in a filter of a part", () => {
  const scope = (value: unknown): Filter => ({
    attribute: catalog.reports![0]!.fields.find(
      ({ name }) => name === "company"
    )!.id,
    op: "eq",
    value,
  })
  const inSecond = (where: Filter) =>
    resolved(false, [{ rows: [] }, { rows: [], filters: [{ where }] }])

  it.each<[string, (value: unknown) => Filter]>([
    ["alone", scope],
    ["under not", (value) => ({ not: scope(value) })],
    [
      "under or inside and",
      (value) => ({ and: [{ or: [scope(A), scope(value)] }] }),
    ],
  ])("%s: without use the whole report is refused", async (_, where) => {
    const of = inSecond(where(B))
    expect(await judge(of, [A], [A, B])).toEqual(
      forbidden("Report", "StockFlow")
    )
    // Скоуп, якого немає, відмовляє так само; з правом той самий звіт іде.
    expect(await judge(inSecond(where(uuid(3))), [A], [A, B])).toEqual(
      forbidden("Report", "StockFlow")
    )
    expect(await judge(of, [A, B], [A, B])).toEqual({
      now: NOW,
      scopes: [A, B],
    })
    expect(await judge(of, [A, B], [A])).toEqual(CLOSED)
  })
})
