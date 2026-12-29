import { beforeAll, describe, expect, it, vi } from "vitest"
import {
  applyChanges,
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  renameElement,
  type ElementTarget,
} from "simetra/compiler"
import {
  clientCatalogSchema,
  runtimeCatalogSchema,
  type ClientCatalog,
  type RuntimeCatalog,
  type RuntimeReport,
} from "simetra/model"
import { reportSection } from "../reports/catalog"
import { kitchenSink } from "./fixtures/kitchen-sink"
import { takenBy } from "./fixtures/report-path"
import { stockReportFiles } from "./fixtures/stock-report"
import { uuid } from "./helpers"

const form = vi.hoisted(() => ({ version: undefined as number | undefined }))
vi.mock("simetra/model", async (original) => {
  const model = await original<typeof import("simetra/model")>()
  return {
    ...model,
    get REPORT_FORM_VERSION() {
      return form.version ?? model.REPORT_FORM_VERSION
    },
  }
})

// Розділ `reports` каталогу (спека звітів §5.4) і `readHash` (§5.5). Звіт
// повної фікстури: каталог регістрів буває лише з функціями прав.

const REPORT_FILE = "reports/StockFlow/StockFlow.meta.json"
const SALE_FILE = "documents/Sale/Sale.meta.json"
const STOCK_FILE = "accumulation-registers/Stock/Stock.meta.json"

type Json = Record<string, unknown>
interface Loose extends Json {
  title: Json
  fields: Json[]
  measures: Json[]
  variants: Json[]
}
interface Stock extends Json {
  dimensions: Json[]
  resources: Json[]
}
interface Sale extends Json {
  posting: { movements: (Json & { fields: Json })[] }
}
interface Change {
  report?: (report: Loose) => void
  stock?: (stock: Stock) => void
  /** Документ, що пише рухи в регістр. */
  sale?: (sale: Sale) => void
}

function files({ report, stock, sale }: Change = {}): Map<string, string> {
  const found = kitchenSink()
  const edit = <T>(file: string, change: ((data: T) => void) | undefined) => {
    if (change === undefined) return
    const data = JSON.parse(found.get(file)!) as T
    change(data)
    found.set(file, JSON.stringify(data))
  }
  edit(REPORT_FILE, report)
  edit(STOCK_FILE, stock)
  edit(SALE_FILE, sale)
  return found
}

async function catalogs(found: Map<string, string>) {
  const result = await compile(found)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  const server = buildRuntimeCatalog(result.model!)
  return { server, client: buildClientCatalog(server, result.model!) }
}

const NO_LOOK: Change = {
  report: (r) => {
    delete r.quickSettings
    for (const variant of r.variants) {
      for (const key of ["screen", "view", "format"]) delete variant[key]
    }
  },
}

const reportOf = async (change: Change = {}): Promise<RuntimeReport> =>
  (await catalogs(files(change))).server.reports![0]!

let server: RuntimeCatalog
let client: ClientCatalog
let report: RuntimeReport
beforeAll(async () => {
  ;({ server, client } = await catalogs(files()))
  report = server.reports![0]!
})

const stock = () => server.registers!.find((r) => r.name === "Stock")!
const idOf = (list: readonly { id: string; name: string }[], name: string) =>
  list.find((e) => e.name === name)!.id
const field = (name: string) => idOf(report.fields, name)
const measure = (name: string) => idOf(report.measures, name)
const named = (name: string) => ({ type: "name", elementId: measure(name) })

