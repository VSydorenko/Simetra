import { describe, expect, it } from "vitest"
import {
  applyChanges,
  canonicalSnapshot,
  compile,
  deleteElement,
  renameElement,
  type ElementTarget,
} from "simetra/compiler"
import {
  FORMULA,
  REPORT_FILE,
  stockReportFiles,
  type StockReport,
} from "./fixtures/stock-report"
import { uuid } from "./helpers"

// Імена звіту (спека звітів §5.1, §5.2): індекс, каскад, канонічна форма й
// `report.name-unknown`. Повноту індексу тримає `reference-index-completeness`.

const errorsOf = (diagnostics: readonly { severity: string }[]) =>
  diagnostics.filter((d) => d.severity === "error")

const reportIn = (files: ReadonlyMap<string, string>) =>
  JSON.parse(files.get(REPORT_FILE)!) as StockReport

async function modelOf(files: ReadonlyMap<string, string>) {
  const { model, diagnostics } = await compile(files)
  expect(errorsOf(diagnostics)).toEqual([])
  return model!
}

async function renamed(
  files: ReadonlyMap<string, string>,
  target: ElementTarget,
  newName: string
) {
  const result = await renameElement(files, { target, newName })
  expect(errorsOf(result.diagnostics)).toEqual([])
  return applyChanges(files, result.changes)
}

const STOCK = { kind: "AccumulationRegister", name: "Stock" } as const
const REPORT = { kind: "Report", name: "StockFlow" } as const

/** Своє поля чи частини; кожен перелік називає показник і поле. */
interface Own {
  order?: { by: string }[]
  filters?: { where: { attribute: string } }[]
  format: { when: { attribute: string } }[]
}
type Look = StockReport & {
  variants: {
    parts: {
      rows: [Own & { rows: [Own] }]
      measures: string[]
      cols: (Own & { rows: { field: string }[] })[]
      format: Own["format"]
      filters: { where: { not: { attribute: string } } }[]
      order: { by: string }[]
    }[]
    screen: string[]
    format: { when: { attribute: string } }[]
  }[]
}
const ownOfField = (...names: string[]) => ({
  order: names.map((by) => ({ by, direction: "asc" })),
  filters: names.map((attribute) => ({
    where: { attribute, op: "isNull" },
  })),
  format: names.map((attribute) => ({
    when: { attribute, op: "isNull" },
    style: "red",
  })),
})
/** Усі місця, де {@link withLook} кладе своє поля й правила частини. */
const placesOf = (report: StockReport): [Pick<Own, "format">, ...Own[]] => {
  const [first, second] = lookOf(report).parts
  return [first!, first!.rows[0], first!.rows[0].rows[0], second!.cols[0]!]
}
/** Перейменовує в кожному з них член `at`: 0 — показник, 1 — поле. */
const renameOwn = (report: StockReport, at: 0 | 1, name: string) => {
  const [part, ...fields] = placesOf(report)
  part.format[at]!.when.attribute = name
  for (const { order, filters, format } of fields) {
    const [one] = filters!.splice(at, 1)
    filters!.splice(at, 0, { where: { ...one!.where, attribute: name } })
    order![at]!.by = name
    format[at]!.when.attribute = name
  }
}
/** Варіант, що називає імена й у вигляді, і у власному частини та її полів. */
const withLook = (report: StockReport) => {
  const variant = report.variants[0]!
  variant.parts.push({
    rows: [],
    cols: [
      {
        field: "company",
        rows: [
          { field: "warehouse" },
          { field: "period", step: "month", rows: [WIDE] },
        ],
      },
    ],
  } as never)
  Object.assign(variant.parts[0]!, {
    measures: ["opening"],
    filters: [{ where: { not: { attribute: "warehouse", op: "isNull" } } }],
    order: [
      { by: "opening", direction: "asc" },
      { by: "warehouse", direction: "asc" },
    ],
  })
  const [part, ...fields] = placesOf(report)
  const own = ownOfField("opening", "warehouse")
  part.format = structuredClone(own.format)
  // Показник поля колонок не впорядковує й не відбирає, а імена судять і там.
  for (const field of fields) Object.assign(field, structuredClone(own))
  Object.assign(fields.at(-1)!, ownOfField("company", "warehouse"))
  Object.assign(variant, {
    screen: ["warehouse"],
    format: [
      { when: { attribute: "opening", op: "lt", value: "0" }, style: "red" },
      {
        when: { attribute: "warehouse", op: "eq", value: "w1" },
        style: "highlight",
      },
    ],
  })
}
/** Склад — лише серед інших полів рядка. */
const WIDE = { field: "product", with: [{ field: "warehouse" }] }
const wideOf = (report: StockReport) =>
  (
    lookOf(report).parts[1]!.cols[0]!.rows[1] as unknown as {
      rows: [typeof WIDE]
    }
  ).rows[0]
