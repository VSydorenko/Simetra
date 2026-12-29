import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  runtimeCatalogSchema,
  type ReportNode,
  type ReportSettings,
  type RuntimeCatalog,
  type RuntimeReport,
} from "simetra/model"
import { kitchenSink } from "../../compiler/__tests__/fixtures/kitchen-sink"
import { takenBy } from "../../compiler/__tests__/fixtures/report-path"
import { uuid } from "../../compiler/__tests__/helpers"
import { prepareReport, reportCrossing } from "../report"
import { nested } from "../../model/__tests__/report-tree"

// Звірка запиту звіту (спека звітів §5.3, кейс 13 — частина до бази).
// Фікстура — звіт повної фікстури (каталог регістрів буває лише з функціями
// прав); чого в ній немає (багато полів і агрегатів), тест дописує в каталог.

let compiled: RuntimeCatalog
beforeAll(async () => {
  const result = await compile(kitchenSink())
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  compiled = buildRuntimeCatalog(result.model!)
})

const reportOf = (catalog: RuntimeCatalog) => catalog.reports![0]!
const idOf = (list: readonly { id: string; name: string }[], name: string) =>
  list.find((e) => e.name === name)!.id
const field = (name: string) => idOf(reportOf(compiled).fields, name)
const measure = (name: string) => idOf(reportOf(compiled).measures, name)
const variantId = () => reportOf(compiled).variants[0]!.id
const UNKNOWN = uuid(999_999)
/** Значення відбору: обидва поля — посилання. */
const REF = uuid(999_001)

/** Додаткові поля (копії `item`) і агрегати з власними ресурсами. */
const extraField = (n: number) => uuid(800_000 + n)
const extraSum = (n: number) => uuid(810_000 + n)
const DERIVED = uuid(820_000)
const TWIN = uuid(820_001)

function wideCatalog(): RuntimeCatalog {
  const catalog = structuredClone(compiled)
  const report = reportOf(catalog)
  const item = report.fields.find((f) => f.name === "item")!
  for (let n = 0; n < 7; n++) {
    report.fields.push({ ...item, id: extraField(n), name: `extra${n}` })
  }
  const opening = report.measures.find((m) => m.name === "opening") as Extract<
    RuntimeReport["measures"][number],
    { column: string }
  >
  for (let n = 0; n < 20; n++) {
    report.measures.push({
      ...opening,
      id: extraSum(n),
      name: `sum${n}`,
      resource: uuid(830_000 + n),
    })
  }
  // Той самий агрегат, що й `sum0`, під іншим `id`.
  report.measures.push({
    ...opening,
    id: TWIN,
    name: "twin",
    resource: uuid(830_000),
  })
  report.measures.push({
    id: DERIVED,
    name: "derived",
    scale: 2,
    formula: {
      type: "binary",
      op: "/",
      left: { type: "name", elementId: extraSum(15) },
      right: {
        type: "unary",
        op: "-",
        operand: { type: "name", elementId: extraSum(16) },
      },
    },
  })
  return runtimeCatalogSchema.parse(catalog)
}

const settings = (change: Partial<ReportSettings> = {}): ReportSettings => ({
  variant: variantId(),
  period: { named: "today" },
  parts: [{ rows: [{ field: field("company") }] }],
  measures: [measure("opening")],
  ...change,
})

const run = (input: unknown, catalog: RuntimeCatalog = compiled) =>
  prepareReport(catalog, "user", {
    report: reportOf(compiled).id,
    settings: input,
  })

const resolved = (result: ReturnType<typeof prepareReport>) => {
  if ("error" in result) throw new Error(JSON.stringify(result.error))
  return result
}

/** Той самий звіт без жодного залишку. */
const turnovers = () => {
  const catalog = structuredClone(compiled)
  for (const m of reportOf(catalog).measures)
    if ("value" in m) m.value = "receipt"
  return catalog
}

/** Те, що читає оператор чисел: перетин перших ланцюгів рядків і колонок. */
const crossed = (result: ReturnType<typeof prepareReport>) => {
  const whole = resolved(result)
  const part = whole.parts[0]!
  return reportCrossing(whole, part, part.rows.chains[0]!, part.cols.chains[0]!)
}

const refusal = (path: string, reason?: string) => ({
  error: {
    code: "command.invalid",
    path,
    pathKind: "structural",
    ...(reason === undefined ? {} : { reason }),
    object: { kind: "Report", name: "StockFlow" },
  },
})

