import type { CatalogEntryAttribute } from "simetra/model"
import { describe, expect, it } from "vitest"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import type { FieldColumn } from "../../fields/columns"
import {
  readListAddress,
  writeListAddress,
  type ListSearch,
} from "../list-address"

const A = "00000000-0000-4000-8000-0000000000a1"

const column = (
  name: string,
  type: CatalogEntryAttribute["type"],
  extra: Partial<CatalogEntryAttribute> = {}
): FieldColumn => ({
  name,
  attribute: catalogEntryAttribute({
    name,
    column: name,
    type,
    maxLength: undefined,
    notNull: undefined,
    ...extra,
  }),
})

const COLUMNS = [
  column("title", "String", { maxLength: 10 }),
  column("code", "String", { notNull: true }),
  column("total", "Numeric", { precision: 12, scale: 2 }),
  column("day", "Date"),
  column("at", "DateTime"),
  column("active", "Boolean"),
  column("status", "Ref", {
    enumValues: [
      { name: "Open", label: "open" },
      { name: "Closed", label: "closed" },
    ],
  } as Partial<CatalogEntryAttribute>),
  column("payload", "Json"),
]

const read = (search: ListSearch) =>
  readListAddress(COLUMNS, search, { timezone: "Europe/Kyiv" })

describe("list address", () => {
  it.each<[string, ListSearch, object[]]>([
    [
      "text",
      { filter: { title: { contains: "a%" } } },
      [{ attribute: "title", op: "contains", value: "a%" }],
    ],
    [
      "starts",
      { filter: { title: { starts: "ab" } } },
      [{ attribute: "title", op: "startsWith", value: "ab" }],
    ],
    [
      "eq of a boolean",
      { filter: { active: { eq: false } } },
      [{ attribute: "active", op: "eq", value: false }],
    ],
    [
      "in",
      { filter: { status: { in: ["Open", "Closed"] } } },
      [{ attribute: "status", op: "in", value: ["Open", "Closed"] }],
    ],
    [
      // Рядок без значення лишається: сам `not` його забрав би.
      "except",
      { filter: { status: { except: ["Open", "Closed"] } } },
      [
        {
          or: [
            { attribute: "status", op: "isNull" },
            {
              not: { attribute: "status", op: "in", value: ["Open", "Closed"] },
            },
          ],
        },
      ],
    ],
    [
      "empty",
      { filter: { payload: { empty: true } } },
      [{ attribute: "payload", op: "isNull" }],
    ],
    [
      "numbers",
      { filter: { total: { from: "1.5", to: "20" } } },
      [
        { attribute: "total", op: "gte", value: "1.5" },
        { attribute: "total", op: "lte", value: "20" },
      ],
    ],
    [
      "days",
      { filter: { day: { from: "2026-12-01", to: "2026-12-25" } } },
      [
        { attribute: "day", op: "gte", value: "2026-12-01" },
        { attribute: "day", op: "lte", value: "2026-12-25" },
      ],
    ],
    [
      // 25 жовтня в Києві 25 годин: останній день — до півночі наступного.
      "days of moments, the last one whole",
      { filter: { at: { from: "2026-10-25", to: "2026-10-25" } } },
      [
        { attribute: "at", op: "gte", value: "2026-10-24T21:00:00Z" },
        { attribute: "at", op: "lt", value: "2026-10-25T22:00:00Z" },
      ],
    ],
  ])("%s: there and back", (_, search, conditions) => {
    const address = read({ sort: "-day", ...search })
    expect(address.conditions).toEqual(conditions)
    expect(address.orderBy).toEqual([{ attribute: "day", direction: "desc" }])
    expect(address.dropped).toEqual([])
    expect(writeListAddress(address)).toEqual({ sort: "-day", ...search })
  })

  // Чинна умова поруч лишається: хибна частина не забирає решти.
  it.each<[string, ListSearch, string[]]>([
    ["an unknown field", { filter: { nope: { eq: 1 } } }, ["nope"]],
    [
      "a prototype name",
      { filter: { constructor: { eq: 1 } } },
      ["constructor"],
    ],
    ["a wrong value", { filter: { total: { eq: "abc" } } }, ["total"]],
    ["a wrong day", { filter: { at: { from: "2026-02-30" } } }, ["at"]],
    ["an unknown choice", { filter: { status: { in: ["No"] } } }, ["status"]],
    [
      "except an unknown choice",
      { filter: { status: { except: ["No"] } } },
      ["status"],
    ],
    [
      "a kind of another type",
      { filter: { active: { contains: "a" } } },
      ["active"],
    ],
    [
      "emptiness of a filled field",
      { filter: { code: { empty: true } } },
      ["code"],
    ],
    [
      "two kinds at once",
      { filter: { total: { eq: "1", from: "1" } } },
      ["total"],
    ],
    ["null", { filter: { total: { eq: null } } }, ["total"]],
    [
      "text no database stores",
      { filter: { code: { eq: "a\u0000" } } },
      ["code"],
    ],
    [
      "too many choices",
      { filter: { status: { in: Array(201).fill("Open") } } },
      ["status"],
    ],
    ["a sort that is not a name", { sort: 5 }, ["sort"]],
  ])("%s falls out, the rest stays", (_, search, dropped) => {
    const address = read({
      ...search,
      filter: { ...(search.filter as object), title: { contains: "a" } },
    })
    expect(address.dropped).toEqual(dropped)
    expect(address.conditions).toEqual([
      { attribute: "title", op: "contains", value: "a" },
    ])
    expect(address.orderBy).toBeUndefined()
  })

  it("a filter that is not an object falls out", () => {
    expect(read({ filter: "x" })).toMatchObject({
      conditions: [],
      dropped: ["filter"],
    })
  })

  it("a condition that narrows nothing is no condition", () => {
    const address = read({
      filter: { status: { in: [] }, title: { contains: "" }, day: {} },
    })
    expect(address).toMatchObject({ conditions: [], dropped: [] })
    expect(writeListAddress(address)).toEqual({})
  })

  // Читання сторінками додає до умови власну: її розмір залежить від порядку.
  it.each([
    ["the sort of the address", { sort: "-day" }, []],
    ["the usual order", {}, [{ attribute: "day", direction: "asc" as const }]],
  ])("conditions past the limit of a read fall out: %s", (_, sort, usual) => {
    const fixed = Array.from({ length: 50 }, () => ({
      attribute: "title",
      op: "isNull" as const,
    }))
    const address = readListAddress(
      COLUMNS,
      { ...sort, filter: { active: { eq: true }, code: { eq: A } } },
      { timezone: "UTC", fixed, usual, keyName: "id" }
    )
    expect(address.conditions).toHaveLength(1)
    expect(address.dropped).toEqual(["code"])
  })

  // Умова сторінки за полем через посилання більша: у нього є ще «немає доступу».
  it("conditions past the limit of a read fall out: an order through a reference", () => {
    const judged = (attribute: string) =>
      readListAddress(
        COLUMNS,
        { filter: { active: { eq: true } } },
        {
          timezone: "UTC",
          fixed: Array.from({ length: 50 }, () => ({
            attribute: "title",
            op: "isNull" as const,
          })),
          asRead: () => [{ attribute, direction: "asc", nulls: "last" }],
          keyName: "id",
        }
      ).dropped
    expect(judged("title")).toEqual([])
    expect(judged("client.title")).toEqual(["active"])
  })
})
