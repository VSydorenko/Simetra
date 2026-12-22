import { describe, expect, it } from "vitest"
import {
  fieldOrderRefusal,
  fieldOrderable,
  filterOperatorAllowed,
  filterOperatorRefusal,
  OPERATOR_REASONS,
  type FilterFieldType,
  type FilterOperator,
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

  it("the reasons are stable codes", () => {
    expect(OPERATOR_REASONS).toEqual({
      onlyIsNull: "only-isNull",
      equalityOnly: "equality-only",
      textOnly: "text-only",
    })
  })
})