const groups = (...ids: string[]) => nested(...ids.map((id) => ({ field: id })))
const eq = (attribute: string, value: unknown = REF) => ({
  attribute,
  op: "eq" as const,
  value,
})

describe("prepareReport: the resolved form", () => {
  const variantBody = () => {
    const variant = reportOf(compiled).variants[0]!
    return {
      variant: variant.id,
      period: variant.period,
      parts: variant.parts,
      measures: variant.measures,
      filters: variant.filters as ReportSettings["filters"],
      order: variant.order,
    }
  }

  it("a variant by id and the same full settings resolve to one form", () => {
    // Без відборів і порядку у варіанті їх пропуск лишився б непоміченим.
    expect(variantBody().filters).not.toHaveLength(0)
    expect(variantBody().order).not.toHaveLength(0)
    const byId = prepareReport(compiled, "user", {
      report: reportOf(compiled).id,
      variant: variantId(),
    })
    // `columns` — функції над тим самим каталогом: рівність їх не порівняє.
    const formOf = (of: typeof byId) => ({ ...resolved(of), columns: null })
    expect(formOf(byId)).toStrictEqual(formOf(run(variantBody())))
  })

  it("names the source attributes and takes the components of derived measures", () => {
    const result = crossed(
      run(
        settings({
          parts: [{ rows: groups(field("company"), field("item")) }],
          measures: [measure("growth")],
          filters: [
            { where: { not: eq(field("company")) } },
            { where: { attribute: field("item"), op: "isNull" } },
          ],
          order: [{ by: measure("closing"), direction: "asc" }],
        })
      )
    )
    expect(result.groups).toEqual([
      { field: field("company"), attribute: "org" },
      { field: field("item"), attribute: "item" },
    ])
    expect(result.where).toStrictEqual({
      and: [{ not: eq("org") }, { attribute: "item", op: "isNull" }],
    })
    // `growth` = closing, opening; порядок — за оголошенням.
    expect(result.measures.map((m) => m.name)).toEqual([
      "opening",
      "closing",
      "growth",
    ])
    expect(result.table.kind).toBe(result.source.virtualTable)
    expect(result.register.name).toBe("Stock")
  })

  // Мутації: читачі беруть усі відбори; показник відбору не рахується.
  it("a filter by a measure is not a condition of the numbers, and its measure is counted", () => {
    const over = eq(measure("growth"), "1.5")
    const where = eq(field("company"))
    const whole = resolved(
      run(settings({ filters: [{ where: over }, { where }] }))
    )
    const result = whole.parts[0]!
    expect(result.where).toStrictEqual(eq("org"))
    expect(result.filters).toEqual([{ where }])
    expect(whole.settings.filters).toEqual([{ where: over }, { where }])
    expect(result.shown).toEqual([measure("opening")])
    expect(result.measures.map((m) => m.name)).toEqual([
      "opening",
      "closing",
      "growth",
    ])
    const { having } = result
    expect(having!.measures).toEqual([measure("growth")])
    const holds = (value: string | null) =>
      having!.holds({ [measure("growth")]: value })
    // Десяткове значення, а не текст.
    expect([holds("1.50"), holds("1"), holds(null)]).toEqual([
      true,
      false,
      false,
    ])
    expect(resolved(run(settings())).parts[0]).not.toHaveProperty("having")
  })

  it("refuses a filter that names a field and a measure", () => {
    const where = { or: [eq(field("company")), eq(measure("closing"), "1")] }
    expect(run(settings({ filters: [{ where }] }))).toEqual(
      refusal("settings.filters.0.where", "report-filter-mixed")
    )
  })

  it("one filter stays itself, no filters leave no condition", () => {
    const one = settings({ filters: [{ where: eq(field("company")) }] })
    expect(resolved(run(one)).parts[0]!.where).toStrictEqual(eq("org"))
    expect(resolved(run(settings())).parts[0]).not.toHaveProperty("where")
  })
})

