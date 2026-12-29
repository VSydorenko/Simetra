import { describe, expect, it } from "vitest"
import type { CatalogEntryAttribute } from "../catalog"
import {
  reportFieldBases,
  reportFieldFixed,
  reportFieldRef,
  reportFields,
  reportFieldsWithout,
} from "../catalog-report"
import { REPORT_PATH_MAX } from "../report"
import { catalogEntryAttribute } from "./entries"

// Поле звіту: оголошене чи вільний шлях через посилання.

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const [ITEM, REGION, REGISTER, REPORT, SOURCE] = [1, 2, 3, 4, 5].map(id)
const [PRODUCT, PLACE, PAIRED, QUANTITY, NOTE_DIMENSION] = [
  ...[11, 12, 13, 14, 15],
].map(id)
const [SKU, GROUP, REGION_OF, OWNER, PHOTO, REGION_NAME, ANY] = [
  ...[21, 22, 23, 24, 25, 26, 27],
].map(id)
const PARENT = `${ITEM}#parent`
const [BY_PRODUCT, BY_GROUP, BY_SCOPE] = [31, 32, 33].map(id)

const refTo = (object: string): Partial<CatalogEntryAttribute> => ({
  type: "Ref",
  ref: { object, constraint: "fk" },
})
const pair: Partial<CatalogEntryAttribute> = {
  type: "Ref",
  pair: {
    typeColumn: "owner_type",
    targets: [
      { object: { kind: "Catalog", name: "Item" }, label: "item" },
      { object: { kind: "Catalog", name: "Region" }, label: "region" },
    ],
  },
}
const attribute = (
  own: string | undefined,
  name: string,
  rest: Partial<CatalogEntryAttribute> = {}
) =>
  catalogEntryAttribute({
    ...(own === undefined ? {} : { id: own }),
    ...{ name, column: name, type: "String", ...rest },
  })

const COLUMNS = [
  attribute(undefined, "org", { type: "UUID", service: true }),
  attribute(PRODUCT, "product", refTo(ITEM!)),
  attribute(PLACE, "place"),
  attribute(PAIRED, "paired", pair),
  attribute(NOTE_DIMENSION, "note", { type: "Json" }),
  // Посилання навмисно: відмову дає корінь, а не сам крок.
  attribute(`${REGISTER}#period`, "period", refTo(ITEM!)),
  attribute(`${REGISTER}#recorder`, "recorder", refTo(ITEM!)),
  attribute(QUANTITY, "quantity", refTo(ITEM!)),
]
const register = {
  id: REGISTER!,
  fields: [
    ...[PRODUCT, PLACE, PAIRED, NOTE_DIMENSION].map((one) => ({
      ...{ id: one!, role: "dimension" },
    })),
    { id: QUANTITY!, role: "resource" },
  ],
  virtualTables: [{ kind: "turnoversByPeriod", columns: COLUMNS }],
}
const objects = [
  {
    ...{ id: ITEM!, kind: "Catalog" as const, name: "Item" },
    attributes: [
      attribute(PARENT, "parent", refTo(ITEM!)),
      attribute(SKU, "sku", { notNull: true }),
      attribute(GROUP, "group", refTo(REGION!)),
      attribute(OWNER, "owner", pair),
      attribute(PHOTO, "photo", { load: "lazy" }),
      attribute(REGION_OF, "elsewhere", refTo(id(99))),
      attribute(ANY, "any", {
        ...pair,
        pair: {
          ...pair.pair!,
          targets: [
            ...pair.pair!.targets,
            { object: { kind: "CustomTable", name: "Old" }, label: "old" },
          ],
        },
      }),
    ],
  },
  {
    ...{ id: REGION!, kind: "Catalog" as const, name: "Region" },
    attributes: [attribute(REGION_NAME, "name")],
  },
]
const from = (
  name: string,
  dimension?: string,
  through: [object: string, attribute: string][] = []
) => [
  {
    ...{ source: SOURCE!, attribute: name },
    ...(dimension === undefined ? {} : { dimension }),
    ...(through.length === 0
      ? {}
      : {
          through: through.map(([object, one]) => ({ object, attribute: one })),
        }),
  },
]
const report = {
  id: REPORT!,
  sources: [{ id: SOURCE!, name: "stock", register: REGISTER! }],
  fields: [
    { id: BY_PRODUCT!, name: "item", from: from("product", PRODUCT) },
    {
      ...{ id: BY_GROUP!, name: "group" },
      from: from("product", PRODUCT, [
        [ITEM!, PARENT],
        [ITEM!, GROUP!],
        [REGION!, REGION_NAME!],
      ]),
    },
    { id: BY_SCOPE!, name: "org", from: from("org") },
  ],
}
const fields = reportFields(report, register, objects)
const way = (...names: (string | undefined)[]) => names.join("/")
const refusalOf = (ref: string) => {
  const path = fields.path(ref)
  return "refused" in path ? path.refused : undefined
}

