import {
  reportFields,
  standardElementId,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogEntryReport,
  type CatalogIndex,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  fieldChoices,
  searchFields,
  type FieldChoiceOptions,
} from "../field-choice"

const REPORT = "00000000-0000-4000-8000-000000000001"
const REGISTER = "00000000-0000-4000-8000-000000000002"

const attribute = (
  name: string,
  over: Partial<CatalogEntryAttribute> = {}
): CatalogEntryAttribute => ({
  ...{ id: name, name, column: name, type: "String" },
  ...{ required: false, insert: true, update: true, ...over },
})
const ref = (name: string, object: string) =>
  attribute(name, { type: "Ref", ref: { object, constraint: name } })

/** Клієнт → менеджер → підрозділ → керівник (знову менеджер): коло посилань. */
const OBJECTS: Record<string, CatalogEntryAttribute[]> = {
  client: [
    attribute("City"),
    ref("Manager", "manager"),
    ref("Secret", "closed"),
    attribute("scope", { type: "UUID", service: true }),
    attribute("Notes", { type: "Json" }),
    attribute("Body", { load: "lazy" }),
    attribute("pair", {
      type: "UUID",
      pair: {
        typeColumn: "pair_type",
        targets: [{ object: { kind: "Catalog", name: "Client" }, label: "c" }],
      },
    }),
  ],
  manager: [attribute("Post"), ref("Department", "department")],
  department: [ref("Head", "manager")],
  closed: [attribute("Word")],
}
const DIMENSIONS = [
  { ...ref("Client", "client"), role: "dimension" },
  { ...ref("Vault", "closed"), role: "dimension" },
  { ...attribute("Total", { type: "Numeric" }), role: "resource" },
]

function choices(
  over: Partial<FieldChoiceOptions> = {},
  fields: unknown[] = [],
  objects = OBJECTS,
  dimensions: unknown[] = DIMENSIONS
) {
  const report = {
    ...{ id: REPORT, name: "Sales", fields },
    sources: [{ id: "source", name: "source", register: "register" }],
  } as unknown as CatalogEntryReport
  const catalog = {
    registerById: new Map([["register", { fields: dimensions }]]),
    byId: new Map(
      Object.entries(objects).map(([id, attributes]) => [
        id,
        { id, attributes } as unknown as CatalogEntry,
      ])
    ),
  } as unknown as CatalogIndex
  const register = {
    ...{ id: REGISTER, fields: dimensions },
    virtualTables: [
      {
        kind: "turnoversByPeriod",
        columns: [
          ...dimensions,
          ...["period", "recorder"].map((name) =>
            attribute(name, {
              id: standardElementId(REGISTER, { logicalName: name }),
            })
          ),
        ],
      },
    ],
  } as unknown as Parameters<typeof reportFields<CatalogEntryAttribute>>[1]
  const columns = reportFields(report, register, [...catalog.byId.values()])
  return fieldChoices({
    ...{ report, catalog, columns, depth: 4, hasRecorder: true },
    isReadable: ({ id }) => id !== "closed",
    titleOf: ({ name, title }) => title?.en ?? name,
    wordOf: (standard, step) => step ?? standard,
    ...over,
  })
}
const titles = (list: readonly { title: string; isOpenable: boolean }[]) =>
  list.map(({ title, isOpenable }) => `${title}${isOpenable ? "+" : ""}`)