// Мутації: відбір поля колонок губиться; у читання йде відбір за показником;
// документ у відборі поля не міняє джерела.
describe("prepareReport: a filter of a field by a field", () => {
  const item = () => ({ field: field("item") })
  const sale = { type: "Document.Sale", id: REF }
  const formed = (node: Partial<ReportNode>, catalog = compiled) =>
    run(
      settings({
        parts: [
          {
            rows: [{ field: field("company"), rows: [{ ...item(), ...node }] }],
            cols: [{ field: standard("period"), step: "month", ...node }],
          },
        ],
      }),
      catalog
    )

  it("stands in its group of the crossing over names of the source, not in the filter of the part", () => {
    const { groups, where } = crossed(
      formed({
        filters: [
          { where: eq(field("company")) },
          { where: { not: { attribute: field("item"), op: "isNull" } } },
        ],
      })
    )
    const own = {
      and: [eq("org"), { not: { attribute: "item", op: "isNull" } }],
    }
    expect(groups).toEqual([
      { field: field("company"), attribute: "org" },
      { ...item(), attribute: "item", where: own },
      {
        ...{ field: standard("period"), attribute: "period", step: "month" },
        where: own,
      },
    ])
    expect(where).toBeUndefined()
  })

  it("one by a measure alone is no condition of the numbers", () => {
    const by = { where: eq(measure("closing"), "1") }
    const rows = [{ ...item(), filters: [by] }]
    const { groups } = crossed(run(settings({ parts: [{ rows }] })))
    expect(groups).toEqual([{ ...item(), attribute: "item" }])
  })

  it("the document in it cuts the numbers by documents, and refuses a balance wherever it stands", () => {
    const filters = [{ where: { not: eq(standard("recorder"), sale) } }]
    const { time } = crossed(formed({ filters }, turnovers()))
    expect(time!.periodicity).toBe("recorder")
    expect(formed({ filters })).toEqual(
      refusal(
        "settings.parts.0.rows.0.rows.0.filters.0.where.not.attribute",
        "report-recorder-balance"
      )
    )
  })

  it("those of a declared variant act; its look goes to no request", () => {
    const catalog = structuredClone(compiled)
    const [variant] = reportOf(catalog).variants
    const when = {
      ...{ attribute: measure("closing"), op: "lt" as const },
      value: "0",
    }
    const filters = [{ where: eq(field("company")) }]
    variant!.parts = [
      { rows: [{ ...item(), filters, format: [{ when, style: "red" }] }] },
    ]
    expect(
      resolved(
        prepareReport(runtimeCatalogSchema.parse(catalog), "user", {
          report: reportOf(compiled).id,
          variant: variantId(),
        })
      ).settings.parts
    ).toEqual([{ rows: [{ ...item(), filters }] }])
  })
})

