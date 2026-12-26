import type { CatalogEntryAttribute } from "simetra/model"
import { describe, expect, it } from "vitest"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import type { FieldColumn } from "../../fields/columns"
import { readListAddress, writeListAddress } from "../list-address"
import type { SearchFields } from "../../fields/search-conditions"

const column = (
  name: string,
  type: CatalogEntryAttribute["type"]
): FieldColumn => ({
  name,
  attribute: catalogEntryAttribute({
    ...{ name, column: name, type, maxLength: 5 },
  }),
})
const COLUMNS = [
  column("name", "String"),
  column("code", "String"),
  column("number", "Integer"),
  column("active", "Boolean"),
]
const read = (
  q: unknown,
  fields: SearchFields,
  over: Partial<Parameters<typeof readListAddress>[2]> = {}
) =>
  readListAddress(
    COLUMNS,
    { q },
    { timezone: "UTC", keyName: "ref", fields, ...over }
  )

const has = (attribute: string, value: string) => ({
  ...{ attribute, op: "contains", value },
})
const BOTH: SearchFields = { fields: ["name", "code"], mode: "contains" }
const NOTHING = { attribute: "ref", op: "isNull" }

describe("the searched text of a list", () => {
  it.each<[string, unknown, SearchFields, object[]]>([
    [
      "every word is in some field, a repeated one counts once",
      " Болт  м8 болт ",
      BOTH,
      [
        { or: [has("name", "болт"), has("code", "болт")] },
        { or: [has("name", "м8"), has("code", "м8")] },
      ],
    ],
    [
      "a start is not split into words",
      "болт м8",
      { fields: ["name"], mode: "startsWith" },
      [{ attribute: "name", op: "startsWith", value: "болт м8" }],
    ],
    [
      "a number is matched whole, only by a word that is one",
      "12 м8",
      { fields: ["name", "number"], mode: "contains" },
      [
        {
          or: [has("name", "12"), { attribute: "number", op: "eq", value: 12 }],
        },
        has("name", "м8"),
      ],
    ],
    // Без умови список показав би все.
    [
      "a word no field can hold finds nothing",
      "м8",
      { fields: ["number"], mode: "contains" },
      [NOTHING],
    ],
    [
      "a number of a hand-written link",
      12,
      BOTH,
      [{ or: [has("name", "12"), has("code", "12")] }],
    ],
  ])("%s", (_, q, fields, conditions) => {
    const address = read(q, fields)
    expect(address.conditions).toEqual(conditions)
    expect(address.dropped).toEqual([])
    expect(writeListAddress(address)).toEqual({ q: String(q).trim() })
  })

  it("an empty text is no search", () => {
    expect(read("  ", BOTH)).toMatchObject({ conditions: [], dropped: [] })
  })

  it.each<[string, unknown]>([
    ["text no database stores", "a\u0000"],
    [
      "more words than a read takes",
      Array.from({ length: 60 }, (_, i) => `w${i}`).join(" "),
    ],
  ])("%s falls out with its name", (_, q) => {
    const address = read(q, BOTH)
    expect(address).toMatchObject({ conditions: [], dropped: ["q"] })
    expect(address.text).toBeUndefined()
  })

  it("the filter of the person stays when the search does not fit beside it", () => {
    const words = Array.from({ length: 20 }, (_, i) => `w${i}`).join(" ")
    const filter = {
      active: { eq: true },
      name: { contains: "a" },
      code: { contains: "b" },
      number: { from: 1, to: 2 },
    }
    const address = readListAddress(
      COLUMNS,
      { q: words, filter },
      { timezone: "UTC", keyName: "ref", fields: BOTH }
    )
    expect(read(words, BOTH).dropped).toEqual([])
    expect(address.filter.size).toBe(4)
    expect(address.dropped).toEqual(["q"])
  })
})