const lookOf = (report: StockReport) => (report as Look).variants[0]!

describe("rename cascade in a report", () => {
  it.each<[string, ElementTarget, string, (report: StockReport) => void]>([
    [
      "the register",
      STOCK,
      "Goods",
      (r) => {
        r.sources[0]!.object.name = "Goods"
      },
    ],
    [
      "a dimension, not the field of the same name",
      { ...STOCK, element: ["warehouse"] },
      "depot",
      (r) => {
        r.fields[0]!.from.stock = "depot"
      },
    ],
    [
      "a resource",
      { ...STOCK, element: ["qty"] },
      "quantity",
      (r) => {
        r.measures[0]!.resource = "quantity"
        r.measures[2]!.resource = "quantity"
      },
    ],
    [
      "the scope kind that names the scope carrier",
      { kind: "Project", element: ["org"] },
      "tenant",
      (r) => {
        r.scope = "tenant"
        r.fields[2]!.from.stock = "tenant"
      },
    ],
    [
      "a source: the key of from, not its value",
      { ...REPORT, element: ["stock"] },
      "goods",
      (r) => {
        r.sources[0]!.name = "goods"
        for (const field of r.fields) {
          field.from = { goods: field.from.stock } as never
        }
        for (const measure of r.measures) {
          if ("source" in measure) measure.source = "goods"
        }
      },
    ],
    [
      "a field, not the dimension of the same name",
      { ...REPORT, element: ["warehouse"] },
      "depot",
      (r) => {
        r.fields[0]!.name = "depot"
        const variant = r.variants[0]!
        variant.parts[0]!.rows[0]!.field = "depot"
        renameOwn(r, 1, "depot")
        const { filters, order } = lookOf(r).parts[0]!
        filters[0]!.where.not.attribute = "depot"
        order[1]!.by = "depot"
        lookOf(r).parts[1]!.cols[0]!.rows[0]!.field = "depot"
        wideOf(r).with[0]!.field = "depot"
        variant.filters[0]!.where.and[0]!.attribute = "depot"
        variant.order[1]!.by = "depot"
        lookOf(r).screen[0] = "depot"
        lookOf(r).format[1]!.when.attribute = "depot"
      },
    ],
    [
      "a field in onlyBy and under not",
      { ...REPORT, element: ["product"] },
      "item",
      (r) => {
        r.fields[1]!.name = "item"
        r.measures[2]!.onlyBy = ["item"]
        const variant = r.variants[0]!
        variant.parts[0]!.rows[0]!.rows[0]!.field = "item"
        wideOf(r).field = "item"
        variant.filters[0]!.where.and[1]!.or![0]!.not!.attribute = "item"
      },
    ],
    [
      "a measure: every token, not a longer name, the rest byte for byte",
      { ...REPORT, element: ["opening"] },
      "first",
      (r) => {
        r.measures[0]!.name = "first"
        r.measures[3]!.formula =
          "( first  +openingCost )*2 - first / -(closing)"
        r.variants[0]!.measures[0] = "first"
        const inCols = structuredClone(placesOf(r).at(-1)!)
        renameOwn(r, 0, "first")
        Object.assign(placesOf(r).at(-1)!, inCols)
        lookOf(r).parts[0]!.measures[0] = "first"
        lookOf(r).parts[0]!.order[0]!.by = "first"
        lookOf(r).format[0]!.when.attribute = "first"
      },
    ],
    [
      "a measure whose name begins with another one",
      { ...REPORT, element: ["openingCost"] },
      "startingCostTotal",
      (r) => {
        r.measures[1]!.name = "startingCostTotal"
        r.measures[3]!.formula =
          "( opening  +startingCostTotal )*2 - opening / -(closing)"
      },
    ],
    [
      "a measure in order",
      { ...REPORT, element: ["closing"] },
      "last",
      (r) => {
        r.measures[2]!.name = "last"
        r.measures[3]!.formula =
          "( opening  +openingCost )*2 - opening / -(last)"
        r.variants[0]!.measures[1] = "last"
        r.variants[0]!.order[0]!.by = "last"
      },
    ],
  ])("%s", async (_, target, newName, edit) => {
    const files = stockReportFiles(withLook)
    const expected = reportIn(files)
    edit(expected)
    const after = reportIn(await renamed(files, target, newName))
    delete (after as { $schema?: string }).$schema
    expect(after).toEqual(expected)
  })
})