describe("prepareReport: refusals before the database", () => {
  const forbidden = { error: { code: "command.forbidden" } }

  it.each([
    ["an anonymous session over a publicly read register", "anonymous", true],
    ["a project without rights functions", "user", false],
  ] as const)("%s is forbidden", (_, session, rights) => {
    const catalog = structuredClone(compiled)
    reportOf(catalog).sources[0]!.publicRead = true
    if (!rights) delete catalog.rightsSnapshot
    const id = reportOf(compiled).id
    expect(
      prepareReport(catalog, session, { report: id, variant: variantId() })
    ).toEqual(forbidden)
    // Відмова не каже, чи звіт є.
    expect(
      prepareReport(catalog, session, { report: UNKNOWN, variant: UNKNOWN })
    ).toEqual(forbidden)
  })

  it("an unknown report names no object", () => {
    expect(
      prepareReport(compiled, "user", { report: UNKNOWN, variant: UNKNOWN })
    ).toEqual({
      error: {
        code: "command.invalid",
        path: "report",
        pathKind: "structural",
      },
    })
  })

  it.each<[string, object, string]>([
    ["an unknown variant", { variant: UNKNOWN }, "variant"],
    ["neither variant nor settings", {}, "variant"],
  ])("%s", (_, body, path) => {
    const report = reportOf(compiled).id
    expect(prepareReport(compiled, "user", { report, ...body })).toEqual(
      refusal(path)
    )
  })

  it("a variant and settings together", () => {
    expect(
      prepareReport(compiled, "user", {
        report: reportOf(compiled).id,
        variant: variantId(),
        settings: settings(),
      })
    ).toEqual(refusal("settings"))
  })

  it.each([
    ["not an object", 1],
    ["an unknown key", { report: UNKNOWN, variant: UNKNOWN, extra: 1 }],
    [
      "a throwing getter",
      {
        get report(): string {
          throw new Error("boom")
        },
      },
    ],
  ])("a request that is %s", (_, request) => {
    expect(prepareReport(compiled, "user", request)).toEqual({
      error: { code: "command.invalid" },
    })
  })

  it("settings with a throwing getter", () => {
    const hostile = {
      ...settings(),
      get parts(): never {
        throw new Error("boom")
      },
    }
    expect(run(hostile)).toEqual(refusal("settings"))
  })

  // Невідомий `id` — відмова скрізь: без відбору звіт показав би більше.
  it.each<[string, () => Partial<ReportSettings>, string]>([
    ["variant", () => ({ variant: UNKNOWN }), "settings.variant"],
    [
      "group",
      () => ({ parts: [{ rows: groups(field("item"), UNKNOWN) }] }),
      "settings.parts.0.rows.0.rows.0.field",
    ],
    [
      "measure id as a group",
      () => ({ parts: [{ rows: groups(measure("opening")) }] }),
      "settings.parts.0.rows.0.field",
    ],
    ["measure", () => ({ measures: [UNKNOWN] }), "settings.measures.0"],
    [
      "field id as a measure",
      () => ({ measures: [field("item")] }),
      "settings.measures.0",
    ],
    [
      "order member",
      () => ({ order: [{ by: UNKNOWN, direction: "asc" }] }),
      "settings.order.0.by",
    ],
    [
      "filter leaf",
      () => ({ filters: [{ where: eq(UNKNOWN) }] }),
      "settings.filters.0.where.attribute",
    ],
    [
      "filter leaf under or",
      () => ({
        filters: [{ where: { or: [eq(field("company")), eq(UNKNOWN)] } }],
      }),
      "settings.filters.0.where.or.1.attribute",
    ],
    [
      "filter leaf under not in the second filter",
      () => ({
        filters: [
          { where: eq(field("company")) },
          { where: { not: eq(UNKNOWN) } },
        ],
      }),
      "settings.filters.1.where.not.attribute",
    ],
  ])("refuses an unknown %s", (_, change, path) => {
    expect(run(settings(change()))).toEqual(refusal(path))
  })

  // Для ISO це дата, а Postgres року 0 не має.
  it.each(["from", "to"])("refuses the year 0000 in `%s`", (bound) => {
    const period = {
      from: "2026-01-01",
      to: "2026-01-31",
      [bound]: "0000-01-01",
    }
    expect(run(settings({ period }))).toEqual(
      refusal(`settings.period.${bound}`)
    )
    const first = { ...period, [bound]: "0001-01-01" }
    expect(resolved(run(settings({ period: first }))).settings.period).toEqual(
      first
    )
  })

  it("refuses a field that takes nothing from the source", () => {
    const catalog = structuredClone(compiled)
    takenBy(
      reportOf(catalog).fields.find((f) => f.name === "item")!
    )[0]!.source = UNKNOWN
    const item = field("item")
    for (const [change, path] of [
      [{ parts: [{ rows: groups(item) }] }, "settings.parts.0.rows.0.field"],
      [
        { filters: [{ where: eq(item) }] },
        "settings.filters.0.where.attribute",
      ],
      [{ order: [{ by: item, direction: "asc" }] }, "settings.order.0.by"],
    ] as const) {
      expect(run({ ...settings(), ...change }, catalog)).toEqual(refusal(path))
    }
  })

  it.each<[string, () => unknown, string, string?]>([
    [
      "an operator the field type does not take",
      () => ({ attribute: field("company"), op: "contains", value: "a" }),
      "settings.filters.0.where.op",
      "text-only",
    ],
    [
      "eq null",
      () => eq(field("company"), null),
      "settings.filters.0.where.value",
      "use-isNull",
    ],
    [
      "a value of another type",
      () => eq(field("company"), 1),
      "settings.filters.0.where.value",
    ],
    [
      "an operator the platform does not have",
      () => ({ attribute: field("company"), op: "like", value: "a" }),
      "settings.filters.0.where.op",
    ],
  ])("refuses %s", (_, where, path, reason) => {
    expect(run({ ...settings(), filters: [{ where: where() }] })).toEqual(
      refusal(path, reason)
    )
  })

  it.each<[string, () => Partial<ReportSettings>, string]>([
    [
      "a repeated measure",
      () => ({ measures: [measure("opening"), measure("opening")] }),
      "settings.measures.1",
    ],
    [
      "a repeated group",
      () => ({ parts: [{ rows: groups(field("item"), field("item")) }] }),
      "settings.parts.0.rows.0.rows.0.field",
    ],
    [
      "a repeated order member",
      () => ({
        order: [
          { by: field("item"), direction: "asc" },
          { by: field("item"), direction: "desc" },
        ],
      }),
      "settings.order.1.by",
    ],
    ["no measures", () => ({ measures: [] }), "settings.measures"],
    [
      "columns without a field",
      () => ({ parts: [{ rows: [], cols: [] }] }),
      "settings.parts.0.cols",
    ],
  ])("refuses %s", (_, change, path) => {
    expect(run(settings(change()))).toEqual(refusal(path))
  })
})

