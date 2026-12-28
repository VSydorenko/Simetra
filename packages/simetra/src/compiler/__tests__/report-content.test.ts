import { describe, expect, it } from "vitest"
import { applyChanges, compile, renameElement } from "simetra/compiler"
import { REPORT_FILE, stockReportFiles } from "./fixtures/stock-report"
import { uuid } from "./helpers"

// Зміст звіту під тим самим `id` і `replaces` проти базового стану (спека
// звітів §5.8, ADR-0213). `replaces` у межах файлу — `report-checks.test.ts`.

const STOCK = "accumulation-registers/Stock/Stock.meta.json"
const RECEIPT = "documents/Receipt/Receipt.meta.json"

type Json = Record<string, unknown>
interface Loose {
  id: string
  sources: Json[]
  fields: (Json & { from: Record<string, string> })[]
  measures: Json[]
  variants: Json[]
}
type Change = (report: Loose) => void
type Files = Map<string, string>

const edited = (from: Files, path: string, edit: (data: Json) => void) => {
  const data = JSON.parse(from.get(path)!) as Json
  edit(data)
  return new Map(from).set(path, JSON.stringify(data))
}

// Одна база на всі стани: `scopedProject` щоразу дає виду скоупу новий `id`.
const BASE = stockReportFiles()
const files = (change: Change = () => {}): Files =>
  edited(BASE, REPORT_FILE, (data) => change(data as unknown as Loose))

async function refusals(baseline: Files, current: Files) {
  const { diagnostics, model } = await compile(current, { baseline })
  const errors = diagnostics.filter((d) => d.severity === "error")
  if (errors.length > 0) expect(model).toBeUndefined()
  return errors.map(({ code, file, pointer, params }) => ({
    code,
    file,
    pointer,
    params,
  }))
}

const [OPENING, COST, CLOSING, GROWTH] = [0, 1, 2, 3] as const
const OLD = uuid(710_001)
const OLDER = uuid(710_002)
const NEW = uuid(710_003)

const measure =
  (index: number, patch: Json): Change =>
  (r) => {
    Object.assign(r.measures[index]!, patch)
  }

/** Показник над тим самим ресурсом, який формула фікстури не називає. */
const extra = (patch: Json = {}) => ({
  id: OLD,
  name: "extra",
  source: "stock",
  resource: "qty",
  value: "receipt",
  ...patch,
})
const withExtra =
  (patch: Json = {}): Change =>
  (r) => {
    r.measures.push(extra(patch))
  }

const changed = (pointer: string, params: Json) => ({
  code: "report.content-changed",
  file: REPORT_FILE,
  pointer,
  params: expect.objectContaining(params) as unknown,
})
const replaces = (pointer: string, params: Json) => ({
  code: "report.replaces",
  file: REPORT_FILE,
  pointer,
  params: expect.objectContaining(params) as unknown,
})