describe("deletion of what a report uses", () => {
  it.each<[string, ElementTarget, string[]]>([
    ["the register", STOCK, ["/sources/0/object"]],
    [
      "a dimension",
      { ...STOCK, element: ["product"] },
      ["/fields/1/from/stock"],
    ],
    ["a resource", { ...STOCK, element: ["cost"] }, ["/measures/1/resource"]],
    [
      "a measure named only in a formula",
      { ...REPORT, element: ["openingCost"] },
      ["/measures/3/formula"],
    ],
  ])("%s is refused", async (_, target, pointers) => {
    const result = await deleteElement(stockReportFiles(), { target })
    expect(result.ok).toBe(false)
    expect(
      result.diagnostics
        .filter((d) => d.file === REPORT_FILE)
        .map((d) => [d.code, d.pointer])
    ).toEqual(
      expect.arrayContaining(
        pointers.map((pointer) => ["operation.delete-referenced", pointer])
      )
    )
  })
})

describe("unknown names in a report", () => {
  it.each<[string, (report: StockReport) => void, string, string, object]>([
    [
      "a field among the others of a row",
      (r) => {
        Object.assign(r.variants[0]!.parts[0]!.rows[0]!, {
          with: [{ field: "company" }, { field: "nope" }],
        })
      },
      "report.name-unknown",
      "/variants/0/parts/0/rows/0/with/1/field",
      { name: "nope", expected: "fields" },
    ],
    [
      "a formula, with the offset of the second use",
      (r) => {
        r.measures[3]!.formula = "opening + nope"
      },
      "report.name-unknown",
      "/measures/3/formula",
      { name: "nope", offset: 10, expected: "measures" },
    ],
    [
      "a field in a formula",
      (r) => {
        r.measures[3]!.formula = "-warehouse"
      },
      "report.name-unknown",
      "/measures/3/formula",
      { name: "warehouse", offset: 1, declaredIn: "fields" },
    ],
    [
      "a source in from",
      (r) => {
        r.fields[0]!.from = { nope: "warehouse" } as never
      },
      "report.name-unknown",
      "/fields/0/from/nope",
      { name: "nope", expected: "sources" },
    ],
    [
      "a source of a measure",
      (r) => {
        r.measures[0]!.source = "nope"
      },
      "report.name-unknown",
      "/measures/0/source",
      { name: "nope", expected: "sources" },
    ],
    [
      "a resource: a dimension is not one",
      (r) => {
        r.measures[0]!.resource = "warehouse"
      },
      "report.name-unknown",
      "/measures/0/resource",
      { owner: "AccumulationRegister Stock", declaredIn: "dimensions" },
    ],
    [
      "a dimension: a resource is not one",
      (r) => {
        r.fields[0]!.from.stock = "qty"
      },
      "report.field-unknown",
      "/fields/0/from/stock",
      { name: "qty", known: "warehouse, product, org" },
    ],
    [
      "a measure in onlyBy",
      (r) => {
        r.measures[2]!.onlyBy = ["opening"]
      },
      "report.name-unknown",
      "/measures/2/onlyBy/0",
      { declaredIn: "measures", expected: "fields" },
    ],
    [
      "a measure in rows",
      (r) => {
        r.variants[0]!.parts[0]!.rows[0]!.rows[0]!.field = "opening"
      },
      "report.name-unknown",
      "/variants/0/parts/0/rows/0/rows/0/field",
      { declaredIn: "measures", expected: "fields" },
    ],
    [
      "a field in measures",
      (r) => {
        r.variants[0]!.measures = ["warehouse"]
      },
      "report.name-unknown",
      "/variants/0/measures/0",
      { declaredIn: "fields", expected: "measures" },
    ],
    [
      "a leaf of a filter under or and not",
      (r) => {
        r.variants[0]!.filters[0]!.where.and[1]!.or![0]!.not!.attribute = "nope"
      },
      "report.name-unknown",
      "/variants/0/filters/0/where/and/1/or/0/not/attribute",
      { name: "nope", expected: "fields, measures" },
    ],
    [
      "order: a source is neither a field nor a measure",
      (r) => {
        r.variants[0]!.order[0]!.by = "stock"
      },
      "report.name-unknown",
      "/variants/0/order/0/by",
      { declaredIn: "sources", expected: "fields, measures" },
    ],
    [
      "a field of the quick settings",
      (r) => {
        withLook(r)
        lookOf(r).screen = ["nope"]
      },
      "report.name-unknown",
      "/variants/0/screen/0",
      { name: "nope", known: expect.stringContaining("period, recorder") },
    ],
    [
      "a rule of look",
      (r) => {
        withLook(r)
        lookOf(r).format[0]!.when.attribute = "nope"
      },
      "report.name-unknown",
      "/variants/0/format/0/when/attribute",
      { name: "nope", expected: "fields, measures" },
    ],
  ])("%s", async (_, change, code, pointer, params) => {
    const { diagnostics } = await compile(stockReportFiles(change))
    expect(errorsOf(diagnostics)).toEqual([
      expect.objectContaining({
        code,
        file: REPORT_FILE,
        pointer,
        params: expect.objectContaining(params),
      }),
    ])
  })

  it("an unscoped source has no scope carrier, not even one named none", async () => {
    const files = stockReportFiles((r) => {
      r.fields[2]!.from.stock = "none"
    })
    for (const path of [
      "accumulation-registers/Stock/Stock.meta.json",
      "documents/Receipt/Receipt.meta.json",
    ]) {
      files.set(
        path,
        JSON.stringify({ ...JSON.parse(files.get(path)!), scope: "none" })
      )
    }
    const { diagnostics } = await compile(files)
    expect(errorsOf(diagnostics)).toEqual([
      expect.objectContaining({
        code: "report.field-unknown",
        pointer: "/fields/2/from/stock",
      }),
    ])
  })

  it("a source of a kind without dimensions gets no diagnostics per name", async () => {
    // Причина одна — вид джерела; відмова на кожному імені її ховала б.
    const { diagnostics } = await compile(
      stockReportFiles((r) => {
        r.sources[0]!.object = { kind: "Catalog", name: "Organization" }
      })
    )
    const codes = diagnostics.map((d) => d.code)
    expect(codes).not.toContain("report.name-unknown")
    expect(codes).not.toContain("report.field-unknown")
  })

  it("a formula that does not parse hides no other name", async () => {
    const broken = (r: StockReport) => {
      r.measures[3]!.formula = "opening + (sum(a.b)"
    }
    // Сама формула не валить компіляції й тоді, коли інших помилок немає.
    await expect(compile(stockReportFiles(broken))).resolves.toBeDefined()
    const { diagnostics } = await compile(
      stockReportFiles((r) => {
        broken(r)
        r.variants[0]!.order[0]!.by = "nope"
      })
    )
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "report.name-unknown",
        pointer: "/variants/0/order/0/by",
      })
    )
  })
})