const standard = (name: string, report = reportOf(compiled).id) =>
  `${report}#${name}`

// Відмова та сама, що й до поля, якого немає: із ним звіт показав би ширше.
describe("prepareReport: a standard field of another report", () => {
  const recorder = () => standard("recorder", UNKNOWN)
  it.each<[string, () => Partial<ReportSettings>, string]>([
    [
      "a group",
      () => ({ parts: [{ rows: groups(recorder()) }] }),
      "parts.0.rows.0.field",
    ],
    [
      "a group by the period",
      () => ({
        parts: [
          {
            rows: [{ field: standard("period", UNKNOWN), step: "day" }],
          },
        ],
      }),
      "parts.0.rows.0.field",
    ],
    [
      "a filter",
      () => ({
        filters: [
          { where: { not: { attribute: recorder(), op: "isNull" as const } } },
        ],
      }),
      "filters.0.where.not.attribute",
    ],
    [
      "an order",
      () => ({ order: [{ by: recorder(), direction: "asc" }] }),
      "order.0.by",
    ],
  ])("%s", (_, change, path) => {
    expect(run(settings(change()))).toEqual(refusal(`settings.${path}`))
  })
})

describe("prepareReport: the period and the document", () => {
  const step = (of: "month" | "year") => ({
    field: standard("period"),
    step: of,
  })
  const recorder = () => ({ field: standard("recorder") })
  const list = (...of: ReportNode[]) =>
    ({ parts: [{ rows: nested(...of) }] }) as Partial<ReportSettings>
  const sale = (id = REF) => ({ type: "Document.Sale", id })
  /** `receipt` фікстура не має: оборот тут — `opening` з іншим значенням. */
  it("groups by a field with its step, over the turnovers by period", () => {
    const result = crossed(
      run(settings(list(step("year"), { field: field("item") }, step("month"))))
    )
    expect(result.groups).toEqual([
      { field: standard("period"), attribute: "period", step: "year" },
      { field: field("item"), attribute: "item" },
      { field: standard("period"), attribute: "period", step: "month" },
    ])
    expect(result.time).toMatchObject({
      table: { kind: "turnoversByPeriod" },
      periodicity: "month",
      step: "month",
    })
    expect(result.table.kind).toBe("balanceAndTurnovers")
    expect(result.balance).toBe(true)
  })

  it("the document in a group or a filter asks for the rows by document", () => {
    const of = (change: Partial<ReportSettings>) =>
      crossed(run(settings(change), turnovers()))
    expect(of(list(recorder(), step("year"))).time).toMatchObject({
      periodicity: "recorder",
      step: "year",
    })
    const filter = {
      attribute: standard("recorder"),
      op: "in" as const,
      value: [sale()],
    }
    const filtered = of({ filters: [{ where: { not: filter } }] })
    expect(filtered.time!.periodicity).toBe("recorder")
    expect(filtered.time).not.toHaveProperty("step")
    expect(filtered.balance).toBe(false)
    expect(filtered).not.toHaveProperty("document")
    expect(filtered.where).toEqual({
      not: { ...filter, attribute: "recorder" },
    })
    // Порядок за полем поза групами не діє, тож і джерела не міняє.
    const ordered = of({
      order: [{ by: standard("recorder"), direction: "asc" }],
    })
    expect(ordered).not.toHaveProperty("time")
  })

  it("a filter by one document stands apart from the rest", () => {
    const item = eq(field("item"))
    const held = resolved(
      run(
        settings({
          filters: [
            { where: { and: [eq(standard("recorder"), sale()), item] } },
          ],
        })
      )
    ).parts[0]!
    expect(held.document).toEqual({
      type: "Document.Sale",
      label: "sale",
      id: REF,
      rest: { and: [eq("item")] },
    })
    expect(held.where).toEqual({ and: [eq("recorder", sale()), eq("item")] })
    const alone = resolved(
      run(settings({ filters: [{ where: eq(standard("recorder"), sale()) }] }))
    ).parts[0]!
    expect(alone.document).toEqual({
      type: "Document.Sale",
      label: "sale",
      id: REF,
    })
  })

  it.each<[string, () => unknown, string, string?]>([
    [
      "a balance without one document",
      () => ({ attribute: standard("recorder"), op: "isNull" }),
      "attribute",
      "report-recorder-balance",
    ],
    ["a value that is not a document", () => eq(standard("recorder")), "value"],
    [
      "a document that does not write the register",
      () => eq(standard("recorder"), { type: "Document.Receipt", id: REF }),
      "value",
    ],
  ])("refuses %s", (_, where, path, reason) => {
    expect(run({ ...settings(), filters: [{ where: where() }] })).toEqual(
      refusal(`settings.filters.0.where.${path}`, reason)
    )
  })

  it("the order over a balance and a formula over one refuse alike", () => {
    const filters = [
      { where: { attribute: standard("recorder"), op: "isNull" as const } },
    ]
    const at = ["settings.filters.0.where.attribute", "report-recorder-balance"]
    const catalog = turnovers()
    const closing = reportOf(catalog).measures.find(
      (m) => m.name === "closing"
    )!
    if ("value" in closing) closing.value = "closing"
    const refusedWith = (change: Partial<ReportSettings>) =>
      run(settings({ filters, ...change }), catalog)
    expect(refusedWith({})).not.toHaveProperty("error")
    expect(
      refusedWith({ order: [{ by: measure("closing"), direction: "asc" }] })
    ).toEqual(refusal(at[0]!, at[1]))
    expect(refusedWith({ measures: [measure("growth")] })).toEqual(
      refusal(at[0]!, at[1])
    )
  })

  it("refuses a balance by periods of rows across two branches of columns", () => {
    const parts = [
      {
        rows: [step("month")],
        cols: [...groups(field("item")), ...groups(field("company"))],
      },
    ]
    expect(run(settings({ parts }))).toEqual(
      refusal("settings.parts.0.cols.1", "report-blocks-balance")
    )
    expect(run(settings({ parts }), turnovers())).not.toHaveProperty("error")
  })

  it("refuses the document that the catalog does not have", () => {
    const catalog = structuredClone(compiled)
    catalog.objects = catalog.objects.filter((o) => o.name !== "Sale")
    expect(run(settings(list(recorder())), catalog)).toEqual(
      refusal("settings.parts.0.rows.0.field", "report-recorder-unavailable")
    )
    const rest = resolved(run(settings(list(step("month"))), catalog))
    expect(rest.columns.has(standard("period"))).toBe(true)
    expect(rest.columns.has(standard("recorder"))).toBe(false)
  })
})

