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
import type { ObjectFilter, ReadQuery, ReadQueryValue } from "../read"
import { WireDecodeError, WireEncodeError } from "../wire"
import { catalogEntry, catalogEntryAttribute } from "./entries"
import { standardElementId } from "../../schemas"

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
  presentation: { attribute: "name" },
  attributes: [attr(11, "name")],
})
const contractOf = (logicalName: string, type: "String" | "DateTime") =>
  attr(0, logicalName, {
    id: standardElementId(id(4), { logicalName }),
    type,
    maxLength: undefined,
  })
const contract = catalogEntry({
  id: id(4),
  kind: "Document",
  name: "Contract",
  presentation: { attribute: "number" },
  attributes: [contractOf("number", "String"), contractOf("date", "DateTime")],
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
    refTo(25, "contract", contract.id),
    attr(26, "owner", {
      type: "Ref",
      maxLength: undefined,
      pair: {
        typeColumn: "owner_type",
        targets: [
          { object: { kind: "Catalog", name: "Client" }, label: "client" },
          { object: { kind: "Document", name: "Contract" }, label: "contract" },
        ],
      },
    }),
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
const index = catalogIndex([deal, client, country, contract])
const DEAL = { kind: "Catalog" as const, name: "Deal" }
const KEY = id(9)

const TITLE = `${id(31)}/${id(21)}`
const BIG = `${id(31)}/${id(22)}`
const GRADE = `${id(31)}/${id(23)}`
const COUNTRY = `${id(31)}/${id(24)}/${id(11)}`
const COUNTRY_REF = `${id(31)}/${id(24)}`
const CONTRACT = `${id(31)}/${id(25)}`
const OWNER = `${id(31)}/${id(26)}`

const toWire = (query: ReadQuery) => {
  const mapped = readQueryToWire(index, query)
  if (!mapped.ok) throw new Error(JSON.stringify(mapped.invalid))
  return mapped.value
}

describe("a path through references in the query of a list and a count", () => {
  const conditions = (
    big: unknown,
    grade: string,
    name: string
  ): ObjectFilter => ({
    and: [
      { attribute: name, op: "isHidden" },
      { attribute: "client.big", op: "in", value: [big, null] },
      { not: { attribute: "client.grade", op: "eq", value: grade } },
    ],
  })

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
    ["groups", { groupBy: [{ attribute: BIG }] }],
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

describe("values by keys on the wire", () => {
  const logical = (...values: string[]): ReadQuery => ({
    object: DEAL,
    keys: [KEY],
    values,
  })
  const wire = (...values: string[]) => ({
    object: deal.id,
    keys: [KEY],
    values,
  })

  it("name paths, a reference to several kinds too", () => {
    const query = logical("client.title", "client.owner", "client.country")
    const sent = wire(`${id(31)}/${id(21)}`, OWNER, COUNTRY_REF)
    expect(toWire(query)).toStrictEqual(sent)
    expect(readQueryFromWire(index, wire(OWNER, BIG))).toStrictEqual({
      ok: true,
      value: logical("client.owner", "client.big"),
    })
  })

  it("refuse an own field, and a path unknown to the catalog", () => {
    const refusal = {
      ...{ code: "command.invalid", path: "values.1" },
      pathKind: "structural",
    }
    const own = {
      ok: false,
      invalid: { ...refusal, reason: "field-path" },
    }
    expect(
      readQueryToWire(index, logical("client.big", "client"))
    ).toStrictEqual(own)
    expect(readQueryFromWire(index, wire(BIG, "client_col"))).toStrictEqual(own)
    expect(readQueryToWire(index, logical("client.big", "no"))).toStrictEqual({
      ok: false,
      invalid: refusal,
    })
    const column = `${id(31)}/${id(99)}`
    expect(readQueryFromWire(index, wire(column))).toStrictEqual({
      ok: false,
      unknown: { object: deal.id, column },
    })
  })

  it("are the only place of a reference to several kinds", () => {
    const where = { attribute: OWNER, op: "isNull" as const }
    expect(
      readQueryFromWire(index, { object: deal.id, limit: 1, where })
    ).toMatchObject({ ok: false, invalid: { reason: "field-path" } })
  })

  const names = ["client.country", "client.contract", "client.owner"]
  const query = logical(...names)
  const answer = (values: unknown[], hidden?: string[]) =>
    ({
      rows: [{ ref: KEY, version: 1 }],
      cells: [
        {
          values: Object.fromEntries(names.map((name, i) => [name, values[i]])),
          ...(hidden === undefined ? {} : { hidden }),
        },
      ],
    }) as unknown as ReadQueryValue
  const wired = (values: unknown[], hidden?: string[]) =>
    ({
      rows: [{ id: KEY, version: "1" }],
      cells: [
        {
          values: {
            [COUNTRY_REF]: values[0],
            [CONTRACT]: values[1],
            [OWNER]: values[2],
          },
          ...(hidden === undefined ? {} : { hidden }),
        },
      ],
    }) as WireReadResult
  const utc = "2027-01-02T10:00:00.000000Z"
  const land = { id: id(91), name: "Країна" }
  const paper = { id: id(92), name: "0001", date: utc }

  it.each<[string, ReadQueryValue, WireReadResult]>([
    [
      "the key and the name, the date of a document, the kind of several",
      answer([land, paper, { type: "Document.Contract", ...paper }]),
      wired([land, paper, { type: "contract", ...paper }]),
    ],
    [
      "a row without a name, an empty reference, a kind without a date",
      answer([
        { id: id(91), name: null },
        null,
        { type: "Catalog.Client", id: id(93), name: null },
      ]),
      wired([
        { id: id(91), name: null },
        null,
        { type: "client", id: id(93), name: null },
      ]),
    ],
    [
      "a hidden reference has neither key nor kind",
      answer([land, null, null], ["client.owner"]),
      wired([land, null, null], [OWNER]),
    ],
  ])("carry %s", (_, value, sent) => {
    expect(readResultToWire(index, query, value)).toStrictEqual(sent)
    expect(wireReadResultSchema.parse(sent)).toStrictEqual(sent)
    expect(readResultFromWire(index, query, sent)).toStrictEqual(value)
  })

  it("bring the moment of the database to UTC", () => {
    const date = "2027-01-02T12:00:00+02:00"
    expect(
      readResultToWire(index, query, answer([null, { ...paper, date }, null]))
    ).toStrictEqual(wired([null, paper, null]))
  })

  it("keep a kind newer than the catalog unknown", () => {
    const newer = { type: "future", id: id(93), name: "x" }
    const { cells } = readResultFromWire(
      index,
      query,
      wired([null, null, newer])
    ) as { cells: { values: object }[] }
    expect(cells[0]!.values).toStrictEqual({
      "client.country": null,
      "client.contract": null,
      "client.owner": undefined,
    })
  })

  // Форма одна для обох боків: хибну клітинку не випускає сервер і не бере клієнт.
  it.each<[string, unknown[], true?]>([
    ["a bare key", [id(91), null, null]],
    ["a key that is no uuid", [{ ...land, id: "1" }, null, null]],
    ["no name", [{ id: id(91) }, null, null]],
    ["a name that is no text", [{ ...land, name: 1 }, null, null]],
    ["a kind in a reference to one", [{ type: "client", ...land }, null, null]],
    ["a date the kind has not", [{ ...land, date: utc }, null, null]],
    ["a document without its date", [null, { ...land }, null]],
    ["a date that is no moment", [null, { ...paper, date: "x" }, null]],
    ["several kinds without the kind", [null, null, paper]],
    [
      "a name of a kind that has none",
      [null, null, { type: "client", ...land }],
    ],
    ["a hidden reference with its key", [land, null, null], true],
  ])("refuse %s", (_, values, isHidden) => {
    const logicalValues = values.map((value) =>
      (value as { type?: string } | null)?.type === "client"
        ? { ...(value as object), type: "Catalog.Client" }
        : value
    )
    expect(() =>
      readResultToWire(
        index,
        query,
        answer(logicalValues, isHidden && ["client.country"])
      )
    ).toThrow(WireEncodeError)
    expect(() =>
      readResultFromWire(index, query, wired(values, isHidden && [COUNTRY_REF]))
    ).toThrow(WireDecodeError)
  })

  it("refuse an answer with a field the query does not name", () => {
    expect(() =>
      readResultToWire(index, logical("client.big"), {
        rows: [{ ref: KEY, version: 1 }],
        cells: [{ values: { "client.big": 1n, "client.title": "x" } }],
      })
    ).toThrow(WireEncodeError)
  })

  it("refuse an answer without a field", () => {
    expect(() =>
      readResultToWire(index, logical("client.big"), {
        rows: [{ ref: KEY, version: 1 }],
        cells: [{ values: {} }],
      })
    ).toThrow(WireEncodeError)
  })
})

describe("a list ordered by the name of a reference on the path", () => {
  const query: ReadQuery = {
    object: DEAL,
    limit: 5,
    orderBy: [{ attribute: "client.country.name", direction: "asc" }],
  }
  const land = { id: id(91), name: "Країна" }
  const rows = [{ id: KEY, version: "1" }]

  it("carries the cell of that reference", () => {
    const wire = {
      rows,
      cells: [{ values: { [COUNTRY]: "Країна", [COUNTRY_REF]: land } }],
    }
    const value = readResultFromWire(index, query, wire)
    expect(value).toMatchObject({
      cells: [
        {
          values: { "client.country.name": "Країна", "client.country": land },
        },
      ],
    })
    expect(readResultToWire(index, query, value)).toStrictEqual(wire)
  })

  it("refuses an answer without it", () => {
    expect(() =>
      readResultFromWire(index, query, {
        rows,
        cells: [{ values: { [COUNTRY]: "Країна" } }],
      })
    ).toThrow(WireDecodeError)
  })
})