describe("the tree of fields", () => {
  it("starts with the period, the dimensions and the document; numbers are not fields", () => {
    const { roots } = choices()
    // Вимір, цілі якого людина не читає, лишається, але далі не веде.
    expect(titles(roots)).toEqual(["period+", "Client+", "Vault", "recorder"])
    expect(titles(choices({ hasRecorder: false }).roots)).not.toContain(
      "recorder"
    )
  })

  it("the period itself is not taken, its steps are", () => {
    const { roots, childrenOf } = choices()
    const field = standardElementId(REPORT, { logicalName: "period" })
    expect(roots[0]!.field).toBeUndefined()
    expect(childrenOf(roots[0]!).map((one) => one.field)).toEqual(
      ["month", "quarter", "year", "day"].map((step) => ({ field, step }))
    )
  })

  it("a reference opens what can be grouped by and read; a circle goes to the limit", () => {
    const { roots, childrenOf } = choices()
    const client = childrenOf(roots[1]!)
    expect(titles(client)).toEqual(["City", "Manager+", "pair"])
    const manager = childrenOf(client[1]!)
    const department = childrenOf(manager[1]!)
    // Четверте ім'я — останнє, хоч керівник і посилається далі.
    expect(titles(department)).toEqual(["Head"])
    expect(department[0]!.way).toEqual([
      ...["Client", "Manager", "Department", "Head"],
    ])
    expect(department[0]!.field).toEqual({
      field: "Client/Manager/Department/Head",
    })
    expect(childrenOf(department[0]!)).toEqual([])
  })

  it("starts with what names a record and ends with what the system keeps", () => {
    const standard = (name: string) =>
      attribute(name, { id: standardElementId(REPORT, { logicalName: name }) })
    const names = [
      ...["deletionMark", "description", "predefinedName"],
      ...["updatedAt", "code", "createdAt"],
    ].map(standard)
    const objects = { thing: [...names, attribute("Weight")] }
    const { roots, childrenOf, find } = choices({}, [], objects, [
      { ...ref("Thing", "thing"), role: "dimension" },
    ])
    expect(titles(childrenOf(roots[1]!))).toEqual([
      ...["code", "description", "Weight"],
      ...["deletionMark", "createdAt", "updatedAt"],
    ])
    // Збережене з ним поле не названо недоступним: його лише не пропонують.
    expect(find({ field: `Thing/${REPORT}#predefinedName` })?.title).toBe(
      "predefinedName"
    )
  })

  // Мутація: крок поля з коду шукають у шляху, якого воно не має.
  it("a field computed by code is not offered yet, and its settings do not break the window", () => {
    const computed = { of: "Client", attribute: attribute("mark") }
    const { roots, find } = choices({}, [{ id: "f1", name: "mark", computed }])
    expect(find({ field: "f1" })).toBeUndefined()
    expect(roots[1]!.title).toBe("Client")
  })

  it("a field of the developer stands in its place under its own name and id", () => {
    const from = { source: "source", attribute: "Client", dimension: "Client" }
    const { roots, childrenOf } = choices({}, [
      { id: "f1", name: "buyer", title: { en: "Buyer" }, from: [from] },
      {
        ...{ id: "f2", name: "boss", title: { en: "Boss" } },
        from: [
          { ...from, through: [{ object: "client", attribute: "Manager" }] },
        ],
      },
    ])
    expect(roots[1]).toMatchObject({ title: "Buyer", field: { field: "f1" } })
    const boss = childrenOf(roots[1]!)[1]!
    // Назване розробником починає назву шляху наново, а пошук знає й те, що над ним.
    expect(boss).toMatchObject({
      ...{ way: ["Boss"], also: "Buyer" },
      field: { field: "f2" },
    })
    // Далі шлях іде за реквізитами, а не за `id` оголошення.
    expect(childrenOf(boss)[0]!.field).toEqual({ field: "Client/Manager/Post" })
  })
})

describe("the search", () => {
  const ways = (text: string, options = {}) => {
    const { found, stop } = searchFields(choices(), text, options)
    return [found.map(({ way }) => way.join(".")), stop]
  }
  it("takes the words of the whole way in any order, the shortest way first", () => {
    expect(ways("MANAGER cli")).toEqual([
      [
        "Client.Manager",
        "Client.Manager.Post",
        "Client.Manager.Department",
        "Client.Manager.Department.Head",
      ],
      undefined,
    ])
    expect(ways("client.city")).toEqual([["Client.City"], undefined])
    expect(ways("month")).toEqual([["month"], undefined])
    // Крок періоду знають і за словом «період».
    expect(ways("period")[0]).toEqual(["month", "quarter", "year", "day"])
    expect(ways("period day")).toEqual([["day"], undefined])
    expect(ways("  ")).toEqual([[], undefined])
  })

  it("says what it has not looked through; «nothing» is only after everything", () => {
    expect(ways("nothing")).toEqual([[], undefined])
    expect(ways("client", { limit: 2 })[1]).toEqual({ by: "found" })
    expect(ways("client", { limit: 7 })[1]).toBeUndefined()
    expect(ways("head", { visits: 12 })).toEqual([
      [],
      { by: "depth", levels: 2 },
    ])
  })

  it("a large catalog where everything refers to everything answers at once", () => {
    const names = Array.from({ length: 200 }, (_, i) => `o${i}`)
    const objects = Object.fromEntries(
      names.map((name, i) => [
        name,
        [
          ...Array.from({ length: 15 }, (_, n) => attribute(`text${n}`)),
          ...Array.from({ length: 8 }, (_, n) =>
            ref(`ref${n}`, names[(i * 8 + n + 1) % names.length]!)
          ),
        ],
      ])
    )
    const made = choices({ depth: 6 }, [], objects, [
      { ...ref("First", "o0"), role: "dimension" },
    ])
    let built = 0
    const childrenOf: typeof made.childrenOf = (one) => {
      const children = made.childrenOf(one)
      built += children.length
      return children
    }
    const { stop } = searchFields({ ...made, childrenOf }, "zzz")
    expect(stop).toEqual({ by: "depth", levels: 5 })
    // Лічба, а не час: годинник під навантаженням бреше.
    expect(built).toBeLessThan(21_000)
  })
})
