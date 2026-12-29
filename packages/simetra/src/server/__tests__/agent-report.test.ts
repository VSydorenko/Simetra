import { beforeAll, describe, expect, it, vi } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  CommandFailure,
  LIMIT_REASONS,
  REPORT_PERIOD_STEPS,
  reportRef,
  standardElementId,
  type MetadataRef,
  type ReportSettings,
  type RuntimeCatalog,
} from "simetra/model"
import { kitchenSink } from "../../compiler/__tests__/fixtures/kitchen-sink"
import {
  COMPUTED_FIELD,
  reportComputedFiles,
} from "../../compiler/__tests__/fixtures/report-computed"
import {
  PATH_FIELD,
  reportPathFiles,
  takenBy,
} from "../../compiler/__tests__/fixtures/report-path"
import {
  createAgentCore,
  type AgentObjectDescription,
  type AgentReportDescription,
  type AgentToolError,
  type AgentToolSuccess,
} from "../agent"
import { describeReport } from "../agent/describe"
import { createAgentToolCatalog } from "../agent-catalog"
import { prepareReport } from "../report"
import type { CommandRuntime } from "../runtime"
import { session } from "./harness"

/**
 * Звіти в каталозі інструментів агента (спека звітів §5.4 «Агент»): перелік,
 * опис і виклик. Права й числа — у DB-тесті designer `report-numbers`.
 */

let catalog: RuntimeCatalog
beforeAll(async () => {
  catalog = buildRuntimeCatalog((await compile(kitchenSink())).model!)
})

const FLOW = { kind: "Report", name: "StockFlow" }
const VALUE = { applied: {}, parts: [{ columns: [], rows: [] }] }

function agent(
  report: CommandRuntime["report"] = () => Promise.resolve(VALUE as never),
  maxResultChars?: number
) {
  const spy = vi.fn(report)
  const tools = createAgentToolCatalog({
    runtime: { catalog, report: spy } as unknown as CommandRuntime,
    ...(maxResultChars === undefined ? {} : { maxResultChars }),
  })
  return {
    spy,
    call: (name: string, input: unknown) => tools.call(session, name, input),
  }
}
const done = async (result: Promise<unknown>) => {
  const r = (await result) as AgentToolSuccess
  if (r.state !== "done") throw new Error(JSON.stringify(r))
  return r.data
}
const refused = async (result: Promise<unknown>) => {
  const r = (await result) as AgentToolError
  if (r.code === undefined) throw new Error("expected an error")
  return r
}
const describeFlow = async () =>
  (await done(
    agent().call("describe", { report: FLOW })
  )) as AgentReportDescription

it("an agent that knows no names finds a report and forms its variant as described", async () => {
  const { spy, call } = agent()
  const { reports } = (await done(call("describe", {}))) as {
    reports: { report: typeof FLOW }[]
  }
  expect(reports.map(({ report }) => report)).toEqual([FLOW])
  const { variants } = (await done(
    call("describe", { report: reports[0]!.report })
  )) as AgentReportDescription
  const { settings } = variants[0]!
  expect(await done(call("report", { report: FLOW, settings }))).toEqual(VALUE)
  const request = { report: catalog.reports![0]!.id, settings }
  expect(spy).toHaveBeenCalledExactlyOnceWith(session, request)
  // Опис дає рівно ті налаштування, що й виклик за `id` варіанта.
  const resolved = prepareReport(catalog, "user", request)
  const byVariant = prepareReport(catalog, "user", {
    report: request.report,
    variant: settings.variant,
  })
  expect(resolved).not.toHaveProperty("error")
  // `columns` — функції над тим самим каталогом: рівність їх не порівняє.
  expect({ ...resolved, columns: null }).toEqual({
    ...byVariant,
    columns: null,
  })
})

// Умова Е1. Мутація: назва частини їде в налаштуваннях опису — виклик їх відхилив би.
it("the settings of every described variant pass the report tool and the request", async () => {
  const { spy, call } = agent()
  const { variants } = await describeFlow()
  const [report] = catalog.reports!
  // Назва частини у фікстурі є: інакше знімати було б нічого.
  expect(
    report!.variants.some(({ parts }) => parts.some(({ title }) => title))
  ).toBe(true)
  expect(variants.length).toBeGreaterThan(1)
  for (const { settings } of variants) {
    expect(await done(call("report", { report: FLOW, settings }))).toEqual(
      VALUE
    )
    expect(
      prepareReport(catalog, "user", { report: report!.id, settings })
    ).not.toHaveProperty("error")
  }
  expect(spy).toHaveBeenCalledTimes(variants.length)
})