describe("prepareReport: what a part has of its own", () => {
  const parts = (...of: Partial<ReportSettings["parts"][number]>[]) => ({
    parts: of.map((one) => ({ rows: groups(field("company")), ...one })),
  })

  // Мутації: умови однієї частини бере друга; свій порядок додається.
  it("filters are added to the shared ones, an order and measures of filters stay in the part", () => {
    const [item, company] = [eq(field("item")), eq(field("company"))]
    const over = eq(measure("closing"), "1")
    const order = [{ by: measure("opening"), direction: "asc" as const }]
    const [first, second] = resolved(
      run(
        settings({
          ...parts({}, { filters: [{ where: item }, { where: over }], order }),
          filters: [{ where: company }],
          order: [{ by: measure("closing"), direction: "desc" }],
        })
      )
    ).parts
    expect(first).toMatchObject({
      ...{ where: eq("org") },
      rows: { nodes: [{ order: [{ by: measure("closing") }] }] },
      acting: [measure("closing")],
    })
    expect(first).not.toHaveProperty("having")
    expect(second).toMatchObject({
      where: { and: [eq("org"), eq("item")] },
      rows: { nodes: [{ order }] },
      having: { measures: [measure("closing")] },
    })
  })

  it("each part is held to its own document", () => {
    const by = (id: string) => ({
      filters: [
        {
          where: eq(standard("recorder"), { type: "Document.Sale", id }),
        },
      ],
    })
    const [one, two, all] = resolved(
      run(settings(parts(by(REF), by(UNKNOWN), {})))
    ).parts
    expect(one!.document!.id).toBe(REF)
    expect(two!.document!.id).toBe(UNKNOWN)
    expect(all).not.toHaveProperty("document")
  })

  it.each<[string, () => Partial<ReportSettings["parts"][number]>, string]>([
    [
      "an unknown member of the order",
      () => ({ order: [{ by: UNKNOWN, direction: "asc" }] }),
      "order.0.by",
    ],
    [
      "an unknown field of a filter",
      () => ({ filters: [{ where: { not: eq(UNKNOWN) } }] }),
      "filters.0.where.not.attribute",
    ],
    [
      "a value of another type",
      () => ({ filters: [{ where: eq(field("company"), 1) }] }),
      "filters.0.where.value",
    ],
    ["a title", () => ({ title: "Sales" }), ""],
  ])("refuses %s where it is written", (_, own, path) => {
    expect(run(settings(parts({}, own())))).toEqual(
      refusal(["settings.parts.1", path].filter(Boolean).join("."))
    )
  })
})

