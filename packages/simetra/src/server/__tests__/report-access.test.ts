import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  standardElementId,
  type Filter,
  type FilterCondition,
  type ReportSettings,
  type RuntimeCatalog,
} from "simetra/model"
import { kitchenSink } from "../../compiler/__tests__/fixtures/kitchen-sink"
import { uuid } from "../../compiler/__tests__/helpers"
import { prepareReport, type ResolvedReport } from "../report"
import {
  documentMoments,
  judgeReport,
  momentOf,
  type ReportAccess,
} from "../report-access"
import type { ReadStatement } from "../read"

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
  parts: ReportSettings["parts"] = [{ rows: [] }],
  of = catalog
): ResolvedReport {
  const report = of.reports![0]!
  const result = prepareReport(of, "user", {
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

// Право (умова П3): суд бачить відбори всіх частин і їхніх полів, до першого
// числа. Мутації: суддя бере лише першу частину; лише спільні відбори; не
// заходить у `not`; лише відбори частин; лише поля рядків; лише корінь дерева.
describe("a scope named in a filter of a part or of a field", () => {
  const scope = (value: unknown): FilterCondition => ({
    attribute: catalog.reports![0]!.fields.find(
      ({ name }) => name === "company"
    )!.id,
    op: "eq",
    value,
  })
  const inSecond = (where: Filter) =>
    resolved(false, [{ rows: [] }, { rows: [], filters: [{ where }] }])

  /** Поле `item` другої частини, у ньому — місяць; умова — його чи місяця. */
  const inField =
    (side: "rows" | "cols", at: 0 | 1) =>
    (where: Filter): ResolvedReport => {
      const { id, fields } = catalog.reports![0]!
      const period = standardElementId(id, { logicalName: "period" })
      const tree = [
        {
          field: fields.find(({ name }) => name === "item")!.id,
          rows: [{ field: period, step: "month" as const }],
        },
      ]
      const of = resolved(false, [
        { rows: [] },
        { rows: [], ...{ [side]: tree } },
      ])
      const text = JSON.stringify(where).replaceAll(scope(0).attribute, "org")
      of.parts[1]![side].nodes[at]!.group.where = JSON.parse(text) as Filter
      return of
    }

  it.each<
    [string, (value: unknown) => Filter, ((where: Filter) => ResolvedReport)?]
  >([
    ["alone", scope],
    ["under not", (value) => ({ not: scope(value) })],
    [
      "under or inside and",
      (value) => ({ and: [{ or: [scope(A), scope(value)] }] }),
    ],
    ["of a field of rows", scope, inField("rows", 0)],
    [
      "of a field inside one, under not",
      (value) => ({ not: scope(value) }),
      inField("rows", 1),
    ],
    ["of a field of columns", scope, inField("cols", 1)],
  ])("%s: without use the whole report is refused", async (_, where, put) => {
    const at = put ?? inSecond
    const of = at(where(B))
    expect(await judge(of, [A], [A, B])).toEqual(
      forbidden("Report", "StockFlow")
    )
    // Скоуп, якого немає, відмовляє так само; з правом той самий звіт іде.
    expect(await judge(at(where(uuid(3))), [A], [A, B])).toEqual(
      forbidden("Report", "StockFlow")
    )
    expect(await judge(of, [A, B], [A, B])).toEqual({
      now: NOW,
      scopes: [A, B],
    })
    expect(await judge(of, [A, B], [A])).toEqual(CLOSED)
  })
})

// Числа за цим моментом доводить `report-time.db.test.ts`; тут — що саме
// читається і скільки разів.
describe("the moment of the document a report is held to", () => {
  const MOMENTS = {
    from: "2026-02-28T22:00:00.000000Z",
    to: "2026-03-31T20:59:59.999999Z",
  }
  const measure = (name: string) =>
    catalog.reports![0]!.measures.find((m) => m.name === name)!.id
  const by = (attribute: string, value: unknown) => ({
    where: { attribute, op: "eq" as const, value },
  })
  const held = (id: string) =>
    by(
      standardElementId(catalog.reports![0]!.id, { logicalName: "recorder" }),
      {
        type: "Document.Sale",
        id,
      }
    )
  const item = () =>
    by(
      catalog.reports![0]!.fields.find(({ name }) => name === "item")!.id,
      uuid(9)
    )
  const part = (
    id: string,
    name = "closing"
  ): ReportSettings["parts"][number] => ({
    rows: [],
    measures: [measure(name)],
    filters: [item(), held(id)],
  })
  /** Моменти бази — за порядком операторів. */
  const read = async (
    parts: ReportSettings["parts"],
    access: ReportAccess = { now: NOW, scopes: [A, B] }
  ) => {
    const sent: ReadStatement[] = []
    // Залишок — лише `closing`.
    const own = structuredClone(catalog)
    for (const m of own.reports![0]!.measures)
      if (m.name === "opening" && "value" in m) m.value = "receipt"
    const of = resolved(false, parts, own)
    const documents = await documentMoments(
      own,
      of,
      access,
      MOMENTS,
      (statement) =>
        Promise.resolve([{ moment: `moment ${sent.push(statement)}` }])
    )
    return { sent, of, documents }
  }

  // Мутації: відбір звіту в читанні моменту; звуження чи край періоду не дійшли.
  it("is read by the document, the period and the scopes alone", async () => {
    const { sent, documents, of } = await read([part(A)])
    expect(sent).toEqual([
      {
        text: expect.stringMatching(
          /^SELECT pg_catalog\.to_char\(pg_catalog\.min\(t\."recorder_moment"\) AT TIME ZONE 'UTC', '[^']+'\) AS moment FROM .*"stock_turnovers_by_period_rows"\(p_from => \$1::timestamptz, p_to => \$2::timestamptz, p_periodicity => \$3::text\).* WHERE \(t\."recorder_type" = \$4(::text)? AND t\."recorder_id" = \$5::uuid\) AND t\."org_id" = ANY \(\$6::uuid\[\]\)$/s
        ) as unknown,
        params: [
          ...[MOMENTS.from, MOMENTS.to],
          ...["recorder", "sale", A, `{${A},${B}}`],
        ],
      },
    ])
    expect(momentOf(documents, of.parts[0]!.document!)).toBe("moment 1")
    const open = await read([part(A)], { now: NOW })
    expect(open.sent[0]!.text).not.toContain("ANY (")
  })

  // Мутація: читання — на частину, а не на документ.
  it("once a document, and never for a part without a balance", async () => {
    const same = await read([part(A), part(A)])
    expect(same.sent).toHaveLength(1)
    const { sent, of, documents } = await read([
      part(uuid(7), "opening"),
      part(A),
      part(B),
    ])
    expect(sent.map(({ params }) => params[4])).toEqual([A, B])
    expect(
      of.parts.slice(1).map(({ document }) => momentOf(documents, document!))
    ).toEqual(["moment 1", "moment 2"])
    expect(() => momentOf(documents, of.parts[0]!.document!)).toThrow()
    expect((await read([{ rows: [] }])).sent).toEqual([])
  })
})