// Умова Щ2.
it("a variant with several fields in one row passes as described", async () => {
  const of = structuredClone(catalog)
  const report = of.reports![0]!
  const [first, second] = report.fields
  report.variants[0]!.parts = [
    { rows: [{ field: first!.id, with: [{ field: second!.id }] }] },
  ]
  const { settings } = describeReport(of, report).variants[0]!
  expect(settings.parts).toEqual(report.variants[0]!.parts)
  const { spy, call } = agent()
  expect(await done(call("report", { report: FLOW, settings }))).toEqual(VALUE)
  expect(spy).toHaveBeenCalledExactlyOnceWith(session, {
    report: report.id,
    settings,
  })
  const resolved = prepareReport(of, "user", { report: report.id, settings })
  expect(resolved).not.toHaveProperty("error")
})

it("a tree of 10,000 levels is refused by the tool with a path", async () => {
  const { spy, call } = agent()
  const { settings } = (await describeFlow()).variants[0]!
  const { field } = settings.parts[0]!.rows[0]!
  let rows: object[] = [{ field }]
  for (let n = 1; n < 10_000; n++) rows = [{ field, rows }]
  expect(
    await refused(
      call("report", {
        report: FLOW,
        settings: { ...settings, parts: [{ rows }] },
      })
    )
  ).toMatchObject({
    code: "catalog.invalid-input",
    path: `settings.parts.0.rows${".0.rows".repeat(6)}.0.field`,
  })
  expect(spy).not.toHaveBeenCalled()
})

it("a report of too many branches is refused by the tool in words", async () => {
  const { spy, call } = agent()
  const { settings } = (await describeFlow()).variants[0]!
  const { field } = settings.parts[0]!.rows[0]!
  const leaves = Array.from({ length: 4 }, () => ({ field }))
  const parts = [{ rows: leaves, cols: leaves }, { rows: [] }]
  expect(
    await refused(
      call("report", { report: FLOW, settings: { ...settings, parts } })
    )
  ).toMatchObject({
    code: "catalog.invalid-input",
    path: "settings.parts.1",
    message: expect.stringMatching(/Remove a field .*\[report-crossings\]/),
  })
  expect(spy).not.toHaveBeenCalled()
})

it("describes by logical names and ids, without columns and labels of the database", async () => {
  const described = await describeFlow()
  const [report] = catalog.reports!
  const idOf = (list: readonly { id: string; name: string }[], name: string) =>
    list.find((e) => e.name === name)!.id
  expect(Object.keys(described).sort()).toEqual(
    [
      "report",
      "registers",
      "fields",
      "roots",
      "path",
      "measures",
      "variants",
      ...(report!.title === undefined ? [] : ["title"]),
      ...(report!.description === undefined ? [] : ["description"]),
    ].sort()
  )
  expect(described.registers).toEqual([
    { kind: "AccumulationRegister", name: "Stock" },
  ])
  const field = described.fields.find(({ name }) => name === "item")!
  expect(field).toMatchObject({
    id: idOf(report!.fields, "item"),
    type: "Ref",
    ref: { kind: "Catalog", name: "Item" },
  })
  const measure = (name: string) =>
    described.measures.find((m) => m.name === name)!
  expect(measure("closing")).toMatchObject({
    id: idOf(report!.measures, "closing"),
    resource: "qty",
    value: "closing",
    onlyBy: [field.id],
  })
  expect([...measure("growth").computedFrom!].sort()).toEqual(
    [measure("closing").id, measure("opening").id].sort()
  )
  const text = JSON.stringify(described)
  for (const inner of [
    "item_id",
    "qty_closing",
    "readHash",
    "kindLabel",
    "quickSettings",
    "screen",
    "view",
    "format",
  ])
    expect(text).not.toContain(inner)
})

it("a field computed by code tells its object, its type and its limits", async () => {
  const { model } = await compile(reportComputedFiles())
  const own = buildRuntimeCatalog(model!)
  const report = own.reports![0]!
  const field = describeReport(own, report).fields.find(
    ({ name }) => name === "segment"
  )!
  const item = report.fields.find(({ name }) => name === "item")!
  expect(field).toMatchObject({
    ...{ id: COMPUTED_FIELD, type: "String" },
    computed: {
      of: takenBy(item)[0]!.dimension,
      rule: expect.stringContaining("at most 4 such fields and 5000 objects"),
    },
  })
})

