import { describe, expect, it } from "vitest"
import type { CatalogEntryAttribute } from "../catalog"
import { reportFields } from "../catalog-report"
import { foreignFields, listField } from "../field-path"
import { catalogEntryAttribute } from "./entries"

// Шлях поля через посилання: один суд списку й звіту (спека динамічних списків §5.1).

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const [ORDER, PARTY, COUNTRY, OUTSIDE] = [1, 2, 3, 99].map(id) as [
  string,
  string,
  string,
  string,
]
const attribute = (
  own: string | undefined,
  name: string,
  rest: Partial<CatalogEntryAttribute> = {}
) =>
  catalogEntryAttribute({
    ...(own === undefined ? {} : { id: own }),
    ...{ name, column: `${name}_col`, type: "String", ...rest },
  })
const refTo = (object: string): Partial<CatalogEntryAttribute> => ({
  type: "Ref",
  ref: { object, constraint: "fk" },
})
const pair = (...names: string[]): Partial<CatalogEntryAttribute> => ({
  type: "Ref",
  pair: {
    typeColumn: "any_type",
    targets: names.map((name) => ({
      object: { kind: "Catalog", name },
      label: name.toLowerCase(),
    })),
  },
})

const ID = {
  client: id(11),
  clients: id(12),
  total: id(13),
  title: id(21),
  country: id(22),
  parent: `${PARTY}#parent`,
  photo: id(23),
  passport: id(24),
  old: id(25),
  owner: id(26),
  stranger: id(27),
  tags: id(28),
  region: id(31),
}

const party = {
  ...{ id: PARTY, kind: "Catalog" as const, name: "Party" },
  presentation: { attribute: "title" },
  attributes: [
    attribute(undefined, "org", refTo(COUNTRY)),
    attribute(ID.title, "title", { notNull: true }),
    attribute(ID.country, "country", refTo(COUNTRY)),
    attribute(ID.parent, "parent", refTo(PARTY)),
    attribute(ID.photo, "photo", { type: "Text", load: "lazy" }),
    attribute(ID.passport, "passport", { ...refTo(COUNTRY), load: "lazy" }),
    attribute(ID.old, "old", refTo(OUTSIDE)),
    attribute(ID.owner, "owner", pair("Party", "Country")),
    attribute(ID.stranger, "stranger", pair("Party", "Gone")),
    attribute(ID.tags, "tags", { array: true }),
  ],
}
const country = {
  ...{ id: COUNTRY, kind: "Catalog" as const, name: "Country" },
  presentation: { attribute: "name" },
  attributes: [attribute(ID.region, "name")],
}
const objects = [party, country]
const way = (...names: string[]) => names.join("/")

describe("a path of a report", () => {
  const DIMENSION = id(41)
  const REGISTER = id(42)
  const SOURCE = id(43)
  const COMPUTED = id(44)
  const fields = (rest: Partial<CatalogEntryAttribute>) =>
    reportFields(
      {
        id: id(45),
        sources: [{ id: SOURCE, name: "sales", register: REGISTER }],
        fields: [
          {
            id: COMPUTED,
            computed: { of: DIMENSION, attribute: attribute(COMPUTED, "any") },
          },
        ],
      },
      {
        id: REGISTER,
        fields: [{ id: DIMENSION, role: "dimension" }],
        virtualTables: [
          {
            kind: "turnoversByPeriod",
            columns: [
              attribute(DIMENSION, "client", { ...refTo(PARTY), ...rest }),
              attribute(`${REGISTER}#period`, "period"),
              attribute(`${REGISTER}#recorder`, "recorder"),
            ],
          },
        ],
      },
      objects
    )

  it.each([
    ["a path", way(DIMENSION, ID.title)],
    ["a field computed by code", COMPUTED],
  ])("does not go on from an array of references: %s", (_, ref) => {
    // Без масиву той самий шлях є: відмову дає саме масив.
    expect(fields({}).has(ref)).toBe(true)
    expect(fields({ array: true }).path(ref)).toEqual({ refused: "step" })
    expect(fields({ array: true }).has(ref)).toBe(false)
  })
})

