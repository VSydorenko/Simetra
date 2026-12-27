import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  compile,
  deleteElement,
  renameElement,
  type ElementTarget,
} from "simetra/compiler"
import { SUM_MAX } from "simetra/model"
import { reportDiagnostics, reportFieldKey } from "../reports/checks"
import { buildRuntimeCatalog, registerDescriptions } from "../runtime-catalog"
import { kitchenSink } from "./fixtures/kitchen-sink"
import { REPORT_FILE, stockReportFiles } from "./fixtures/stock-report"
import { uuid } from "./helpers"

// `period` і `recorder` рушій ще не бере, і `report.unsupported` закрив би
// собою решту їхніх перевірок: тут його рядки знімаються вибірково.
const engine = vi.hoisted(() => ({ time: false }))
vi.mock("simetra/model", async (original) => {
  const model = await original<typeof import("simetra/model")>()
  return {
    ...model,
    unsupportedReportSettings: (
      ...args: Parameters<typeof model.unsupportedReportSettings>
    ) =>
      model
        .unsupportedReportSettings(...args)
        .filter(
          ({ feature }) =>
            !engine.time || (feature !== "period" && feature !== "recorder")
        ),
  }
})

// Перевірки оголошення звіту (спека звітів §5.1–§5.3): по випадку на код, з
// місцем. Невідомі імена — `report-references.test.ts`, межі самої форми —
// `report-schema.test.ts`.

const STOCK_FILE = "accumulation-registers/Stock/Stock.meta.json"
const RECEIPT_FILE = "documents/Receipt/Receipt.meta.json"

type Item = Record<string, unknown>

/** Ширший за фікстуру вигляд: кейс пише те, чого в ній немає. */
interface Report {
  scope?: string
  sources: { name: string; object: { kind: string; name: string } }[]
  fields: { from: Record<string, string> }[]
  measures: Item[]
  variants: { measures: string[]; order: Item[]; filters: Item[] }[]
}
interface Register {
  dimensions: Item[]
  resources: (Item & { name: string })[]
}
interface Receipt {
  posting: { movements: { fields: Record<string, string> }[] }
}
type Change = (report: Report) => void
type FileChange = (register: Register) => void

function files(change: Change = () => {}, register?: FileChange) {
  const found = stockReportFiles((report) =>
    change(report as unknown as Report)
  )
  if (register !== undefined) {
    const data = JSON.parse(found.get(STOCK_FILE)!) as Register
    register(data)
    found.set(STOCK_FILE, JSON.stringify(data))
    // Рух мусить заповнити кожен вимір і ресурс регістра.
    const receipt = JSON.parse(found.get(RECEIPT_FILE)!) as Receipt
    for (const resource of data.resources) {
      receipt.posting.movements[0]!.fields[resource.name] ??= "1"
    }
    found.set(RECEIPT_FILE, JSON.stringify(receipt))
  }
  return found
}

async function refusals(change: Change, register?: FileChange) {
  const { diagnostics } = await compile(files(change, register))
  return diagnostics
    .filter((d) => d.severity === "error")
    .map(({ code, file, pointer }) => ({ code, file, pointer }))
}

const at = (code: string, pointer: string) => ({
  code,
  file: REPORT_FILE,
  pointer,
})

const formula =
  (text: string, scale?: number): Change =>
  (r) => {
    r.measures[3] = { ...r.measures[3], formula: text, scale }
  }

const filter =
  (where: unknown): Change =>
  (r) => {
    r.variants[0]!.filters = [{ where }]
  }

const inVariant =
  (patch: object): Change =>
  (r) => {
    Object.assign(r.variants[0]!, patch)
  }
const rows = [{ groups: [{ field: "warehouse" }] }]
const recorder = { field: "recorder" }

const WHERE = "/variants/0/filters/0/where"
const GROWTH = "/measures/3/formula"