describe("the fields beside a field that already say its value", () => {
  const BY_CODE = id(40)
  const coded = reportFields(
    {
      ...report,
      fields: [
        ...report.fields,
        {
          id: BY_CODE,
          computed: {
            of: way(PRODUCT, GROUP),
            attribute: attribute(BY_CODE, "class"),
          },
        },
      ],
    },
    register,
    objects
  )
  it.each([
    ["the path goes on", way(PRODUCT, SKU), [PRODUCT!], [PRODUCT]],
    [
      "from a declared field, in any place",
      way(PRODUCT, SKU),
      [PLACE!, BY_PRODUCT!],
      [BY_PRODUCT],
    ],
    // `BY_GROUP` — «товар / батько / група / назва».
    [
      "a declared field itself",
      BY_GROUP!,
      [way(PRODUCT, PARENT)],
      [way(PRODUCT, PARENT)],
    ],
    [
      "the shorter of the two is independent",
      BY_PRODUCT!,
      [way(PRODUCT, SKU)],
      [],
    ],
    [
      "two attributes of one object",
      way(PRODUCT, SKU),
      [way(PRODUCT, OWNER)],
      [],
    ],
    ["another dimension", PLACE!, [PRODUCT!], []],
    [
      "a value of code after its object",
      BY_CODE,
      [PRODUCT!, way(PRODUCT, GROUP)],
      [PRODUCT, way(PRODUCT, GROUP)],
    ],
    [
      "nothing goes on after a value of code",
      way(PRODUCT, GROUP, REGION_NAME),
      [BY_CODE],
      [],
    ],
    ["the document", `${REPORT}#recorder`, [PRODUCT!], []],
    ["a field the report does not have", way(PRODUCT, id(98)), [PRODUCT!], []],
  ])("%s", (_, field, beside, bases) => {
    expect(reportFieldBases(coded, field, beside)).toEqual(bases)
    // Основа закріплює поле, а сама ним не закріплена.
    expect(reportFieldFixed(coded, field, beside)).toBe(bases.length > 0)
    expect(reportFieldFixed(coded, field, [...beside, field])).toBe(true)
    for (const base of bases)
      expect(reportFieldFixed(coded, base, [field])).toBe(false)
  })
})

describe("a path", () => {
  it.each([
    ["one name: the column of the dimension itself", way(PLACE), "place"],
    ["several kinds at once as the last step", way(PRODUCT, OWNER), "Ref"],
    ["three names", way(PRODUCT, GROUP, REGION_NAME), "String"],
    [
      "six names of a cycle of references",
      way(PRODUCT, PARENT, PARENT, PARENT, PARENT, SKU),
      "String",
    ],
  ])("%s", (_, ref, of) => {
    const column = fields.get(ref)!
    expect([column.name, column.type]).toContain(of)
    expect(fields.has(ref)).toBe(true)
    expect(refusalOf(ref)).toBeUndefined()
  })

  it("the column is named by the whole path and may be empty", () => {
    const ref = way(PRODUCT, PARENT, SKU)
    expect(fields.get(ref)).toMatchObject({ name: ref, column: ref })
    expect(fields.get(ref)).not.toHaveProperty("notNull")
    expect(fields.get(way(PRODUCT, OWNER))!.pair!.typeColumn).toBe(
      `${way(PRODUCT, OWNER)}_type`
    )
  })

  it("names the object of every step", () => {
    expect(fields.path(way(PRODUCT, GROUP, REGION_NAME))).toMatchObject({
      root: { name: "product" },
      steps: [
        { object: ITEM, attribute: { name: "group" } },
        { object: REGION, attribute: { name: "name" } },
      ],
    })
  })

  it.each([
    [
      "seven names",
      way(PRODUCT, ...Array<string>(5).fill(PARENT), SKU),
      "length",
    ],
    ["a resource", way(QUANTITY), "root"],
    ["period with more names", way(`${REGISTER}#period`, SKU), "root"],
    ["recorder with more names", way(`${REGISTER}#recorder`, SKU), "root"],
    [
      "recorder of the report with more names",
      way(`${REPORT}#recorder`, SKU),
      "unknown",
    ],
    ["a declared scope carrier with more names", way(BY_SCOPE, SKU), "unknown"],
    ["a step after several kinds at once", way(PRODUCT, OWNER, SKU), "step"],
    ["a dimension of several kinds with more names", way(PAIRED, SKU), "step"],
    ["a step after a value", way(PRODUCT, SKU, SKU), "step"],
    ["an attribute of another object", way(PRODUCT, REGION_NAME), "unknown"],
    ["an object out of the catalog", way(PRODUCT, REGION_OF, SKU), "unknown"],
    ["an attribute that cannot be grouped by", way(PRODUCT, PHOTO), "type"],
    // Ні прав, ні назви такого об'єкта каталог не дає.
    [
      "a last reference to an object out of the catalog",
      way(PRODUCT, REGION_OF),
      "type",
    ],
    [
      "a last reference to several kinds, one out of the catalog",
      way(PRODUCT, ANY),
      "type",
    ],
    ["a dimension that cannot be grouped by", way(NOTE_DIMENSION), "type"],
    ["no name after the slash", way(PRODUCT, ""), "unknown"],
    ["nothing", "", "unknown"],
  ])("refuses %s", (_, ref, why) => {
    expect(refusalOf(ref)).toBe(why)
    expect(fields.get(ref)).toBeUndefined()
    expect(fields.has(ref)).toBe(false)
  })

  it("the limit of names", () => {
    expect(REPORT_PATH_MAX).toBe(6)
  })
})