// Колонка носія цілі не несе, а відбору за скоупом потрібен `id`.
it("a field by the scope points at the root of its scope kind", () => {
  const [report] = catalog.reports!
  const [source] = report!.sources
  const carrier = catalog
    .registers!.find(({ id }) => id === source!.register)!
    .virtualTables.find(({ kind }) => kind === source!.virtualTable)!
    .columns.find(({ column }) => column === source!.scopeColumn)!
  const [field, ...fields] = report!.fields
  const from = [{ source: source!.id, attribute: carrier.name }]
  const core = createAgentCore({
    runtime: {
      catalog: {
        ...catalog,
        reports: [{ ...report!, fields: [{ ...field!, from }, ...fields] }],
      },
    } as unknown as CommandRuntime,
  })
  expect(core.describe({ report: reportRef(report!) }).fields[0]).toMatchObject(
    {
      type: carrier.type,
      ref: { kind: "Catalog", name: "Organization" },
    }
  )
})

// Мутація: форма виміру — агент відбирав би групу `id` товару.
it("a field through a reference has the form of the attribute, not of the dimension", async () => {
  const model = (await compile(reportPathFiles(["item", "description"]))).model!
  const own = buildRuntimeCatalog(model)
  const core = createAgentCore({
    runtime: { catalog: own } as unknown as CommandRuntime,
  })
  const field = core
    .describe({ report: reportRef(own.reports![0]!) })
    .fields.find(({ id }) => id === PATH_FIELD)!
  expect(field).toEqual({
    ...{ id: PATH_FIELD, name: "through", type: "String" },
    title: expect.anything() as unknown,
  })
})

// Агент знає лише описи: корінь, об'єкт за його `ref`, реквізит — і так далі.
// Мутації: `id` реквізиту немає; серед коренів — ресурс чи носій скоупу.
it("a path built from the descriptions alone passes the request", async () => {
  const { call } = agent()
  const { roots, path, variants } = await describeFlow()
  const [report] = catalog.reports!
  const register = catalog.registers!.find(
    ({ id }) => id === report!.sources[0]!.register
  )!
  const dimensions = register.fields.filter(({ role }) => role === "dimension")
  // За переліком не групують.
  expect(roots.map(({ id }) => id)).toEqual(
    dimensions.flatMap(({ id, array }) => (array === true ? [] : [id]))
  )
  expect(path).toMatch(/1 to 6 ids .*`ref`/)
  const attributeOf = async (object: MetadataRef, name: string) => {
    const { attributes } = (await done(
      call("describe", { object })
    )) as AgentObjectDescription
    return attributes.find((one) => one.name === name)!
  }
  const root = roots.find(({ name }) => name === "item")!
  const parent = await attributeOf(root.ref!, "parent")
  const sku = await attributeOf(parent.ref!, "itemSku")
  const field = [root, parent, sku].map(({ id }) => id).join("/")
  const settings = {
    ...variants[0]!.settings,
    parts: [{ rows: [{ field }] }],
  }
  const resolved = prepareReport(catalog, "user", {
    report: report!.id,
    settings,
  })
  if ("error" in resolved) throw new Error(JSON.stringify(resolved.error))
  expect(resolved.settings.parts[0]!.rows).toEqual([{ field }])
  expect(resolved.columns.get(field)).toMatchObject({ type: "String" })
})

it("names the period with its steps and the document, and the request takes them", async () => {
  const { fields, variants } = await describeFlow()
  const [report] = catalog.reports!
  const [period, recorder] = ["period", "recorder"].map((logicalName) => {
    const found = fields.find(({ name }) => name === logicalName)!
    expect(found.id).toBe(standardElementId(report!.id, { logicalName }))
    return found
  })
  expect(period).toMatchObject({ type: "Date", steps: REPORT_PERIOD_STEPS })
  expect(recorder).toMatchObject({
    type: "UUID",
    allowedTypes: [{ kind: "Document", name: "Sale" }],
  })
  expect(recorder).not.toHaveProperty("steps")
  // Налаштування лише з того, що назвав опис: форму значення теж.
  const { kind, name } = recorder!.allowedTypes![0]!
  const settings: ReportSettings = {
    ...variants[0]!.settings,
    parts: [
      {
        rows: [
          {
            field: period!.id,
            step: period!.steps![1]!,
            rows: [{ field: recorder!.id }],
          },
        ],
      },
    ],
    filters: [
      {
        where: {
          attribute: recorder!.id,
          op: "eq",
          value: { type: `${kind}.${name}`, id: report!.id },
        },
      },
    ],
  }
  expect(
    prepareReport(catalog, "user", { report: report!.id, settings })
  ).not.toHaveProperty("error")
})

it("does not name the document that the request would refuse", async () => {
  const without = structuredClone(catalog)
  without.objects = without.objects.filter((o) => o.name !== "Sale")
  const tools = createAgentToolCatalog({
    runtime: { catalog: without } as unknown as CommandRuntime,
  })
  const { fields } = (await done(
    tools.call(session, "describe", { report: FLOW })
  )) as AgentReportDescription
  const names = fields.map(({ name }) => name)
  expect(names).toContain("period")
  expect(names).not.toContain("recorder")
})

