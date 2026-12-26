import { describe, expect, it } from "vitest"
import {
  attributeGroupable,
  attributeSummable,
  fieldOrderRefusal,
  fieldOrderable,
  filterOperatorAllowed,
  filterOperatorRefusal,
  OPERATOR_REASONS,
  type FilterFieldType,
  type FilterOperator,
  type LogicalType,
} from "../.."

/**
 * Таблиця «оператор × тип» (спека таблиці операторів §5.1). Очікування —
 * буквальні: тест рівності бази й JS зміну клітинки не бачить, бо змінюються
 * обидві сторони.
 */

type Reason = "only-isNull" | "equality-only" | "text-only"
type Row = Record<FilterOperator, Reason | undefined>

const TEXT: Row = {
  eq: undefined,
  ne: undefined,
  lt: undefined,
  lte: undefined,
  gt: undefined,
  gte: undefined,
  in: undefined,
  isNull: undefined,
  contains: undefined,
  startsWith: undefined,
}
const ORDER: Row = {
  eq: undefined,
  ne: undefined,
  lt: undefined,
  lte: undefined,
  gt: undefined,
  gte: undefined,
  in: undefined,
  isNull: undefined,
  contains: "text-only",
  startsWith: "text-only",
}
const EQUALITY: Row = {
  eq: undefined,
  ne: undefined,
  lt: "equality-only",
  lte: "equality-only",
  gt: "equality-only",
  gte: "equality-only",
  in: undefined,
  isNull: undefined,
  contains: "text-only",
  startsWith: "text-only",
}
const PRESENCE: Row = {
  eq: "only-isNull",
  ne: "only-isNull",
  lt: "only-isNull",
  lte: "only-isNull",
  gt: "only-isNull",
  gte: "only-isNull",
  in: "only-isNull",
  isNull: undefined,
  contains: "only-isNull",
  startsWith: "only-isNull",
}

// `Record` за типом: новий тип без рядка тут не пройде typecheck.
const ROWS: Record<FilterFieldType, Row> = {
  String: TEXT,
  Text: TEXT,
  Integer: ORDER,
  SmallInt: ORDER,
  BigInt: ORDER,
  Numeric: ORDER,
  Boolean: ORDER,
  Date: ORDER,
  DateTime: ORDER,
  Key: ORDER,
  LineNumber: ORDER,
  Ref: EQUALITY,
  UUID: EQUALITY,
  Version: EQUALITY,
  Parent: EQUALITY,
  Bytes: PRESENCE,
  Json: PRESENCE,
  RichText: PRESENCE,
  Raw: PRESENCE,
}

const refusals = (type: FilterFieldType, array?: boolean) =>
  Object.fromEntries(
    Object.keys(TEXT).map((op) => [
      op,
      filterOperatorRefusal({ type, array }, op as FilterOperator),
    ])
  )

describe("filter operators by type", () => {
  it.each(Object.entries(ROWS) as [FilterFieldType, Row][])(
    "%s",
    (type, row) => {
      expect(refusals(type)).toStrictEqual(row)
      expect(fieldOrderable({ type })).toBe(row.lt === undefined)
      expect(fieldOrderRefusal({ type })).toBe(row.lt)
      for (const op of Object.keys(row) as FilterOperator[]) {
        expect(filterOperatorAllowed({ type }, op)).toBe(row[op] === undefined)
      }
    }
  )

  it.each(Object.keys(ROWS) as FilterFieldType[])(
    "an array of %s has isNull only",
    (type) => {
      expect(refusals(type, true)).toStrictEqual(PRESENCE)
      expect(fieldOrderable({ type, array: true })).toBe(false)
    }
  )

  it("a reference to an enumeration has the order of its values", () => {
    const enumValues = [{ name: "Low", label: "low" }]
    expect(filterOperatorRefusal({ type: "Ref", enumValues }, "lt")).toBe(
      undefined
    )
    expect(filterOperatorRefusal({ type: "Ref", enumValues }, "contains")).toBe(
      "text-only"
    )
    expect(
      filterOperatorRefusal({ type: "Ref", enumValues, array: true }, "eq")
    ).toBe("only-isNull")
  })

  it("the reasons are stable codes", () => {
    expect(OPERATOR_REASONS).toEqual({
      onlyIsNull: "only-isNull",
      equalityOnly: "equality-only",
      textOnly: "text-only",
    })
  })
})

/** Що групується й що підсумовується (спека групування читання §5.1). */
const AGGREGATES: Record<
  LogicalType | "Raw",
  { groupable: boolean; summable: boolean }
> = {
  String: { groupable: true, summable: false },
  Text: { groupable: true, summable: false },
  Integer: { groupable: true, summable: true },
  SmallInt: { groupable: true, summable: true },
  BigInt: { groupable: true, summable: true },
  Numeric: { groupable: true, summable: true },
  Boolean: { groupable: true, summable: false },
  Date: { groupable: true, summable: false },
  DateTime: { groupable: true, summable: false },
  Ref: { groupable: true, summable: false },
  UUID: { groupable: true, summable: false },
  Bytes: { groupable: false, summable: false },
  Json: { groupable: false, summable: false },
  RichText: { groupable: false, summable: false },
  Raw: { groupable: false, summable: false },
}

describe("grouping and summing by attribute", () => {
  it.each(Object.entries(AGGREGATES) as [LogicalType | "Raw", object][])(
    "%s",
    (type, expected) => {
      expect({
        groupable: attributeGroupable({ type }),
        summable: attributeSummable({ type }),
      }).toStrictEqual(expected)
      // Лінивість і масив відмовляють кожна окремо від типу.
      expect(attributeGroupable({ type, load: "lazy" })).toBe(false)
      expect(attributeSummable({ type, load: "lazy" })).toBe(false)
      expect(attributeGroupable({ type, array: true })).toBe(false)
      expect(attributeSummable({ type, array: true })).toBe(false)
    }
  )

  it("refuses a field with no attribute: the key and the version", () => {
    expect(attributeGroupable(undefined)).toBe(false)
    expect(attributeSummable(undefined)).toBe(false)
  })
})