describe("the content of a report under the same id", () => {
  it.each<[string, Change, string, Json]>([
    [
      "another value",
      measure(OPENING, { value: "receipt" }),
      "/measures/0/value",
      { property: "value", before: "opening", after: "receipt" },
    ],
    [
      "another resource",
      measure(OPENING, { resource: "cost" }),
      "/measures/0/resource",
      { property: "resource", before: "qty", after: "cost" },
    ],
    [
      "another formula",
      measure(GROWTH, { formula: "opening + closing" }),
      "/measures/3/formula",
      { property: "formula", after: "opening + closing" },
    ],
    [
      "a formula in place of an aggregate",
      (r) => {
        const { id, name } = r.measures[COST]!
        r.measures[COST] = { id, name, formula: "opening * 2" }
      },
      "/measures/1",
      { property: "kind", before: "aggregate", after: "computed" },
    ],
    [
      "another dimension of a field",
      (r) => {
        r.fields[0]!.from = { stock: "product" }
        r.fields[1]!.from = { stock: "warehouse" }
        // Друге поле — новий елемент: судять лише перше.
        r.fields[1]!.id = NEW
      },
      "/fields/0/from/stock",
      { property: "from", before: "warehouse", after: "product" },
    ],
    [
      "a scope carrier in place of a dimension",
      (r) => {
        r.fields[0]!.from = { stock: "org" }
        r.fields[2] = { id: NEW, name: "company", from: { stock: "warehouse" } }
        // Відбір фікстури дає полю рядок, а носій скоупу — UUID.
        r.variants[0]!.filters = []
      },
      "/fields/0/from/stock",
      { property: "from", before: "warehouse", after: "org" },
    ],
  ])("refuses %s", async (_, change, pointer, params) => {
    expect(await refusals(files(), files(change))).toEqual([
      changed(pointer, params),
    ])
  })

  it.each<[string, Change]>([
    [
      "spaces of a formula",
      measure(GROWTH, {
        formula: "(opening+openingCost)*2-opening/-(closing)",
      }),
    ],
    [
      "titles, order, scale, onlyBy and variants",
      (r) => {
        Object.assign(r.measures[GROWTH]!, { scale: 2, title: { en: "G" } })
        delete r.measures[CLOSING]!.onlyBy
        r.measures.reverse()
        r.fields.reverse()
        r.variants[0]!.order = []
      },
    ],
    [
      "a removed element nobody replaces",
      (r) => {
        r.measures.pop()
        r.variants[0]!.measures = ["opening"]
      },
    ],
  ])("accepts a change of %s", async (_, change) => {
    expect(await refusals(files(), files(change))).toEqual([])
  })

  it.each<[string, { kind: string; element?: string }, string]>([
    ["a resource", { kind: "AccumulationRegister", element: "qty" }, "amount"],
    [
      "a dimension",
      { kind: "AccumulationRegister", element: "product" },
      "sku",
    ],
    ["a component", { kind: "Report", element: "opening" }, "start"],
    ["the source", { kind: "Report", element: "stock" }, "goods"],
    ["the register", { kind: "AccumulationRegister" }, "Goods"],
    ["the report", { kind: "Report" }, "Flow"],
  ])("accepts a rename of %s", async (_, { kind, element }, to) => {
    const base = files()
    const name = kind === "Report" ? "StockFlow" : "Stock"
    const { ok, changes } = await renameElement(base, {
      target: {
        kind,
        name,
        ...(element === undefined ? {} : { element: [element] }),
      },
      newName: to,
    } as Parameters<typeof renameElement>[1])
    expect(ok).toBe(true)
    const renamed = applyChanges(base, changes)
    expect([...renamed.values()].join()).toContain(`"${to}"`)
    expect(await refusals(base, renamed)).toEqual([])
  })

  it("judges a report whose file has moved", async () => {
    const moved = files((r) => {
      Object.assign(r, { name: "Flow" })
      r.measures[OPENING]!.value = "receipt"
    })
    const path = "reports/Flow/Flow.meta.json"
    moved.set(path, moved.get(REPORT_FILE)!)
    moved.delete(REPORT_FILE)
    expect(await refusals(files(), moved)).toEqual([
      { ...changed("/measures/0/value", {}), file: path },
    ])
  })

  it("names a resource that was recreated under the same name", async () => {
    const recreated = edited(files(), STOCK, (register) => {
      ;(register.resources as Json[])[1]!.id = NEW
    })
    expect(await refusals(files(), recreated)).toEqual([
      changed("/measures/1/resource", { before: "cost", after: "cost" }),
    ])
  })

  it("asks a new id of every element over a source that has one", async () => {
    const found = await refusals(
      files(),
      files((r) => {
        r.sources[0]!.id = NEW
      })
    )
    expect(found.map(({ pointer }) => pointer)).toEqual([
      "/fields/0/from",
      "/fields/1/from",
      "/fields/2/from",
      "/measures/0/source",
      "/measures/1/source",
      "/measures/2/source",
    ])
    for (const { params } of found) {
      expect(params).toMatchObject({ component: "stock" })
    }
  })

  it("names the component that has a new id, not the formula", async () => {
    const found = await refusals(
      files(),
      files(
        measure(COST, { id: NEW, value: "closing", replaces: [uuid(700_006)] })
      )
    )
    expect(found).toEqual([
      changed("/measures/3/formula", { component: "openingCost" }),
    ])
  })

  it("does not blame a component when the formula names another measure", async () => {
    const [found] = await refusals(
      files(withExtra()),
      files((r) => {
        withExtra()(r)
        r.measures[GROWTH]!.formula =
          "( opening  +extra )*2 - opening / -(closing)"
      })
    )
    expect(found!.params).not.toHaveProperty("component")
  })

  it("advises replaces for a measure and not for a source", async () => {
    const [found] = await refusals(
      files(withExtra({ replaces: [OLDER] })),
      files(withExtra({ replaces: [OLDER], value: "expense" }))
    )
    expect(found!.params).toMatchObject({
      replaces: JSON.stringify([OLD, OLDER]),
    })

    const other = edited(files(), STOCK, (register) => {
      Object.assign(register, {
        id: uuid(700_120),
        name: "Other",
        physicalName: "other",
        kindLabel: "other",
      })
      for (const field of [
        ...(register.dimensions as Json[]),
        ...(register.resources as Json[]),
      ]) {
        field.id = (field.id as string).replace("7000", "7001")
      }
    }).get(STOCK)!
    const twoRegisters = (register: string) => {
      const found = files((r) => {
        r.sources[0]!.object = { kind: "AccumulationRegister", name: register }
      })
      found.set("accumulation-registers/Other/Other.meta.json", other)
      return edited(found, RECEIPT, (receipt) => {
        const { movements } = receipt.posting as { movements: Json[] }
        movements.push({
          ...movements[0]!,
          register: { kind: "AccumulationRegister", name: "Other" },
        })
      })
    }
    const source = (
      await refusals(twoRegisters("Stock"), twoRegisters("Other"))
    ).find(({ pointer }) => pointer === "/sources/0/object")!
    expect(source.params).toMatchObject({
      before: "AccumulationRegister.Stock",
      after: "AccumulationRegister.Other",
    })
    expect(source.params).not.toHaveProperty("replaces")
  })

  it("advises only ids that replaces may name", async () => {
    // Поле прибрано, а його `id` узяв показник: це не заміна.
    const [moved] = await refusals(
      files((r) => {
        r.fields.push({
          ...{ id: OLD, name: "place", from: { stock: "warehouse" } },
        })
        r.fields.shift()
        r.variants = [
          {
            ...r.variants[0]!,
            parts: [{ rows: [{ groups: [{ field: "place" }] }] }],
            filters: [],
            order: [],
          },
        ]
      }),
      files((r) => {
        withExtra()(r)
      })
    )
    expect(moved!.params).toMatchObject({
      property: "collection",
      before: "fields",
      after: "measures",
    })
    expect(moved!.params).not.toHaveProperty("replaces")

    // Показник називає прибране поле: цей `id` радити не можна.
    const wrong = await refusals(
      files(withExtra()),
      files((r) => {
        withExtra({ value: "expense", replaces: [uuid(700_004)] })(r)
        r.fields.pop()
        r.variants[0]!.filters = []
      })
    )
    expect(
      wrong.find(({ code }) => code === "report.content-changed")!.params
    ).toMatchObject({ replaces: JSON.stringify([OLD]) })

    // Старий показник повернуто, а наступник змінився під своїм `id`.
    const [restored] = await refusals(
      files(withExtra({ replaces: [OLDER] })),
      files((r) => {
        withExtra({ value: "expense" })(r)
        r.measures.push(extra({ id: OLDER, name: "older" }))
      })
    )
    expect(restored!.params).toMatchObject({ replaces: JSON.stringify([OLD]) })
  })

  it("leaves a copied element with the same id to the check of ids", async () => {
    const copied = await refusals(
      files(),
      files((r) => {
        r.measures.push({
          ...r.measures[OPENING]!,
          name: "copy",
          value: "receipt",
        })
      })
    )
    expect(copied.map(({ code }) => code)).toEqual(["identity.id-duplicate"])
  })

  it("still judges the rest when a file of the base state is broken", async () => {
    const change = files((r) => {
      r.measures[OPENING]!.value = "receipt"
      r.measures[COST]!.resource = "qty"
    })
    // Чужий файл не вимикає нічого, а регістр — лише те, що він розв'язував.
    expect(
      await refusals(new Map(files()).set(RECEIPT, "{"), change)
    ).toHaveLength(2)
    expect(await refusals(new Map(files()).set(STOCK, "{"), change)).toEqual([
      changed("/measures/0/value", {}),
    ])
  })
})