describe("report checks", () => {
  it.each<[string, Change, string, string]>([
    [
      "a source that is not an accumulation register",
      (r) => {
        r.sources[0]!.object = { kind: "Catalog", name: "Organization" }
      },
      "report.source-kind",
      "/sources/0/object",
    ],
    [
      "a source of another scope kind",
      (r) => {
        r.scope = "user"
      },
      "report.source-scope",
      "/sources/0/object",
    ],
    [
      "a field that takes nothing from the source",
      (r) => {
        r.fields[1]!.from = {}
      },
      "report.field-unknown",
      "/fields/1/from",
    ],
    [
      "the same when the source is named like a member of every object",
      (r) => {
        r.sources[0]!.name = "toString"
        r.fields = r.fields.map((f) => ({
          ...f,
          from: { toString: f.from.stock! },
        }))
        r.fields[0]!.from = {}
        for (const measure of r.measures) {
          if ("source" in measure) measure.source = "toString"
        }
      },
      "report.field-unknown",
      "/fields/0/from",
    ],
    [
      "a value the register does not have",
      (r) => {
        r.measures[0]!.value = "turnover"
      },
      "report.measure-value",
      "/measures/0/value",
    ],
    [
      "a measure named by a word of the grammar, in any case",
      (r) => {
        r.measures.push({ id: uuid(700_030), name: "cOunt", formula: "1" })
      },
      "report.name-reserved",
      "/measures/4/name",
    ],
    [
      "a formula that does not parse",
      formula("opening +", 4),
      "report.formula-syntax",
      GROWTH,
    ],
    [
      "a comparison in a formula",
      formula("opening = 1"),
      "report.formula-operation",
      GROWTH,
    ],
    [
      "a form of movements in a formula",
      formula("sum(goods.qty)"),
      "report.formula-operation",
      GROWTH,
    ],
    [
      "a product of two measures",
      formula("opening * closing"),
      "report.formula-operation",
      GROWTH,
    ],
    [
      "a division by a literal zero",
      formula("opening / -(0.0)", 2),
      "report.formula-operation",
      GROWTH,
    ],
    [
      "a measure that depends on itself",
      formula("growth + 1"),
      "report.formula-cycle",
      GROWTH,
    ],
    [
      "a division without scale",
      formula("opening / closing"),
      "report.formula-scale",
      GROWTH,
    ],
    [
      "an operator the type of the field does not take",
      filter({ attribute: "company", op: "contains", value: "a" }),
      "interface.condition-operator",
      `${WHERE}/op`,
    ],
    [
      "a value that is not of the type of the scope carrier",
      filter({ attribute: "company", op: "eq", value: "a" }),
      "interface.condition-value",
      `${WHERE}/value`,
    ],
    [
      "an object instead of a scalar",
      filter({ attribute: "warehouse", op: "eq", value: { a: 1 } }),
      "interface.condition-value",
      `${WHERE}/value`,
    ],
    [
      "an operator the platform does not have, deep in the tree",
      filter({
        or: [{ not: { attribute: "warehouse", op: "like", value: "a" } }],
      }),
      "condition.operator-unknown",
      `${WHERE}/or/0/not/op`,
    ],
    [
      "a field named like a standard one",
      (r) => {
        Object.assign(r.fields[2]!, { name: "recorder" })
        r.variants[0]!.filters = []
      },
      "report.name-reserved",
      "/fields/2/name",
    ],
    [
      "a measure named like a standard field",
      (r) => {
        r.measures.push({ id: uuid(700_030), name: "period", formula: "1" })
      },
      "report.name-reserved",
      "/measures/4/name",
    ],
    ...(
      [
        ["a second part", { parts: [{ rows }, { rows }] }, "parts/1"],
        [
          "columns",
          { parts: [{ rows, cols: [{ groups: [{ field: "product" }] }] }] },
          "parts/0/cols",
        ],
        [
          "a second block of rows",
          { parts: [{ rows: [...rows, ...rows] }] },
          "parts/0/rows/1",
        ],
        [
          "a group by the document",
          { parts: [{ rows: [{ groups: [recorder] }] }] },
          "parts/0/rows/0/groups/0/field",
        ],
        [
          "a group by the period",
          {
            parts: [{ rows: [{ groups: [{ field: "period", step: "day" }] }] }],
          },
          "parts/0/rows/0/groups/0/field",
        ],
        [
          "a filter by the document",
          { filters: [{ where: { attribute: "recorder", op: "isNull" } }] },
          "filters/0/where/attribute",
        ],
        [
          "an order by the period",
          { order: [{ by: "period", direction: "asc" }] },
          "order/0/by",
        ],
        [
          "the document among the quick settings",
          { screen: ["recorder"] },
          "screen/0",
        ],
        [
          "a rule of look over the document",
          {
            format: [
              { when: { attribute: "recorder", op: "isNull" }, style: "red" },
            ],
          },
          "format/0/when/attribute",
        ],
      ] as [string, object, string][]
    ).map(([name, patch, at]): [string, Change, string, string] => [
      `${name}, which the engine does not form yet`,
      inVariant(patch),
      "report.unsupported",
      `/variants/0/${at}`,
    ]),
    [
      "a rule of look with a text for a measure",
      inVariant({
        format: [
          {
            when: { attribute: "growth", op: "lt", value: "low" },
            style: "red",
          },
        ],
      }),
      "interface.condition-value",
      "/variants/0/format/0/when/value",
    ],
  ])("%s", async (_, change, code, pointer) => {
    const { diagnostics } = await compile(files(change))
    const errors = diagnostics.filter((d) => d.severity === "error")
    expect(errors).toEqual([expect.objectContaining(at(code, pointer))])
    expect(errors[0]!.hint).toBeTruthy()
  })

  it.each<[string, string, number]>([
    ["report.formula-syntax", "opening +", 9],
    ["report.formula-operation", "opening + null", 10],
    ["report.formula-operation", "1 + opening * closing", 4],
    ["report.formula-operation", "opening / (0)", 10],
  ])("%s names the offset in %s", async (code, text, offset) => {
    const { diagnostics } = await compile(files(formula(text, 2)))
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code,
        params: expect.objectContaining({ offset }),
      })
    )
  })

  // Регістр без запису клієнтського каталогу (жоден реєстратор не є записом)
  // перевірки звіту однаково мусять описати.
  it("describes a source register the client catalog leaves out", async () => {
    const { model } = await compile(files())
    const bare = { ...model!, catalogCommands: [] }
    expect(buildRuntimeCatalog(bare).registers).toBeUndefined()
    expect(registerDescriptions(bare).map((r) => r.name)).toEqual(["Stock"])
  })

  it("a dimension that cannot be grouped by", async () => {
    expect(
      await refusals(
        () => {},
        (register) => {
          register.dimensions[1] = {
            id: register.dimensions[1]!.id,
            name: "product",
            physicalName: "product",
            type: "String",
            length: 8,
            array: true,
          }
        }
      )
    ).toEqual([at("report.field-type", "/fields/1/from/stock")])
  })

  // Два поля з одним ключем дали б у групуванні одну колонку двічі; назви
  // полів різні, тож їх не рятують ні ім'я, ні підписи.
  it("a second field with the same from is refused at the second", async () => {
    expect(
      await refusals((r) => {
        r.fields.push({
          id: uuid(700_031),
          name: "again",
          title: { en: "Another title" },
          description: { en: "Another description" },
          from: { stock: "product" },
        } as Report["fields"][number])
      })
    ).toEqual([at("report.duplicate", "/fields/3/from")])
  })

  // Шлях через реквізит і кілька джерел компілятор поки не приймає, тож
  // ключ судиться сам.
  it("the key of a field is its whole from, whatever the order of sources", () => {
    const key = (from: Record<string, string | string[]>) =>
      reportFieldKey({ from })
    expect(key({ a: "x", b: "y" })).toBe(key({ b: "y", a: "x" }))
    expect(key({ a: "x", b: "y" })).not.toBe(key({ a: "x", b: "z" }))
    expect(key({ a: "x" })).not.toBe(key({ a: ["x"] }))
    expect(key({ a: ["x", "y"] })).not.toBe(key({ a: ["y", "x"] }))
  })

  it("each measure of a cycle is named", async () => {
    expect(
      await refusals((r) => {
        formula("other + 1")(r)
        r.measures.push({
          id: uuid(700_030),
          name: "other",
          formula: "growth - 1",
        })
      })
    ).toEqual([
      at("report.formula-cycle", GROWTH),
      at("report.formula-cycle", "/measures/4/formula"),
    ])
  })

  // Складники формул рахуються в межу різних агрегатів, хоч показників у
  // варіанті один; `ordered` — скільки з них названо лише в `order`.
  it.each([
    [SUM_MAX, 0, []],
    [SUM_MAX + 1, 0, [at("report.limits", "/variants/0/measures")]],
    [SUM_MAX, 1, []],
    [SUM_MAX + 1, 1, [at("report.limits", "/variants/0/measures")]],
  ])(
    "a variant over %i different aggregates, %i of them only in order",
    async (count, ordered, expected) => {
      const values = ["opening", "receipt", "expense", "closing"]
      const names = Array.from({ length: count }, (_, i) => `a${i}`)
      expect(
        await refusals(
          (r) => {
            r.measures = [
              ...names.map((name, i) => ({
                id: uuid(701_000 + i),
                name,
                source: "stock",
                resource: `r${Math.floor(i / values.length)}`,
                value: values[i % values.length],
              })),
              {
                id: uuid(702_000),
                name: "total",
                formula: names.slice(ordered).join(" + "),
              },
            ]
            r.variants[0]!.measures = ["total"]
            r.variants[0]!.order = names
              .slice(0, ordered)
              .map((by) => ({ by, direction: "asc" }))
          },
          (register) => {
            for (let i = 0; i < 5; i++) {
              register.resources.push({
                id: uuid(703_000 + i),
                name: `r${i}`,
                physicalName: `r${i}`,
                type: "Integer",
              })
            }
          }
        )
      ).toEqual(expected)
    }
  )

  it("a constant side of a product and a scaled division pass", async () => {
    expect(
      await refusals(formula("-(2 * 3) * opening / closing + 1 / 2", 4))
    ).toEqual([])
  })

  it("a filter by the scope carrier takes its identifier", async () => {
    expect(
      await refusals(filter({ attribute: "company", op: "eq", value: uuid(1) }))
    ).toEqual([])
  })

  it("a missing scope of a report asks who reads it", async () => {
    const { diagnostics } = await compile(
      files((r) => {
        delete r.scope
      })
    )
    expect(
      diagnostics.find((d) => d.code === "scope.declaration-missing")
    ).toMatchObject({
      file: REPORT_FILE,
      params: { choice: "readers" },
      hint: expect.stringContaining("who reads the report"),
    })
  })

  it("a name taken elsewhere is not advised to be declared again", async () => {
    const { diagnostics } = await compile(
      files((r) => {
        r.variants[0]!.measures = ["warehouse"]
      })
    )
    const [found] = diagnostics.filter((d) => d.code === "report.name-unknown")
    expect(found!.hint).toContain("declare another name")
    expect(found!.hint).not.toContain('declare "warehouse"')
  })
})

