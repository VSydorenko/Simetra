import { describe, expect, it } from "vitest"
import {
  wireReadResultSchema,
  type WireReadQuery,
  type WireReadResult,
} from "../envelope"
import {
  catalogIndex,
  readQueryFromWire,
  readQueryToWire,
  readResultFromWire,
  readResultToWire,
} from "../mapping"
import type { Filter, ReadQuery, ReadQueryValue } from "../read"
import { WireDecodeError, WireEncodeError } from "../wire"
import { catalogEntry, catalogEntryAttribute } from "./entries"

// Поля через посилання в мережі (спека динамічних списків §5.1): порядок і
// відбір списку й лічильника називають шлях id, клітинки йдуть поруч із
// рядками.

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const attr = (
  n: number,
  name: string,
  extra: Parameters<typeof catalogEntryAttribute>[0] = {}
) => catalogEntryAttribute({ id: id(n), name, column: `${name}_col`, ...extra })
const refTo = (n: number, name: string, object: string) =>
  attr(n, name, {
    type: "Ref",
    maxLength: undefined,
    ref: { object, constraint: `${name}_fkey` },
  })

const country = catalogEntry({
  id: id(1),
  name: "Country",
  attributes: [attr(11, "name")],
})
const client = catalogEntry({
  id: id(2),
  name: "Client",
  attributes: [
    attr(21, "title"),
    attr(22, "big", { type: "BigInt", maxLength: undefined }),
    attr(23, "grade", {
      type: "Ref",
      maxLength: undefined,
      enumValues: [{ name: "High", label: "high" }],
    }),
    refTo(24, "country", country.id),
  ],
})
const deal = catalogEntry({
  id: id(3),
  name: "Deal",
  attributes: [
    refTo(31, "client", client.id),
    // Власна колонка з «/» у фізичному імені виграє в шляху.
    attr(32, "odd", { column: `${id(31)}/${id(21)}` }),
  ],
})
const index = catalogIndex([deal, client, country])
const DEAL = { kind: "Catalog" as const, name: "Deal" }
const KEY = id(9)

const TITLE = `${id(31)}/${id(21)}`
const BIG = `${id(31)}/${id(22)}`
const GRADE = `${id(31)}/${id(23)}`
const COUNTRY = `${id(31)}/${id(24)}/${id(11)}`

const toWire = (query: ReadQuery) => {
  const mapped = readQueryToWire(index, query)
  if (!mapped.ok) throw new Error(JSON.stringify(mapped.invalid))
  return mapped.value
}

describe("a path through references in the query of a list and a count", () => {
  const conditions = (big: unknown, grade: string, name: string) =>
    ({
      and: [
        { attribute: name, op: "isHidden" },
        { attribute: "client.big", op: "in", value: [big, null] },
        { not: { attribute: "client.grade", op: "eq", value: grade } },
      ],
      // `isHidden` є лише в умові списку (`ObjectFilter`), не в типі запиту.
    }) as unknown as Filter

  it.each<[string, ReadQuery, object]>([
    [
      "a list",
      {
        object: DEAL,
        limit: 5,
        orderBy: [
          { attribute: "client.country.name", direction: "asc" },
          { attribute: "ref", direction: "desc" },
        ],
        where: conditions("12", "High", "client.country.name"),
      },
      {
        object: deal.id,
        limit: 5,
        orderBy: [
          { attribute: COUNTRY, direction: "asc" },
          { attribute: "id", direction: "desc" },
        ],
        where: {
          and: [
            { attribute: COUNTRY, op: "isHidden" },
            { attribute: BIG, op: "in", value: ["12", null] },
            { not: { attribute: GRADE, op: "eq", value: "high" } },
          ],
        },
      },
    ],
    [
      "a count",
      {
        object: DEAL,
        count: true,
        where: { attribute: "client.country.name", op: "isNull" },
      },
      {
        object: deal.id,
        count: true,
        where: { attribute: COUNTRY, op: "isNull" },
      },
    ],
  ])("goes to the wire and back: %s", (_, logical, wire) => {
    expect(toWire(logical)).toStrictEqual(wire)
    expect(readQueryFromWire(index, wire as WireReadQuery)).toStrictEqual({
      ok: true,
      value: logical,
    })
  })

  it("takes an own column by its exact name before a path", () => {
    expect(
      readQueryFromWire(index, {
        object: deal.id,
        limit: 1,
        orderBy: [{ attribute: TITLE, direction: "asc" }],
      })
    ).toMatchObject({ value: { orderBy: [{ attribute: "odd" }] } })
  })

  const order = (attribute: string) => ({
    limit: 1,
    orderBy: [{ attribute, direction: "asc" as const }],
  })

  it("refuses a path the catalog does not know like an unknown column", () => {
    const column = `${id(31)}/${id(99)}`
    expect(
      readQueryFromWire(index, { object: deal.id, ...order(column) })
    ).toStrictEqual({ ok: false, unknown: { object: deal.id, column } })
    expect(
      readQueryToWire(index, { object: DEAL, ...order("client.nope") })
    ).toStrictEqual({
      ok: false,
      invalid: {
        code: "command.invalid",
        path: "orderBy.0.attribute",
        pathKind: "structural",
      },
    })
  })

  it("refuses a path that leads to no field with the reason of the read", () => {
    const invalid = {
      code: "command.invalid",
      path: "where.attribute",
      pathKind: "structural",
      reason: "field-path",
    }
    // Крок після значення: звірка сумісності такий шлях пропускає.
    const where = (attribute: string) => ({
      where: { attribute, op: "isNull" as const },
      count: true as const,
    })
    expect(
      readQueryFromWire(index, {
        object: deal.id,
        ...where(`${TITLE.replace(id(31), id(32))}/${id(21)}`),
      })
    ).toStrictEqual({ ok: false, invalid })
    expect(
      readQueryToWire(index, { object: DEAL, ...where("odd.title") })
    ).toStrictEqual({ ok: false, invalid })
  })

  it.each<[string, object]>([
    ["groups", { groupBy: [{ attribute: TITLE.replace("/", "/x") }] }],
    [
      "the condition of groups",
      { groupBy: [], where: { attribute: BIG, op: "isNull" } },
    ],
    [
      "lines of a section",
      { tabularSection: deal.tabularSections[0]!.id, ...order(BIG) },
    ],
  ])("does not take a path in %s", (_, rest) => {
    expect(
      readQueryFromWire(index, { object: deal.id, ...rest } as WireReadQuery)
    ).toMatchObject({ ok: false, unknown: { object: deal.id } })
  })
})