// Мутація: причину схеми загублено — людина дістала б голий шлях.
it("16 crossings are taken, one more is refused with its reason, at the part that passes the limit", () => {
  const leaves = (n: number, name: string) =>
    Array.from({ length: n }, () => ({ field: field(name) }))
  const parts = [
    { rows: leaves(4, "item"), cols: leaves(3, "company") },
    { rows: [] },
    { rows: leaves(3, "item") },
  ]
  expect(run(settings({ parts }))).not.toHaveProperty("error")
  expect(run(settings({ parts: [...parts, { rows: [] }] }))).toEqual(
    refusal("settings.parts.3", "report-crossings")
  )
})

it("a tree of 10,000 levels is refused in words, before the walk over it", () => {
  let rows: object[] = [{ field: field("item") }]
  for (let n = 1; n < 10_000; n++) rows = [{ field: field("item"), rows }]
  expect(run({ ...settings(), parts: [{ rows }] })).toEqual(
    refusal(`settings.parts.0.rows${".0.rows".repeat(6)}.0.field`)
  )
})

// За відкритого кінця місяць колонок спільний сусідам, тож рухи — з одного
// джерела: з місячних підсумків останній місяць міг би зникнути.
it("chains of one part read a balance with an open end from one source", () => {
  const month = { field: standard("period"), step: "month" as const }
  const recorder = { field: standard("recorder") }
  const periodicities = (to: string | null) => {
    const whole = resolved(
      run(
        settings({
          period: { from: null, to },
          parts: [
            {
              rows: groups(field("company")),
              cols: [{ ...month, rows: [recorder, { field: field("item") }] }],
            },
          ],
        })
      )
    )
    const part = whole.parts[0]!
    return part.cols.chains.map(
      (col) =>
        reportCrossing(whole, part, part.rows.chains[0]!, col).time!.periodicity
    )
  }
  expect(periodicities(null)).toEqual(["recorder", "recorder"])
  expect(periodicities("2026-01-31")).toEqual(["recorder", "month"])
})

// Мутація: сусіди поза місяцем теж тягнуть своє джерело — звіт без спільного
// місяця мусить читати те саме, що й сам-один.
it("rows share the periods only with siblings inside one period", () => {
  const month = { field: standard("period"), step: "month" as const }
  const item = { field: field("item") }
  const recorder = { field: standard("recorder") }
  const read = (rows: ReportNode[], to: string | null = null) => {
    const whole = resolved(
      run(settings({ period: { from: null, to }, parts: [{ rows }] }))
    )
    const part = whole.parts[0]!
    return part.rows.chains.map((row) => {
      const { time, sharesPeriods } = reportCrossing(
        whole,
        part,
        row,
        part.cols.chains[0]!
      )
      return [time?.periodicity, sharesPeriods]
    })
  }
  const inside = [{ ...month, rows: [item, recorder] }]
  expect(read(inside)).toEqual([
    ["recorder", true],
    ["recorder", true],
  ])
  expect(read(inside, "2026-01-31")).toEqual([
    ["month", false],
    ["recorder", false],
  ])
  expect(read([{ ...month, rows: [item] }, recorder])).toEqual([
    ["month", false],
    ["recorder", false],
  ])
  expect(read([{ ...item, rows: [month, recorder] }])).toEqual([
    ["month", false],
    ["recorder", false],
  ])
})

