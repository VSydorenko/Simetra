import { describe, expect, it } from "vitest"
import {
  buildRuntimeCatalog,
  compile,
  type CompileResult,
} from "simetra/compiler"
import {
  ORDER_BY_MAX,
  fieldInfoOf,
  fieldOrderable,
  filterOperatorAllowed,
} from "simetra/model"
import {
  GAUGE_FILE,
  commandCoreLayer,
  gaugeRichTextLayer,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import { uuid } from "./helpers"

// Умови видимості, фільтр варіанта, типове сортування й групування (спека UI-1
// §5.2) судяться тими самими правилами T0, що й клієнт із сервером. Домен з
// ролями: поля умов дає запис каталогу клієнта.

type Json = Record<string, unknown>

function compiled(
  presentation: unknown,
  loads: Record<string, "eager" | "lazy"> = {}
): Promise<CompileResult> {
  return compile(
    policyDomain(
      gaugeRichTextLayer(loads),
      { [GAUGE_FILE]: { presentation } },
      writeRoles(),
      commandCoreLayer()
    )
  )
}

const errors = (result: CompileResult) =>
  result.diagnostics.filter((d) => d.severity === "error")

const found = (result: CompileResult) =>
  errors(result).map((d) => `${d.code} ${d.pointer}`)

const title = { en: "Variant" }

/** Місця умови: подання з нею й pointer на корінь умови. */
const PLACES: [string, (condition: unknown) => Json, string][] = [
  [
    "visibleWhen of a form field",
    (visibleWhen) => ({
      form: {
        elements: [{ type: "field", attribute: "amount", visibleWhen }],
      },
    }),
    "/presentation/form/elements/0/visibleWhen",
  ],
  [
    "the filter of a list variant",
    (filter) => ({
      list: { variants: [{ id: uuid(9950), title, filter }] },
    }),
    "/presentation/list/variants/0/filter",
  ],
]

const leaf = (attribute: string, op: string, value?: unknown): Json => ({
  attribute,
  op,
  ...(value === undefined ? {} : { value }),
})

// Форма з обов'язковими реквізитами тут не перевіряється.
const own = (result: CompileResult) =>
  found(result).filter((line) => !line.startsWith("form.required-missing"))

describe.each(PLACES)("%s", (_place, presentation, root) => {
  const judged = async (condition: Json) =>
    own(await compiled(presentation(condition)))

  it.each<[string, Json, string[]]>([
    [
      "an operator the type does not take",
      leaf("amount", "contains", "1"),
      ["interface.condition-operator /op"],
    ],
    [
      "an order over an enumeration",
      leaf("level", "lt", "Low"),
      ["interface.condition-operator /op"],
    ],
    [
      "equality over an array",
      leaf("marks", "eq", "1"),
      ["interface.condition-operator /op"],
    ],
    [
      "a lazy attribute",
      leaf("blob", "isNull"),
      ["interface.condition-lazy /attribute"],
    ],
    [
      "RichText without an explicit load",
      leaf("article", "isNull"),
      ["interface.condition-lazy /attribute"],
    ],
    [
      "a number for Numeric",
      leaf("amount", "eq", 1),
      ["interface.condition-value /value"],
    ],
    [
      "a number among BigInt values",
      leaf("counter", "in", ["1", 2]),
      ["interface.condition-value /value/1"],
    ],
    [
      "a database label of an enumeration",
      leaf("level", "eq", "lvl_low"),
      ["interface.condition-value /value"],
    ],
    [
      "a literal for a polymorphic reference",
      leaf("subject", "eq", uuid(1)),
      ["interface.condition-value /value"],
    ],
    ["a decimal as a string", leaf("amount", "gte", "10.5"), []],
    ["a name of an enumeration", leaf("level", "in", ["Low", "High"]), []],
    ["presence of a polymorphic reference", leaf("subject", "isNull"), []],
    ["the version", leaf("version", "eq", 1), []],
  ])("judges %s", async (_case, condition, expected) => {
    expect(await judged(condition)).toEqual(
      expected.map((line) => line.replace(" ", ` ${root}`))
    )
  })

  it("points at every wrong leaf of a tree", async () => {
    expect(
      await judged({
        or: [
          leaf("amount", "isNull"),
          {
            and: [
              leaf("amount", "startsWith", "1"),
              { not: leaf("counter", "eq", 2) },
            ],
          },
        ],
      })
    ).toEqual([
      `interface.condition-operator ${root}/or/1/and/0/op`,
      `interface.condition-value ${root}/or/1/and/1/not/value`,
    ])
  })
})

describe("elements under containers", () => {
  const wrong = leaf("amount", "contains", "1")

  it("judges a column and a contribution over header attributes", async () => {
    const result = await compiled({
      form: {
        elements: [
          {
            type: "table",
            section: "lines",
            children: [
              { type: "column", attribute: "qty", visibleWhen: wrong },
            ],
          },
          { type: "slot", id: uuid(9952), key: "side" },
        ],
      },
      contributions: [
        {
          slot: "side",
          element: {
            type: "field",
            attribute: "counter",
            visibleWhen: wrong,
          },
        },
      ],
    })
    expect(own(result)).toEqual([
      "interface.condition-operator /presentation/contributions/0/element/visibleWhen/op",
      "interface.condition-operator /presentation/form/elements/0/children/0/visibleWhen/op",
    ])
  })
})

describe("the fix of a hint compiles clean", () => {
  const variant = (filter: Json) => PLACES[1]![1](filter)
  const paramsOf = async (condition: Json) => {
    const [only] = errors(await compiled(variant(condition)))
    return only!.params!
  }

  it("takes a listed operator", async () => {
    const params = await paramsOf(leaf("amount", "contains", "1"))
    const [op] = String(params.operators).split(", ")
    expect(found(await compiled(variant(leaf("amount", op!, "1"))))).toEqual([])
  })

  it.each<[string, Json, (params: Record<string, unknown>) => Json]>([
    ["a string", leaf("amount", "eq", 1), () => leaf("amount", "eq", "1")],
    [
      "a name of the enumeration",
      leaf("level", "eq", "lvl_low"),
      (params) => leaf("level", "eq", String(params.values).split(", ")[0]),
    ],
    ["isNull", leaf("subject", "eq", uuid(1)), () => leaf("subject", "isNull")],
  ])("writes the literal as %s", async (_case, wrong, fixed) => {
    const params = await paramsOf(wrong)
    expect(found(await compiled(variant(fixed(params))))).toEqual([])
  })

  it("loads a lazy attribute eagerly", async () => {
    const condition = leaf("article", "isNull")
    expect(
      found(await compiled(variant(condition), { article: "eager" }))
    ).toEqual([])
  })

  it("removes the sort field and the grouping", async () => {
    const list = (body: Json) => ({ list: body })
    const wrong = list({
      sort: [{ attribute: "level", direction: "asc" }],
      groupBy: "payload",
    })
    expect(found(await compiled(wrong))).toEqual([
      "interface.group-field /presentation/list/groupBy",
      "interface.sort-field /presentation/list/sort/0/attribute",
    ])
    expect(found(await compiled(list({ sort: [] })))).toEqual([])
  })
})

describe("sort and groupBy", () => {
  // Очікування — з функцій T0 над записом каталогу, без власного переліку типів.
  it("follows the order and equality rules of every field", async () => {
    const model = (await compiled({})).model!
    const entry = buildRuntimeCatalog(model).objects.find(
      (o) => o.name === "Gauge"
    )!
    const fields = fieldInfoOf(entry)
    // Носія скоупу подання не називає: у нього немає id елемента.
    const names = [...fields]
      .filter(
        ([, { attribute }]) =>
          attribute === undefined || attribute.id !== undefined
      )
      .map(([name]) => name)
    const result = await compiled(
      {
        list: {
          variants: names.map((name, index) => ({
            id: uuid(9960 + index),
            title,
            sort: [{ attribute: name, direction: "asc" }],
            groupBy: name,
          })),
        },
      },
      { payload: "lazy", reading: "lazy" }
    )
    const lazy = new Set(["blob", "article", "payload", "reading"])
    const expected = names.flatMap((name, index) => {
      const field = fields.get(name)!
      const at = `/presentation/list/variants/${index}`
      const { attribute } = field
      return [
        ...(!lazy.has(name) && fieldOrderable(attribute ?? field)
          ? []
          : [`interface.sort-field ${at}/sort/0/attribute`]),
        // Ключ і версія не реквізити: кожен рядок став би власною групою.
        ...(!lazy.has(name) &&
        attribute !== undefined &&
        filterOperatorAllowed(attribute, "eq")
          ? []
          : [`interface.group-field ${at}/groupBy`]),
      ]
    })
    expect(found(result).sort()).toEqual(expected.sort())
    // Позитивний контроль: таблиця не порожня в обидва боки.
    expect(expected.length).toBeGreaterThan(0)
    expect(expected.length).toBeLessThan(names.length * 2)
  })

  const sort = (...names: string[]) => ({
    list: {
      sort: names.map((attribute) => ({ attribute, direction: "asc" })),
    },
  })
  const scalars = ["amount", "counter", "reading", "createdAt", "deletionMark"]

  it.each<[string, string[], string[]]>([
    ["the key last", ["amount", "ref"], []],
    [
      "the key before another field",
      ["ref", "amount"],
      ["interface.sort-field /presentation/list/sort/0/attribute"],
    ],
    [
      "more fields than a read takes",
      scalars.slice(0, ORDER_BY_MAX + 1),
      ["interface.sort-field /presentation/list/sort"],
    ],
  ])("judges the whole order: %s", async (_case, names, expected) => {
    expect(found(await compiled(sort(...names)))).toEqual(expected)
  })
})