describe("reports section of the runtime catalog", () => {
  it("describes the source by its register and virtual table", () => {
    expect(report).toMatchObject({
      name: "StockFlow",
      kindLabel: "stock_flow",
      scopeKind: stock().scopeKind,
    })
    expect(report.sources).toEqual([
      {
        id: report.sources[0]!.id,
        name: "stock",
        register: stock().id,
        virtualTable: "balanceAndTurnovers",
        scopeColumn: "org_id",
        publicRead: true,
        resources: [
          {
            resource: stock().fields.find((f) => f.name === "qty")!.id,
            balance: "qty",
            receipt: "qty_receipt",
            expense: "qty_expense",
          },
        ],
      },
    ])
  })

  it("names the column each field and aggregate takes", () => {
    const source = report.sources[0]!.id
    expect(report.fields.map(takenBy)).toEqual([
      [
        {
          ...{ source, attribute: "item", column: "item_id" },
          dimension: stock().fields.find((f) => f.name === "item")!.id,
        },
      ],
      // Носій скоупу.
      [{ source, attribute: "org", column: "org_id" }],
    ])
    const qty = stock().fields.find((f) => f.name === "qty")!.id
    expect(report.measures.slice(0, 2)).toMatchObject([
      { source, resource: qty, value: "opening", column: "qty_opening" },
      {
        source,
        value: "closing",
        column: "qty_closing",
        onlyBy: [field("item")],
      },
    ])
  })

  it("names the columns of every resource of the register, also one without a measure", async () => {
    const cost = uuid(700_500)
    const { server: wide } = await catalogs(
      files({
        stock: (s) => {
          s.resources.unshift({
            id: cost,
            name: "cost",
            physicalName: "cost",
            type: "Integer",
          })
        },
        sale: (d) => {
          d.posting.movements[0]!.fields.cost = "1"
        },
      })
    )
    const [source] = wide.reports![0]!.sources
    expect(source!.resources).toEqual([
      {
        resource: cost,
        balance: "cost",
        receipt: "cost_receipt",
        expense: "cost_expense",
      },
      report.sources[0]!.resources[0],
    ])
    const register = wide.registers!.find((r) => r.id === source!.register)!
    const columnsIn = (kind: string) =>
      register.virtualTables
        .find((t) => t.kind === kind)!
        .columns.map((c) => c.column)
    for (const resource of source!.resources) {
      if ("turnover" in resource) throw new Error("a balance is expected")
      expect(columnsIn("balance")).toContain(resource.balance)
      expect(columnsIn("turnoversByPeriod")).toEqual(
        expect.arrayContaining([resource.receipt, resource.expense])
      )
    }
  })

  it("a resource of a register of turnovers has one column", async () => {
    const { server: turnover } = await catalogs(
      files({
        report: (r) => {
          r.measures = [{ ...r.measures[0]!, value: "turnover" }]
          r.variants = [
            {
              ...r.variants[0]!,
              measures: [r.measures[0]!.name],
              order: undefined,
              format: undefined,
            },
          ]
        },
        stock: (s) => {
          s.registerType = "Turnover"
        },
        sale: (d) => {
          delete d.posting.movements[0]!.movementType
        },
      })
    )
    expect(turnover.reports![0]!.sources[0]).toMatchObject({
      virtualTable: "turnovers",
      resources: [
        {
          resource: report.sources[0]!.resources[0]!.resource,
          turnover: "qty",
        },
      ],
    })
  })

  it("carries a formula as a tree over measure ids", () => {
    // (closing - opening) / -opening * 100
    expect(report.measures[2]).toMatchObject({
      scale: 2,
      formula: {
        type: "binary",
        op: "*",
        left: {
          type: "binary",
          op: "/",
          left: {
            type: "binary",
            op: "-",
            left: named("closing"),
            right: named("opening"),
          },
          right: { type: "unary", op: "-", operand: named("opening") },
        },
        right: { type: "number", value: "100" },
      },
    })
  })

  it("carries variants as settings over ids, in the declared order", () => {
    const item = field("item")
    const company = field("company")
    const isNull = (attribute: string) => ({ attribute, op: "isNull" })
    expect(report.variants.map((v) => v.name)).toEqual(["main", "range"])
    expect(report.variants[0]).toMatchObject({
      period: { named: "thisMonth" },
      parts: [{ rows: [{ field: company, rows: [{ field: item }] }] }],
      measures: ["opening", "closing", "growth"].map(measure),
      filters: [
        {
          where: {
            attribute: company,
            op: "eq",
            value: "00000000-0000-4000-8000-000000000001",
          },
        },
        { where: { and: [isNull(item)] } },
        { where: { or: [isNull(item), isNull(company)] } },
        { where: { not: isNull(company) } },
      ],
      order: [{ by: measure("closing"), direction: "desc" }],
    })
    expect(report.variants[1]).toMatchObject({
      period: { from: "2026-01-01", to: null },
      parts: [
        {
          title: { en: "By month" },
          rows: [{ field: `${report.id}#period`, step: "month" }],
          cols: [{ field: `${report.id}#period`, step: "year" }],
          measures: [measure("opening")],
          order: [{ by: measure("opening"), direction: "asc" }],
          filters: [{ where: isNull(company) }],
        },
        {
          rows: [],
          cols: [{ field: company, rows: [{ field: item }] }],
          filters: [
            { where: { attribute: company } },
            { where: { and: [isNull(item)] } },
            { where: { or: [isNull(item)] } },
            { where: { not: isNull(company) } },
          ],
        },
      ],
    })
    expect(client.reports![0]!.variants[1]!.parts).toEqual(
      report.variants[1]!.parts
    )
  })

  it("carries the look of a variant over ids, and fills one that is not declared", async () => {
    const [main, range] = report.variants
    expect(report.quickSettings).toBe("strip")
    expect(main).toMatchObject({
      screen: [field("company")],
      view: { palette: "green", layout: "columns", total: "top" },
      format: [
        {
          when: { attribute: measure("growth"), op: "lt", value: "0" },
          style: "red",
        },
      ],
    })
    const plain = { palette: "blue", layout: "steps", total: "bottom" }
    const none = { screen: [], view: plain, format: [] }
    expect(range).toMatchObject(none)
    expect(client.reports![0]).toMatchObject({
      quickSettings: "strip",
      variants: [
        { screen: main!.screen, view: main!.view, format: main!.format },
        none,
      ],
    })
    expect((await reportOf(NO_LOOK)).quickSettings).toBe("panel")
  })

  // Мутації: каталог губить своє поля; лише корінь дерева; правила частини.
  it("carries what a part and a field have of their own over ids", async () => {
    const own = (by: string, attribute: string) => ({
      order: [{ by, direction: "desc" }],
      filters: [{ where: { not: { attribute, op: "isNull" } } }],
      format: [{ when: { attribute, op: "isNull" }, style: "highlight" }],
    })
    const partOf = (name: (one: string) => string) => ({
      rows: [
        {
          field: name("company"),
          rows: [
            { field: name("item"), ...own(name("opening"), name("item")) },
          ],
          ...own(name("closing"), name("company")),
        },
        { field: name("item"), with: [{ field: name("company") }] },
      ],
      format: own(name("item"), name("growth")).format,
    })
    const { server, client } = await catalogs(
      files({
        report: (r) => {
          r.variants[0]!.parts = [partOf((name) => name)]
        },
      })
    )
    const parts = [
      partOf((name) =>
        ["company", "item"].includes(name) ? field(name) : measure(name)
      ),
    ]
    for (const { reports } of [server, client])
      expect(reports![0]!.variants[0]!.parts).toEqual(parts)
  })

  it("leaves the flag off a register that is not read publicly", async () => {
    const closed = await reportOf({
      stock: (s) => {
        delete s.publicRead
      },
    })
    expect(closed.sources[0]).not.toHaveProperty("publicRead")
  })

  it("gives a field without a title the title of its dimension", async () => {
    const titled = await reportOf({
      stock: (s) => {
        s.dimensions[0]!.title = { en: "Goods" }
      },
    })
    expect(titled.fields[0]!.title).toEqual({ en: "Goods" })
    // Ресурс фікстури має назву, а показник без власної її не бере.
    expect(titled.measures[0]).not.toHaveProperty("title")
  })

  it("keeps the own title of a field over the title of its dimension", async () => {
    const titled = await reportOf({
      report: (r) => {
        r.fields[0]!.title = { en: "Article" }
      },
      stock: (s) => {
        s.dimensions[0]!.title = { en: "Goods" }
      },
    })
    expect(titled.fields[0]!.title).toEqual({ en: "Article" })
  })

  it("takes the scope from the report, not from its register", async () => {
    const open = await reportOf({
      report: (r) => {
        r.scope = "none"
      },
    })
    expect(open).not.toHaveProperty("scopeKind")
    // Регістр лишився скоупленим: інакше обидва джерела скоупу збіглися б.
    expect(open.sources[0]!.scopeColumn).toBe("org_id")
  })

  it("carries the description of the report", () => {
    expect(report.description).toEqual({
      uk: "StockFlow (uk)",
      en: "StockFlow (en)",
    })
  })

  it("keeps SQL names, the public flag and descriptions out of the client catalog", () => {
    const text = JSON.stringify(client.reports)
    for (const key of [
      "column",
      "scopeColumn",
      "virtualTable",
      "publicRead",
      "description",
      "resources",
    ]) {
      expect(text).not.toContain(`"${key}"`)
    }
    expect(text).not.toContain("qty_opening")
    expect(client.reports![0]!.measures).toHaveLength(3)
    expect(client.reports![0]!.readHash).toBe(report.readHash)
  })

  it("carries replaces to the client and leaves readHash as it was", async () => {
    const old = uuid(790_001)
    const found = await catalogs(
      files({
        report: (r) => {
          Object.assign(r.fields[0]!, { replaces: [old] })
          Object.assign(r.measures[0]!, { replaces: [uuid(790_002)] })
          Object.assign(r.measures[2]!, { replaces: [uuid(790_003)] })
        },
      })
    )
    for (const catalog of [found.server, found.client]) {
      const { fields, measures, readHash } = catalog.reports![0]!
      expect(fields.map((f) => f.replaces)).toEqual([[old], undefined])
      expect(measures.map((m) => m.replaces)).toEqual([
        [uuid(790_002)],
        undefined,
        [uuid(790_003)],
      ])
      expect(readHash).toBe(report.readHash)
    }
  })

  it("refuses a report whose source register is not in the catalog", () => {
    const path = "reports.0.sources.0.register"
    for (const [schema, catalog] of [
      [runtimeCatalogSchema, server],
      [clientCatalogSchema, client],
    ] as const) {
      const refused = schema.safeParse({ ...catalog, registers: [] })
      expect(refused.error?.issues.map((i) => i.path.join("."))).toContain(path)
    }
  })

  it("has no section in a project without rights functions", async () => {
    // Там регістр залишків не читається з каталогу, а звіт відмовляється до бази.
    const result = await compile(stockReportFiles())
    expect(buildRuntimeCatalog(result.model!)).not.toHaveProperty("reports")
  })
})