describe("cells of a list on the wire", () => {
  const query: ReadQuery = {
    object: DEAL,
    limit: 5,
    orderBy: [{ attribute: "client.big", direction: "asc" }],
    where: {
      or: [
        { attribute: "client.grade", op: "isNull" },
        { attribute: "client.big", op: "isNull" },
      ],
    },
  }
  const logical = {
    rows: [{ ref: KEY, version: 1 }, { known: 0 }],
    cells: [
      { values: { "client.big": 12n, "client.grade": "High" } },
      {
        values: { "client.big": null, "client.grade": null },
        hidden: ["client.grade"],
      },
    ],
  } as unknown as ReadQueryValue
  const wire: WireReadResult = {
    rows: [{ id: KEY, version: "1" }, 0],
    cells: [
      { values: { [BIG]: "12", [GRADE]: "high" } },
      { values: { [BIG]: null, [GRADE]: null }, hidden: [GRADE] },
    ],
  }

  it("goes to the wire and back, markers with their cells", () => {
    const encoded = readResultToWire(index, query, logical)
    expect(encoded).toStrictEqual(wire)
    expect(wireReadResultSchema.parse(encoded)).toStrictEqual(wire)
    expect(readResultFromWire(index, query, wire)).toStrictEqual(logical)
  })

  it("keeps a label outside the catalog as sent and unknown", () => {
    const decoded = readResultFromWire(index, query, {
      rows: [0],
      cells: [{ values: { [BIG]: null, [GRADE]: "new" } }],
    })
    expect(decoded).toStrictEqual({
      rows: [{ known: 0 }],
      cells: [{ values: { "client.big": null, "client.grade": undefined } }],
    })
  })

  it("has none for a query without fields through references", () => {
    const plain: ReadQuery = { object: DEAL, limit: 5 }
    const rows = { rows: [{ ref: KEY, version: 1 }] }
    expect(JSON.stringify(readResultToWire(index, plain, rows))).toBe(
      `{"rows":[{"id":"${KEY}","version":"1"}]}`
    )
    expect(() => readResultFromWire(index, plain, wire)).toThrow(
      WireDecodeError
    )
    expect(() => readResultToWire(index, plain, logical)).toThrow(
      WireEncodeError
    )
  })

  const one = (values: object, hidden?: string[]) => ({
    rows: [0],
    cells: [{ values, ...(hidden === undefined ? {} : { hidden }) }],
  })
  const both = { [BIG]: null, [GRADE]: null }

  it.each<[string, object]>([
    ["no cells", { rows: [0] }],
    ["fewer cells than rows", { ...wire, cells: wire.cells!.slice(1) }],
    ["more cells than rows", { ...wire, rows: [0] }],
    ["a field the query does not name", one({ ...both, [TITLE]: null })],
    ["a missing field", one({ [BIG]: null })],
    ["a hidden field with a value", one({ ...both, [BIG]: "1" }, [BIG])],
    ["a hidden field the query does not name", one(both, [TITLE])],
    ["a value of another form", one({ ...both, [BIG]: 1 })],
  ])("refuses %s", (_, answer) => {
    expect(() =>
      readResultFromWire(index, query, answer as WireReadResult)
    ).toThrow(WireDecodeError)
  })
})