describe("a field of a list", () => {
  const order = {
    ...{ id: ORDER, kind: "Document" as const, name: "Order" },
    ...{
      key: "id",
      keyName: "ref",
      versionColumn: "ver",
      versionName: "version",
    },
    presentation: { attribute: "number" },
    attributes: [
      attribute(ID.client, "client", refTo(PARTY)),
      attribute(ID.clients, "clients", { ...refTo(PARTY), array: true }),
      attribute(ID.total, "total", { type: "Numeric" }),
      // Фізичне ім'я збігається зі шляхом: власна колонка перемагає.
      attribute(id(14), "odd", { column: way(ID.client, ID.title) }),
      attribute(id(15), "client.title"),
    ],
  }
  // Той самий об'єкт без пасток імен: шлях до назви в ньому є.
  const plain = { ...order, attributes: order.attributes.slice(0, 3) }
  const all = [plain, ...objects]
  const wire = (ref: string, entry = plain) =>
    listField(entry, ref, "wire", all)
  const logical = (ref: string, entry = plain) =>
    listField(entry, ref, "logical", all)
  const passport = [ID.client, ID.passport]

  it.each([
    ["the key", "id", "ref"],
    ["the version", "ver", "version"],
    ["an attribute", "client_col", "client"],
  ])("%s is its own in both forms", (_, column, name) => {
    expect(wire(column)).toEqual({ own: name })
    expect(logical(name)).toEqual({ own: name })
  })

  it("an own column wins over a path by its exact name", () => {
    expect(wire(way(ID.client, ID.title), order)).toEqual({ own: "odd" })
    expect(logical("client.title", order)).toEqual({ own: "client.title" })
    expect(wire(way(ID.client, ID.title))).toHaveProperty("steps")
    expect(logical("client.title")).toHaveProperty("steps")
  })

  it.each<[string, string[], string[], string[]]>([
    ["one reference", [ID.client, ID.title], ["client", "title"], [PARTY]],
    [
      "a reference to one object: its own target too",
      [ID.client, ID.country],
      ["client", "country"],
      [PARTY, COUNTRY],
    ],
    [
      "a reference to several kinds has no target of its own",
      [ID.client, ID.owner],
      ["client", "owner"],
      [PARTY],
    ],
    [
      "a lazy reference in the middle",
      [...passport, ID.region],
      ["client", "passport", "name"],
      [PARTY, COUNTRY],
    ],
    [
      "a standard attribute and a cycle",
      [ID.client, ID.parent, ID.parent, ID.title],
      ["client", "parent", "parent", "title"],
      [PARTY, PARTY, PARTY],
    ],
  ])("%s: both forms are one field", (_, ids, names, targets) => {
    const field = wire(ids.join("/"))
    expect(field).toMatchObject({
      attribute: { name: names.join("."), column: ids.join("/") },
      root: { name: "client" },
      targets,
    })
    expect(logical(names.join("."))).toEqual(field)
    if (!("steps" in field)) throw new Error("no path")
    expect(field.steps.map((step) => step.attribute.id)).toEqual(ids.slice(1))
    expect(field.steps.map((step) => step.object)).toEqual(
      targets.slice(0, field.steps.length)
    )
  })

  it("may always be empty, and a pair has its own label column", () => {
    const title = wire(way(ID.client, ID.title))
    expect(title).toHaveProperty("attribute.type", "String")
    expect(title).not.toHaveProperty("attribute.notNull")
    const ref = way(ID.client, ID.owner)
    expect(wire(ref)).toHaveProperty("attribute.pair.typeColumn", `${ref}_type`)
  })

  const parents = (n: number) => Array<string>(n).fill(ID.parent)
  it.each<[string, string, string]>([
    ["nothing", "", "unknown"],
    ["one step by id: an own field goes by its column", ID.client, "unknown"],
    ["an unknown start", way(id(98), ID.title), "unknown"],
    ["an unknown step", way(ID.client, id(98)), "unknown"],
    ["an attribute of another object", way(ID.client, ID.region), "unknown"],
    ["no name after the slash", way(ID.client, ""), "unknown"],
    [
      "a step into an object out of the catalog",
      way(ID.client, ID.old, ID.title),
      "unknown",
    ],
    ["a step after a value", way(ID.total, ID.title), "step"],
    ["a step after an array", way(ID.clients, ID.title), "step"],
    ["a step after several kinds", way(ID.client, ID.owner, ID.title), "step"],
    ["a lazy attribute at the end", way(ID.client, ID.photo), "type"],
    ["a lazy reference at the end", way(...passport), "type"],
    ["an array at the end", way(ID.client, ID.tags), "type"],
    ["a target out of the catalog", way(ID.client, ID.old), "type"],
    ["one kind of two out of the catalog", way(ID.client, ID.stranger), "type"],
    [
      "a seventh step that is not the name of the target",
      way(ID.client, ...parents(5), ID.country),
      "length",
    ],
    [
      "an eighth step, though it is the name",
      way(ID.client, ...parents(6), ID.title),
      "length",
    ],
  ])("refuses %s", (_, ref, refused) => {
    expect(wire(ref)).toEqual({ refused })
  })

  it("takes six steps, and a seventh to the name of the target", () => {
    expect(wire(way(ID.client, ...parents(4), ID.country))).toHaveProperty(
      "steps.length",
      5
    )
    expect(wire(way(ID.client, ...parents(5), ID.title))).toHaveProperty(
      "steps.length",
      6
    )
  })

  // Службовий реквізит не має id: форма імен не сміє назвати більше за форму id.
  it.each(["client.org", "client.nope", "client.", "toString.title"])(
    "refuses %s in names",
    (ref) => {
      expect(logical(ref)).toEqual({ refused: "unknown" })
    }
  )

  it("one form is not the other", () => {
    expect(wire("client.title")).toEqual({ refused: "unknown" })
    expect(logical(way(ID.client, ID.title))).toEqual({ refused: "unknown" })
  })
})

describe("the fields through references of one read", () => {
  const isForeign = (name: string) => name.includes("/")
  it("each once, at its first place, from the order and every leaf", () => {
    expect([
      ...foreignFields(
        {
          orderBy: [
            { attribute: "total", direction: "asc" },
            { attribute: "a/b", direction: "asc" },
          ],
          where: {
            and: [
              { attribute: "a/b", op: "isNull" },
              { attribute: "number", op: "eq", value: 1 },
              {
                or: [
                  { not: { attribute: "a/c", op: "isHidden" } },
                  { attribute: "a/d", op: "eq", value: 1 },
                ],
              },
            ],
          },
        },
        isForeign
      ),
    ]).toEqual([
      ["a/b", "orderBy.1.attribute"],
      ["a/c", "where.and.2.or.0.not.attribute"],
      ["a/d", "where.and.2.or.1.attribute"],
    ])
  })

  it("a condition of one leaf and no query at all", () => {
    const where = { attribute: "a/b", op: "isNull" as const }
    expect([...foreignFields({ where }, isForeign)]).toEqual([
      ["a/b", "where.attribute"],
    ])
    expect(foreignFields({}, isForeign).size).toBe(0)
  })
})