it("a report stands after the registers in the paged list", async () => {
  const offset = catalog.objects.length + catalog.registers!.length
  expect(await done(agent().call("describe", { offset }))).toMatchObject({
    objects: [],
    registers: [],
    reports: [{ report: FLOW }],
  })
})

describe("refusals", () => {
  it("an unknown report, by describe and by report, without a call of the runtime", async () => {
    const { spy, call } = agent()
    const report = { ...FLOW, name: "Ghost" }
    const { settings } = (await describeFlow()).variants[0]!
    for (const result of [
      call("describe", { report }),
      call("report", { report, settings }),
    ])
      expect(await refused(result)).toMatchObject({
        code: "catalog.unknown-object",
        outcome: "fix_input",
        hint: expect.stringContaining("`report`"),
      })
    expect(spy).not.toHaveBeenCalled()
  })

  it("two names in one describe", async () => {
    expect(
      await refused(agent().call("describe", { object: FLOW, report: FLOW }))
    ).toMatchObject({ code: "catalog.invalid-input", path: "report" })
  })

  it("a report over the size of an answer is refused whole", async () => {
    const { call } = agent(
      () => Promise.resolve({ ...VALUE, parts: Array(100).fill({}) } as never),
      200
    )
    const { settings } = (await describeFlow()).variants[0]!
    const r = await refused(call("report", { report: FLOW, settings }))
    expect(r).toMatchObject({
      code: "catalog.result-too-large",
      outcome: "fix_input",
      hint: expect.stringContaining("shorter period"),
    })
    expect(r).not.toHaveProperty("fate")
  })

  it.each([
    [LIMIT_REASONS.reportRecorderUnavailable, "outside the catalog"],
    [LIMIT_REASONS.reportRecorderBalance, "`eq` of one document"],
    [LIMIT_REASONS.reportRecorderBalance, "never in those of a field"],
    [LIMIT_REASONS.reportColumnsMeasure, "move this field to `rows`"],
    [LIMIT_REASONS.reportBlocksBalance, "one branch in `cols`"],
    [
      LIMIT_REASONS.reportBlocksBalance,
      "from `measures`, `order` and `filters`",
    ],
    [LIMIT_REASONS.reportFilterMixed, "into two"],
    [LIMIT_REASONS.reportPath, "`roots` of describe"],
    [LIMIT_REASONS.reportSameField, "Remove one of the two"],
    [LIMIT_REASONS.reportPairField, "Move `period` to a field of its own"],
    [LIMIT_REASONS.reportComputedFields, "at most 4"],
    [LIMIT_REASONS.reportComputedHost, "Remove the field"],
    [LIMIT_REASONS.reportComputedObjects, "at most 5000 records"],
    [LIMIT_REASONS.reportCrossings, "a branch of `cols` or a part"],
    [LIMIT_REASONS.tooManyGroups, "remove a field there"],
  ])("%s says what to change", async (reason, hint) => {
    const error = { code: "command.invalid", reason } as const
    const { call } = agent(() =>
      Promise.reject(new CommandFailure(error as never))
    )
    const { settings } = (await describeFlow()).variants[0]!
    expect(
      await refused(call("report", { report: FLOW, settings }))
    ).toMatchObject({ error: { reason }, hint: expect.stringContaining(hint) })
  })

  // Мутація: порада загального коду — «повтори», а довгий звіт не вкладеться знову.
  it("a report past the time of a read says what to remove", async () => {
    const { call } = agent(() =>
      Promise.reject(new CommandFailure({ code: "command.timeout" }))
    )
    const { settings } = (await describeFlow()).variants[0]!
    expect(
      await refused(call("report", { report: FLOW, settings }))
    ).toMatchObject({
      code: "command.timeout",
      outcome: "fix_input",
      hint: expect.stringMatching(
        /shorter period.*a part, a branch of `cols` or a field that stands beside others/
      ),
    })
  })

  it("a refusal of the runtime keeps its error and says how to narrow", async () => {
    const error = {
      code: "command.invalid",
      reason: LIMIT_REASONS.tooManyGroups,
      path: "settings.parts.0.rows",
      pathKind: "structural",
      object: FLOW,
    } as const
    const { call } = agent(() =>
      Promise.reject(new CommandFailure(error as never))
    )
    const { settings } = (await describeFlow()).variants[0]!
    expect(
      await refused(call("report", { report: FLOW, settings }))
    ).toMatchObject({
      code: "command.invalid",
      error,
      hint: expect.stringContaining("never cut"),
    })
  })
})