describe("a declared field", () => {
  it("takes the same column as its path, under its own id", () => {
    const own = fields.get(BY_GROUP!)!
    const free = fields.get(way(PRODUCT, PARENT, GROUP, REGION_NAME))!
    expect(own).toEqual({ ...free, name: BY_GROUP, column: BY_GROUP })
  })

  it("the scope carrier has no path", () => {
    expect(fields.get(BY_SCOPE!)!.name).toBe("org")
  })

  it("the declared ones are listed, then the standard ones; paths are not", () => {
    fields.get(way(PRODUCT, SKU))
    expect([...fields.declared.keys()]).toEqual([
      ...[BY_PRODUCT, BY_GROUP, BY_SCOPE],
      ...[`${REPORT}#period`, `${REPORT}#recorder`],
    ])
  })

  it("one of them can be left out", () => {
    const recorder = `${REPORT}#recorder`
    const left = reportFieldsWithout(fields, recorder)
    expect(left.has(recorder)).toBe(false)
    expect(left.get(recorder)).toBeUndefined()
    expect([...left.declared.keys()]).not.toContain(recorder)
    expect(left.has(way(PRODUCT, SKU))).toBe(true)
  })
})

describe("how the settings name a field", () => {
  it.each([
    [
      "the id of the declared one with the same steps",
      way(PRODUCT),
      BY_PRODUCT,
    ],
    [
      "the same for several steps",
      way(PRODUCT, PARENT, GROUP, REGION_NAME),
      BY_GROUP,
    ],
    ["a path that no field takes", way(PRODUCT, PARENT, GROUP), undefined],
    ["the id of a declared one", BY_GROUP!, BY_GROUP],
    ["a standard field", `${REPORT}#period`, undefined],
  ])("%s", (_, ref, own) => {
    expect(reportFieldRef(report, ref)).toBe(own ?? ref)
  })
})

describe("a field computed by code", () => {
  const BY_CODE = id(34)
  const computedBy = (of: string) => ({
    ...report,
    // Вимір `product` тут не оголошено полем: згорнути його в поле з коду не можна.
    fields: [
      {
        ...{ id: BY_CODE, name: "segment" },
        computed: {
          of,
          attribute: attribute(undefined, "any", { notNull: true }),
        },
      },
    ],
  })
  const fieldsOf = (of: string) =>
    reportFields(computedBy(of), register, objects)

  it("is a field like any other, and the path to its object stands apart", () => {
    const own = fieldsOf(way(PRODUCT, GROUP))
    expect(own.has(BY_CODE)).toBe(true)
    expect(own.get(BY_CODE)).toMatchObject({ name: BY_CODE, column: BY_CODE })
    // Порожнім воно буває завжди: код міг значення не дати.
    expect(own.get(BY_CODE)).not.toHaveProperty("notNull")
    expect([...own.declared.keys()][0]).toBe(BY_CODE)
    expect(own.path(BY_CODE)).toMatchObject({
      of: {
        root: { name: "product" },
        steps: [{ object: ITEM, attribute: { name: "group" } }],
      },
    })
    expect(own.path(way(BY_CODE, SKU))).toEqual({ refused: "unknown" })
  })

  it.each([
    ["a value", way(PRODUCT, SKU), "step"],
    ["an attribute the object does not have", way(PRODUCT, id(98)), "unknown"],
    ["no dimension", way(QUANTITY), "root"],
  ])("does not exist when its path leads to %s", (_, of, refused) => {
    const own = fieldsOf(of)
    expect(own.has(BY_CODE)).toBe(false)
    expect(own.declared.has(BY_CODE)).toBe(false)
    expect(own.path(BY_CODE)).toEqual({ refused })
  })

  it("the path to its object is another field", () => {
    const of = way(PRODUCT, GROUP)
    expect(reportFieldRef(computedBy(of), of)).toBe(of)
  })
})