// Без цих помилок перейменування лишало б старе ім'я у формулі, а видалення
// показника проходило б: у такому звіті імен індекс не бачить.
describe("operations over a report the checks refuse", () => {
  const measure: ElementTarget = {
    kind: "Report",
    name: "StockFlow",
    element: ["openingCost"],
  }

  it.each<[string, Change, string]>([
    [
      "with a formula that does not parse",
      formula("openingCost +", 4),
      "report.formula-syntax",
    ],
    [
      "over a source of a wrong kind",
      (r) => {
        r.sources[0]!.object = { kind: "Catalog", name: "Organization" }
      },
      "report.source-kind",
    ],
  ])("%s: rename and delete refuse", async (_, change, code) => {
    const source = files(change)
    for (const result of [
      await renameElement(source, { target: measure, newName: "cost" }),
      await deleteElement(source, { target: measure }),
    ]) {
      expect(result.ok).toBe(false)
      expect(result.changes).toEqual([])
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({ code, file: REPORT_FILE })
      )
    }
  })
})

describe("the scale of a derived measure", () => {
  /** Похідні після `raw` — агрегата над `cost`, що має лише `precision` чи нічого. */
  const scaleRefusals = async (
    derived: Record<string, { formula: string; scale?: number }>,
    precision?: number
  ) => {
    const names = Object.keys(derived)
    const { diagnostics } = await compile(
      files(
        (r) => {
          const raw = {
            ...r.measures[0],
            id: uuid(700_040),
            name: "raw",
            resource: "cost",
            value: "receipt",
          }
          r.measures.splice(
            3,
            r.measures.length,
            raw,
            ...names.map((name, i) => ({
              id: uuid(700_050 + i),
              name,
              ...derived[name],
            }))
          )
          for (const variant of r.variants) {
            variant.measures = ["raw"]
            variant.order = []
          }
        },
        (register) => {
          const cost = register.resources.find((x) => x.name === "cost")!
          cost.type = "Numeric"
          if (precision !== undefined) cost.precision = precision
        }
      )
    )
    return diagnostics
      .filter((d) => d.severity === "error")
      .map(({ code, pointer, params }) => {
        const [, , index, member] = pointer.split("/")
        return [code, names[Number(index) - 4], member, params?.component]
      })
  }

  it("a measure over a resource without a scale demands it, also through a nested one", async () => {
    const derived = {
      up: { formula: "raw * 2" },
      nested: { formula: "opening + up" },
      own: { formula: "raw * 2", scale: 2 },
      // Складник зі своїм масштабом.
      above: { formula: "own + opening" },
      other: { formula: "opening * 2" },
    }
    const refused = (name: string) => [
      "report.formula-scale",
      name,
      "formula",
      "raw",
    ]
    expect(await scaleRefusals(derived)).toEqual([
      refused("up"),
      refused("nested"),
    ])
    // Сама точність — це масштаб нуль.
    expect(await scaleRefusals(derived, 12)).toEqual([])
  })

  it("a division over such a resource is refused once, as a division", async () => {
    expect(
      await scaleRefusals({ ratio: { formula: "raw / opening" } })
    ).toEqual([["report.formula-scale", "ratio", "formula", undefined]])
  })

  it("30 decimal places are the limit", async () => {
    const scale = (value: number) =>
      scaleRefusals({ up: { formula: "raw * 2", scale: value } })
    expect(await scale(30)).toEqual([])
    expect(await scale(31)).toEqual([
      ["report.formula-scale", "up", "scale", undefined],
    ])
  })
})