describe("canonical form of a report", () => {
  const fragment = async (files: ReadonlyMap<string, string>) => {
    const { objects } = canonicalSnapshot(await modelOf(files)) as {
      objects: { kind: string; data: Record<string, unknown> }[]
    }
    return objects.find((o) => o.kind === "Report")!.data
  }

  it("names inside the report are ids, the formula is a tree", async () => {
    const files = stockReportFiles((r) => {
      r.measures[3]!.formula = "opening * -2"
    })
    const model = await modelOf(files)
    const org = model.project.scopeKinds.find((k) => k.name === "org")!.id
    const data = await fragment(files)
    const [source, warehouse, product, company] = [1, 2, 3, 4].map((n) =>
      uuid(700_000 + n)
    )
    const [opening, , closing, growth] = [5, 6, 7, 8].map((n) =>
      uuid(700_000 + n)
    )

    expect((data.fields as { from: object }[]).map((f) => f.from)).toEqual([
      { [source!]: uuid(700_021) },
      { [source!]: uuid(700_022) },
      { [source!]: org },
    ])
    const measures = data.measures as object[]
    expect(measures[2]).toMatchObject({
      source,
      resource: uuid(700_023),
      // Слово платформи, а не однойменний показник.
      value: "closing",
      onlyBy: [product],
    })
    expect(measures[3]).toMatchObject({
      formula: {
        type: "binary",
        op: "*",
        left: { type: "name", elementId: opening },
        right: {
          type: "unary",
          op: "-",
          operand: { type: "number", value: "2" },
        },
      },
    })
    expect((data.variants as object[])[0]).toMatchObject({
      parts: [{ rows: [{ field: warehouse, rows: [{ field: product }] }] }],
      measures: [opening, closing, growth],
      filters: [
        {
          where: {
            and: [
              { attribute: warehouse },
              {
                or: [{ not: { attribute: product } }, { attribute: company }],
              },
            ],
          },
        },
      ],
      order: [{ by: closing }, { by: warehouse }],
    })
  })

  it("a rename in the register does not change it", async () => {
    const files = stockReportFiles()
    const before = await fragment(files)
    const dimension = { ...STOCK, element: ["warehouse"] }
    const after = await renamed(files, dimension, "depot")
    // Без каскаду форма була б та сама лише тому, що файл не змінився.
    expect(reportIn(after).fields[0]!.from.stock).toBe("depot")
    expect(await fragment(after)).toEqual(before)
  })

  it("spaces of a formula do not change the hash", async () => {
    const files = stockReportFiles()
    const report = reportIn(files)
    report.measures[3]!.formula = FORMULA.replace(/ /g, "")
    const compact = new Map(files).set(REPORT_FILE, JSON.stringify(report))
    expect((await modelOf(compact)).hash).toBe((await modelOf(files)).hash)
  })
})
