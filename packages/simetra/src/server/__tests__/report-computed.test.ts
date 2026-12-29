import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  LIMIT_REASONS,
  type ReportSettings,
  type RuntimeCatalog,
} from "simetra/model"
import {
  COMPUTED_FIELD,
  reportComputedFiles,
} from "../../compiler/__tests__/fixtures/report-computed"
import { uuid } from "../../compiler/__tests__/helpers"
import { prepareReport } from "../report"
import { createCommandRuntime, type CommandRuntimeOptions } from "../runtime"
import { fakeDatabase } from "./fake-database"

// Поле звіту, яке рахує код (#1718): модуль на старті хоста й суд запиту, усе
// до бази.

const NAME = "Report.StockFlow"
let catalog: RuntimeCatalog
beforeAll(async () => {
  const { model } = await compile(reportComputedFiles())
  catalog = buildRuntimeCatalog(model!)
  // Модулі об'єктів фікстури тут не судять.
  for (const object of catalog.objects) delete object.hasModule
})
const report = (of = catalog) => of.reports![0]!

describe("the module of a report at the start of a host", () => {
  const segment = () => new Map()
  // Чужа помилка бази: до неї доходить лише старт, якого мапа не спинила.
  const start = (objectModules: CommandRuntimeOptions["objectModules"]) => {
    const db = fakeDatabase({
      query: () => ({}),
      connect: () => ({ error: new Error("the database is reached") }),
    })
    const runtime = createCommandRuntime({
      ...{ database: db.database, catalog },
      ...(objectModules === undefined ? {} : { objectModules }),
    })
    return { db, runtime }
  }

  it.each<[string, unknown, RegExp]>([
    ["no modules", undefined, /StockFlow.*segment.*\.module-missing\]/],
    ["no module of the report", {}, /StockFlow.*segment.*\.module-missing\]/],
    [
      "no default export",
      { [NAME]: undefined },
      /defineReportModule.*\.no-default\]/,
    ],
    [
      "a hook of an object",
      { [NAME]: { fields: { segment }, onWrite: segment } },
      /StockFlow\.onWrite.*\.unknown-hook\]/,
    ],
    [
      "a value instead of a function",
      { [NAME]: { fields: { segment: 1 } } },
      /StockFlow\.fields\.segment.*\.unknown-hook\]/,
    ],
    [
      "a field without a function",
      { [NAME]: { fields: {} } },
      /"segment".*\.report-field-missing\]/,
    ],
    [
      "a module without fields",
      { [NAME]: {} },
      /"segment".*\.report-field-missing\]/,
    ],
    [
      "a function without a field",
      { [NAME]: { fields: { segment, rank: segment } } },
      /"rank".*\.report-field-undeclared\]/,
    ],
    [
      "a function of a field the register gives",
      { [NAME]: { fields: { segment, item: segment } } },
      /"item".*\.report-field-undeclared\]/,
    ],
    [
      "a report the catalog does not have",
      { [NAME]: { fields: { segment } }, "Report.Other": { fields: {} } },
      /Report\.Other.*\.unknown-object\]/,
    ],
  ])("refuses before the database: %s", async (_, modules, message) => {
    const { db, runtime } = start(modules as never)
    await expect(runtime).rejects.toThrow(message)
    expect(db.calls).toEqual([])
  })

  it.each<[string, CommandRuntimeOptions["objectModules"]]>([
    ["every field has its function", { [NAME]: { fields: { segment } } }],
    ["a host without application code", "none"],
  ])("goes on to the database: %s", async (_, modules) => {
    const { db, runtime } = start(modules)
    await expect(runtime).rejects.toThrow()
    expect(db.calls).toEqual([{ connect: true }])
  })
})

describe("the settings that name a field computed by code", () => {
  const prepared = (change: Partial<ReportSettings> = {}, of = catalog) =>
    prepareReport(of, "user", {
      report: report().id,
      settings: {
        variant: report().variants[0]!.id,
        period: { from: null, to: null },
        parts: [{ rows: [{ field: fieldNamed("item") }] }],
        measures: [report().measures.find((m) => m.name === "opening")!.id],
        ...change,
      },
    })
  const fieldNamed = (name: string) =>
    report().fields.find((f) => f.name === name)!.id
  const refusal = (path: string, reason?: string) => ({
    error: {
      code: "command.invalid",
      ...(reason === undefined ? {} : { reason }),
      ...{ path: `settings.${path}`, pathKind: "structural" },
      object: { kind: "Report", name: "StockFlow" },
    },
  })
  /** Ще поля з коду поруч із `segment`. */
  const withFields = (count: number) => {
    const of = structuredClone(catalog)
    const own = report(of).fields.find(({ id }) => id === COMPUTED_FIELD)!
    const ids = Array.from({ length: count }, (_, i) => uuid(792_100 + i))
    report(of).fields.push(
      ...ids.map((id, i) => ({ ...own, id, name: `code${i}` }))
    )
    return { of, ids }
  }

  // Тимчасово, доки рушій значень не рахує: числа без поля були б хибними.
  it.each<[string, Partial<ReportSettings>, string]>([
    [
      "a group",
      { parts: [{ rows: [], cols: [{ field: COMPUTED_FIELD }] }] },
      "parts.0.cols.0.field",
    ],
    [
      "a filter",
      {
        filters: [
          {
            where: { not: { attribute: COMPUTED_FIELD, op: "isNull" } },
          },
        ],
      },
      "filters.0.where.not.attribute",
    ],
    [
      "the order of a part",
      {
        parts: [
          {
            rows: [],
            order: [{ by: COMPUTED_FIELD, direction: "asc" }],
          },
        ],
      },
      "parts.0.order.0.by",
    ],
  ])("are refused by one named reason: %s", (_, change, path) => {
    expect(prepared(change)).toEqual(
      refusal(path, LIMIT_REASONS.reportComputedHost)
    )
  })

  it("a request that names none resolves as before", () => {
    const resolved = prepared()
    expect(resolved).not.toHaveProperty("error")
    expect(resolved).toMatchObject({ through: [] })
  })

  it("no path goes on after the field", () => {
    expect(
      prepared({
        parts: [{ rows: [{ field: `${COMPUTED_FIELD}/${uuid(1)}` }] }],
      })
    ).toEqual(refusal("parts.0.rows.0.field", LIMIT_REASONS.reportPath))
  })

  it("a filter is judged by the declared type", () => {
    expect(
      prepared({
        filters: [{ where: { attribute: COMPUTED_FIELD, op: "eq", value: 1 } }],
      })
    ).toEqual(refusal("filters.0.where.value"))
  })

  // Мутації: межа 5 замість 4; повтор рахується ще раз; частини нарізно.
  it("a fifth different field is refused at its place, before anything else about it", () => {
    const { of, ids } = withFields(5)
    const settings = (fifth: string): Partial<ReportSettings> => ({
      parts: [
        { rows: [{ field: ids[0]! }, { field: ids[1]! }] },
        { rows: [{ field: ids[0]! }], cols: [{ field: ids[2]! }] },
        {
          rows: [],
          order: [{ by: fifth, direction: "asc" }],
        },
      ],
      filters: [{ where: { attribute: ids[3]!, op: "isNull" } }],
    })
    expect(prepared(settings(ids[4]!), of)).toEqual(
      refusal("parts.2.order.0.by", LIMIT_REASONS.reportComputedFields)
    )
    expect(prepared(settings(ids[0]!), of)).toMatchObject({
      error: { reason: LIMIT_REASONS.reportComputedHost },
    })
  })
})