describe("the period and the document of a variant", () => {
  beforeEach(() => {
    engine.time = true
  })
  afterEach(() => {
    engine.time = false
  })
  const document = { type: "Document.Receipt", id: uuid(1) }
  const is = (value: unknown = document) => ({
    attribute: "recorder",
    op: "eq",
    value,
  })
  const groups = [{ field: "period", step: "month" }, recorder]

  it("passes with a balance and one document", async () => {
    const parts = [{ rows: [{ groups }] }]
    expect(await refusals(inVariant({ parts }))).toEqual([])
    expect(
      await refusals(inVariant({ parts, filters: [{ where: is() }] }))
    ).toEqual([])
  })

  it.each<[string, object, object[]]>([
    [
      "a balance with a filter that holds no document",
      { filters: [{ where: { or: [is(), is()] } }] },
      [
        at("report.recorder-balance", `${WHERE}/or/0/attribute`),
        at("report.recorder-balance", `${WHERE}/or/1/attribute`),
      ],
    ],
    [
      "a formula over a balance",
      { measures: ["growth"], order: [], filters: [{ where: { not: is() } }] },
      [at("report.recorder-balance", `${WHERE}/not/attribute`)],
    ],
    [
      "a value that is not a document",
      { filters: [{ where: is("x") }] },
      [at("interface.condition-value", `${WHERE}/value`)],
    ],
    [
      "a rule of look with a wrong date",
      {
        format: [
          { when: { attribute: "period", op: "lt", value: 1 }, style: "red" },
        ],
      },
      [at("interface.condition-value", "/variants/0/format/0/when/value")],
    ],
  ])("%s", async (_, patch, expected) => {
    expect(await refusals(inVariant(patch))).toEqual(expected)
  })

  it("a document outside the catalog is refused where it is named", async () => {
    const found = kitchenSink()
    const report = JSON.parse(found.get(REPORT_FILE)!) as {
      variants: { parts: object[] }[]
    }
    report.variants[0]!.parts = [{ rows: [{ groups: [recorder] }] }]
    found.set(REPORT_FILE, JSON.stringify(report))
    const { model, diagnostics } = await compile(found)
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const sale = model!.objects.find((o) => o.name === "Sale")!.id
    const without = {
      ...model!,
      catalogCommands: model!.catalogCommands.filter(
        (c) => c.objectId !== sale
      ),
    }
    expect(without.catalogCommands).not.toHaveLength(0)
    expect(reportDiagnostics(without, "uk")).toEqual([
      expect.objectContaining(
        at(
          "report.recorder-unavailable",
          "/variants/0/parts/0/rows/0/groups/0/field"
        )
      ),
    ])
  })
})