describe("prepareReport: own measures of the part", () => {
  const part = (measures: string[]) => ({
    parts: [{ rows: groups(field("company")), measures }],
  })
  it("replace the shared ones, and are judged like them", () => {
    const { shown, measures } = crossed(
      run(settings(part([measure("closing")])))
    )
    expect(shown).toEqual([measure("closing")])
    expect(measures.map(({ id }) => id)).toEqual([measure("closing")])
    expect(run(settings(part([UNKNOWN])))).toEqual(
      refusal("settings.parts.0.measures.0")
    )
  })
})

describe("prepareReport: limits", () => {
  const range = <T>(n: number, of: (i: number) => T) =>
    Array.from({ length: n }, (_, i) => of(i))
  const sums = (n: number) => range(n, extraSum)
  const orderBy = (ids: string[]) =>
    ids.map((by) => ({ by, direction: "asc" as const }))
  const nodes = (n: number) => ({
    // Корінь `and` — теж вузол.
    filters: [{ where: { and: range(n - 1, () => eq(field("company"))) } }],
  })

  const filtered = () => ({
    rows: [],
    filters: [{ where: eq(field("company")) }],
  })

  it.each<
    [
      string,
      () => Partial<ReportSettings>,
      () => Partial<ReportSettings>,
      string,
    ]
  >([
    [
      "6 fields one inside another",
      () => ({ parts: [{ rows: groups(...range(6, extraField)) }] }),
      () => ({ parts: [{ rows: groups(...range(7, extraField)) }] }),
      `settings.parts.0.rows${".0.rows".repeat(6)}.0.field`,
    ],
    [
      "4 leaves",
      () => ({
        parts: [{ rows: range(4, () => ({ field: field("item") })) }],
      }),
      () => ({
        parts: [{ rows: range(5, () => ({ field: field("item") })) }],
      }),
      "settings.parts.0.rows",
    ],
    [
      "64 nodes of the shared filters with those of a part",
      () => ({ ...nodes(62), parts: [filtered()] }),
      () => ({ ...nodes(63), parts: [filtered()] }),
      "settings.parts.0.filters",
    ],
    [
      "16 aggregates with the order and the filters of a part",
      () => ({
        measures: sums(14),
        parts: [
          { rows: [], order: orderBy([extraSum(14)]) },
          { rows: [], filters: [{ where: eq(extraSum(15), "1") }] },
        ],
      }),
      () => ({
        measures: sums(16),
        parts: [
          { rows: [], measures: sums(1) },
          { rows: [], order: orderBy([extraSum(16)]) },
        ],
      }),
      "settings.measures",
    ],
    [
      "16 measures",
      // Двійник `sum0` не додає агрегата: тут межа самих показників.
      () => ({ measures: [...sums(15), TWIN] }),
      () => ({ measures: [...sums(16), TWIN] }),
      "settings.measures",
    ],
    [
      "4 order members",
      () => ({ order: orderBy(range(4, extraField)) }),
      () => ({ order: orderBy(range(5, extraField)) }),
      "settings.order",
    ],
    [
      "64 nodes of the filters together",
      () => nodes(64),
      () => nodes(65),
      "settings.filters",
    ],
    [
      "16 aggregates with the components of a formula",
      () => ({ measures: [...sums(14), DERIVED] }),
      () => ({ measures: [...sums(15), DERIVED] }),
      "settings.measures",
    ],
    [
      "16 aggregates with the measures of order",
      () => ({ measures: sums(15), order: orderBy([extraSum(15)]) }),
      () => ({ measures: sums(16), order: orderBy([extraSum(16)]) }),
      "settings.measures",
    ],
    [
      "16 aggregates with the measures of filters",
      () => ({
        measures: sums(15),
        filters: [{ where: eq(extraSum(15), "1") }],
      }),
      () => ({
        measures: sums(16),
        filters: [{ where: eq(extraSum(16), "1") }],
      }),
      "settings.measures",
    ],
    [
      "16 aggregates, two measures of one counted once",
      () => ({ measures: sums(15), order: orderBy([TWIN, extraSum(15)]) }),
      () => ({ measures: sums(15), order: orderBy([DERIVED]) }),
      "settings.measures",
    ],
  ])("takes %s and refuses one more", (_, within, over, path) => {
    const catalog = wideCatalog()
    expect(run(settings(within()), catalog)).not.toHaveProperty("error")
    expect(run(settings(over()), catalog)).toEqual(refusal(path))
  })
})