describe("readHash of a report", () => {
  const hashOf = async (change: Change) => (await reportOf(change)).readHash

  it.each<[string, Change]>([
    [
      "the formula",
      {
        report: (r) => {
          r.measures[2]!.formula = "closing - opening"
        },
      },
    ],
    [
      "the scale",
      {
        report: (r) => {
          r.measures[2]!.scale = 4
        },
      },
    ],
    [
      "onlyBy",
      {
        report: (r) => {
          r.measures[1]!.onlyBy = ["company"]
        },
      },
    ],
    [
      "the value of an aggregate",
      {
        report: (r) => {
          r.measures[0]!.value = "receipt"
        },
      },
    ],
    [
      "the dimension of a field",
      {
        report: (r) => {
          r.fields[0]!.from = { stock: "placeSku" }
        },
      },
    ],
    [
      "the scope of the report",
      {
        report: (r) => {
          r.scope = "none"
        },
      },
    ],
    [
      // Ті самі колонки й типи: хеш мусить бачити сам регістр.
      "the source register",
      {
        stock: (s) => {
          s.id = uuid(1)
        },
      },
    ],
  ])("changes with %s", async (_, change) => {
    expect(await hashOf(change)).not.toBe(report.readHash)
  })

  it("changes with the version of the form, though the report is the same", async () => {
    form.version = 1_000
    try {
      expect(await hashOf({})).not.toBe(report.readHash)
    } finally {
      form.version = undefined
    }
    expect(await hashOf({})).toBe(report.readHash)
  })

  // Стандартні поля звіт має без оголошення, тож їхня форма теж міняє запит.
  it("changes when the document is no longer available", async () => {
    const found = files({
      stock: (s) => {
        s.recorderTypes = [
          ...(s.recorderTypes as Json[]),
          { kind: "Document", name: "Receipt" },
        ]
      },
    })
    const register = { kind: "AccumulationRegister", name: "Stock" }
    const file = "documents/Receipt/Receipt.meta.json"
    found.set(
      file,
      JSON.stringify({
        ...(JSON.parse(found.get(file)!) as Json),
        registerMovements: [register],
        posting: {
          movements: [
            {
              register,
              source: "document",
              movementType: "Receipt",
              fields: { qty: "1", placeNote: "'x'", stockNote: "'x'" },
            },
          ],
        },
      })
    )
    const { model, diagnostics } = await compile(found)
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const receipt = model!.objects.find(
      (o) => o.kind === "Document" && o.name === "Receipt"
    )!.id
    const hash = (
      catalogCommands: NonNullable<typeof model>["catalogCommands"]
    ) =>
      buildRuntimeCatalog({ ...model!, catalogCommands }).reports![0]!.readHash
    const both = hash(model!.catalogCommands)
    // Мітка другого документа — форма значення пари.
    expect(both).not.toBe(report.readHash)
    const one = hash(
      model!.catalogCommands.filter((c) => c.objectId !== receipt)
    )
    expect(one).not.toBe(both)
    expect(one).not.toBe(report.readHash)
  })

  // Колонку періоду задає платформа, тож метадані її форми не змінять.
  it("changes with the shape of the period", async () => {
    const { model } = await compile(files())
    const hash = (period: string) =>
      reportSection(model!, server.registers!, {
        shapeOf: ({ name }) => (name === "period" ? period : name),
        publicReadOf: () => undefined,
        inCatalog: () => true,
        objects: server.objects,
        valueOf: () => {
          throw new Error("the report has no field computed by code")
        },
      }).reports![0]!.readHash
    expect(hash("date")).toBe(hash("date"))
    expect(hash("date")).not.toBe(hash("moment"))
  })

  it("changes with the type of a column a field takes", async () => {
    const onSku = (r: Loose) => {
      r.fields[0]!.from = { stock: "placeSku" }
    }
    const widened = await hashOf({
      report: onSku,
      stock: (s) => {
        s.dimensions.find((d) => d.name === "placeSku")!.length = 20
      },
    })
    expect(widened).not.toBe(await hashOf({ report: onSku }))
  })

  // Колонка підсумку цих чисел не має, а типове округлення формули — від них.
  it.each<[string, Json]>([
    ["scale", { scale: 2 }],
    ["precision", { precision: 12 }],
  ])("changes with the %s of a resource", async (_, change) => {
    const changed = await hashOf({
      stock: (s) => {
        Object.assign(s.resources[0]!, change)
      },
    })
    expect(changed).not.toBe(report.readHash)
  })

  it.each<[string, Change]>([
    [
      "titles",
      {
        report: (r) => {
          r.title = { en: "Flow" }
          r.fields[0]!.title = { en: "Goods" }
          r.measures[2]!.title = { en: "Growth" }
        },
      },
    ],
    ["the look and the quick settings", NO_LOOK],
    [
      "a variant",
      {
        report: (r) => {
          r.variants[0]!.period = { named: "today" }
        },
      },
    ],
  ])("stays with %s", async (_, change) => {
    expect(await hashOf(change)).toBe(report.readHash)
  })

  it("stays after a rename of a measure that formulas name", async () => {
    const source = files()
    const target: ElementTarget = {
      kind: "Report",
      name: "StockFlow",
      element: ["opening"],
    }
    const renamed = await renameElement(source, { target, newName: "start" })
    const changed = applyChanges(source, renamed.changes)
    expect(changed.get(REPORT_FILE)).toContain('"start"')
    const found = await catalogs(changed)
    expect(found.server.reports![0]!.readHash).toBe(report.readHash)
  })
})

describe("a report as an item of a subsystem", () => {
  const MENU = "subsystems/Menu/Menu.meta.json"
  const STOCK_FLOW = { kind: "Report", name: "StockFlow" }
  const withItem = (item: Json) =>
    files().set(
      MENU,
      JSON.stringify({
        id: uuid(990_001),
        kind: "Subsystem",
        name: "Menu",
        items: [item],
      })
    )

  it("goes to the client catalog by the id of the report", async () => {
    const { client } = await catalogs(
      withItem({ type: "object", object: STOCK_FLOW })
    )
    const menu = client.interface!.subsystems.find((s) => s.name === "Menu")
    expect(menu?.items).toEqual([
      { type: "object", object: client.reports![0]!.id },
    ])
  })

  // Звіт команд не має: мовчки прийнятий пункт меню не показав би ніде.
  it("has no commands, standard ones either", async () => {
    const { reports } = (await catalogs(files())).client
    const result = await compile(
      withItem({
        type: "command",
        object: STOCK_FLOW,
        command: `${reports![0]!.id}#command:create`,
      })
    )
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => [d.code, d.pointer])
    ).toEqual([["interface.subsystem-command-unknown", "/items/0/command"]])
  })
})