describe("replaces against the base state", () => {
  it("accepts a new element in place of a removed one", async () => {
    expect(
      await refusals(
        files(withExtra()),
        files(withExtra({ id: NEW, value: "expense", replaces: [OLD] }))
      )
    ).toEqual([])
  })

  it("refuses an id of another collection", async () => {
    expect(
      await refusals(
        files(),
        files((r) => {
          r.fields.pop()
          r.variants[0]!.filters = []
          withExtra({ replaces: [uuid(700_004)] })(r)
        })
      )
    ).toEqual([
      replaces("/measures/4/replaces/0", {
        reason: "collection",
        was: "fields",
        now: "measures",
      }),
    ])
  })

  it.each<[string, Json | undefined, string | undefined]>([
    ["keeps it", { replaces: [OLDER] }, undefined],
    ["drops it", {}, "/measures/4"],
    [
      "gives way to a successor that takes it over",
      { id: NEW, replaces: [OLD, OLDER] },
      undefined,
    ],
    [
      "gives way to a successor that does not",
      { id: NEW, replaces: [OLD] },
      "/measures/4/replaces",
    ],
    [
      "gives its place back to the old measure",
      { id: OLDER, replaces: [OLD] },
      undefined,
    ],
    ["is removed for good", undefined, undefined],
  ])("an element that replaced another %s", async (_, patch, pointer) => {
    expect(
      await refusals(
        files(withExtra({ replaces: [OLDER] })),
        files(patch === undefined ? undefined : withExtra(patch))
      )
    ).toEqual(
      pointer === undefined
        ? []
        : [replaces(pointer, { reason: "lost", id: OLDER, name: "extra" })]
    )
  })

  it("lets a measure drop an id that a field has again", async () => {
    // Базі поля вже бракувало, тож рід заміни тоді судити було нема з чим.
    expect(
      await refusals(
        files(withExtra({ replaces: [OLDER] })),
        files((r) => {
          withExtra()(r)
          r.fields[1]!.id = OLDER
        })
      )
    ).toEqual([])
  })

  it("names only the wrong collection when a field replaces a measure", async () => {
    expect(
      await refusals(
        files(withExtra({ replaces: [OLDER] })),
        files((r) => {
          r.fields[1]!.replaces = [OLD, OLDER]
        })
      )
    ).toEqual([
      replaces("/fields/1/replaces/0", { reason: "collection", id: OLD }),
      replaces("/fields/1/replaces/1", { reason: "collection", id: OLDER }),
    ])
  })

  it("does not let a field keep the id a measure replaced", async () => {
    expect(
      await refusals(
        files(withExtra({ replaces: [OLDER] })),
        files((r) => {
          withExtra()(r)
          r.fields[1]!.replaces = [OLDER]
        })
      )
    ).toEqual([
      replaces("/fields/1/replaces/0", { reason: "collection", id: OLDER }),
      replaces("/measures/4", { reason: "lost", id: OLDER }),
    ])
  })

  describe("a field replaces a field with the same values", () => {
    const CATALOG = "catalogs/Organization/Organization.meta.json"
    const ref = (name: string, kind = "Catalog") => ({
      type: "Ref",
      length: undefined,
      ref: { kind, name },
    })
    /** База: два виміри з такими значеннями; поле `product` бере другий. */
    const base = (warehouse: Json, product: Json) =>
      edited(BASE, STOCK, (register) => {
        const [first, second] = register.dimensions as Json[]
        Object.assign(first!, warehouse)
        Object.assign(second!, product)
      })
    const PRODUCT = uuid(700_003)
    /** Поле `product` поступилось новому, над виміром `dimension`. */
    const replaced = (from: Files, dimension: string, replaces?: string[]) =>
      edited(from, REPORT_FILE, (data) => {
        const { fields } = data as unknown as Loose
        fields[0]!.from = { stock: "warehouse" }
        fields[1] = {
          ...{ id: NEW, name: "product", from: { stock: dimension } },
          ...(replaces === undefined ? {} : { replaces }),
        }
      })
    const judged = async (was: Files, now: Files) =>
      (await refusals(was, now)).filter(({ code }) =>
        ["report.replaces", "report.content-changed"].includes(code)
      )
    const value = (was: string, now: string) => [
      replaces("/fields/1/replaces/0", {
        reason: "value",
        name: "product",
        was,
        now,
      }),
    ]

    it.each<[string, Json, Json, unknown[]]>([
      ["of the same object", ref("Organization"), ref("Organization"), []],
      [
        "of another object",
        ref("Receipt", "Document"),
        ref("Organization"),
        value("Ref Catalog.Organization", "Ref Document.Receipt"),
      ],
      [
        "of another type",
        { type: "Integer", length: undefined },
        {},
        value("String", "Integer"),
      ],
      ["of the same type, longer", { length: 20 }, {}, []],
    ])("%s", async (_, warehouse, product, expected) => {
      const was = base(warehouse, product)
      expect(await judged(was, replaced(was, "warehouse", [PRODUCT]))).toEqual(
        expected
      )
    })

    it("a scope carrier is not a dimension", async () => {
      expect(await judged(BASE, replaced(BASE, "org", [PRODUCT]))).toEqual(
        value("String", "scope org")
      )
    })

    it("without the id in replaces nothing is refused", async () => {
      const was = base(ref("Receipt", "Document"), ref("Organization"))
      expect(await judged(was, replaced(was, "warehouse"))).toEqual([])
    })

    it("compares the object, not its name", async () => {
      const was = base(ref("Organization"), ref("Organization"))
      // Рухи фікстури під ці виміри не писано, тож операція тут відмовила б.
      const renamed = new Map(
        [...was].map(([path, text]) => [
          path.replaceAll("Organization", "Company"),
          text.replaceAll('"Organization"', '"Company"'),
        ])
      )
      expect(renamed.has(CATALOG)).toBe(false)
      expect(
        await judged(was, replaced(renamed, "warehouse", [PRODUCT]))
      ).toEqual([])
    })

    it("an id replaced before the base has the values of its successor", async () => {
      const was = edited(
        base(ref("Receipt", "Document"), ref("Organization")),
        REPORT_FILE,
        (data) => {
          ;(data as unknown as Loose).fields[1]!.replaces = [OLDER]
        }
      )
      expect(await judged(was, replaced(was, "warehouse", [OLDER]))).toEqual(
        value("Ref Catalog.Organization", "Ref Document.Receipt")
      )
      // Чужий наступник старого не переймає: порада назвати й OLDER була б хибна.
      expect(await judged(was, replaced(was, "warehouse", [PRODUCT]))).toEqual(
        value("Ref Catalog.Organization", "Ref Document.Receipt")
      )
    })

    it("a field whose dimension took other values may drop the older id", async () => {
      const older = (from: Files) =>
        edited(from, REPORT_FILE, (data) => {
          ;(data as unknown as Loose).fields[1]!.replaces = [OLDER]
        })
      const was = base({}, ref("Organization"))
      const now = base({}, ref("Receipt", "Document"))
      expect(await judged(older(was), older(now))).toEqual(
        value("Ref Catalog.Organization", "Ref Document.Receipt")
      )
      expect(await judged(older(was), now)).toEqual([])
    })

    it("is not advised to a field that took another object", async () => {
      const was = base(ref("Receipt", "Document"), ref("Organization"))
      const now = edited(was, REPORT_FILE, (data) => {
        const { fields } = data as unknown as Loose
        fields[1]!.from = { stock: "warehouse" }
      })
      const [found] = await judged(was, now)
      expect(found!.code).toBe("report.content-changed")
      expect(found!.params).not.toHaveProperty("replaces")
    })
  })

  it("does not ask a field that took the id of a measure for its older ids", async () => {
    const found = await refusals(
      files(withExtra({ replaces: [OLDER] })),
      files((r) => {
        r.fields[1]!.id = OLD
      })
    )
    expect(found.map(({ code }) => code)).toEqual(["report.content-changed"])
  })

  it("lets another measure take the old id over", async () => {
    expect(
      await refusals(
        files(withExtra({ replaces: [OLDER] })),
        files((r) => {
          withExtra()(r)
          r.measures[OPENING]!.replaces = [OLDER]
        })
      )
    ).toEqual([])
  })
})
