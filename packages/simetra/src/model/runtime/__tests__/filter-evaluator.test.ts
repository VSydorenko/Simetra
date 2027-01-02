import { describe, expect, it, vi } from "vitest"
import { CommandFailure } from "../errors"
import {
  compareRows,
  compileFilter,
  fieldInfoOf,
  fieldInfoOfColumns,
  filterCollator,
  nullableOf,
} from "../filter-evaluator"
import { HIDDEN_VALUE, keysetFilter } from "../keyset"
import type { Filter, ObjectFilter, OrderBy } from "../read"
import {
  FILTER_CASES,
  FILTER_REFUSALS,
  FILTER_ROWS,
  filterObject,
  key,
} from "./filter-fixture"

const info = fieldInfoOf(filterObject)
const collator = filterCollator("en-US")

/** Номери рядків фікстури, які пропускає фільтр. */
const selected = (
  filter: Filter,
  rows: readonly Record<string, unknown>[] = FILTER_ROWS
) =>
  rows
    .filter(compileFilter(filter, info, collator))
    .map((row) => Number((row.ref as string).slice(-12)))

const refusal = (fn: () => unknown) => {
  try {
    fn()
  } catch (error) {
    if (error instanceof CommandFailure) return error.error
    throw error
  }
  throw new Error("no refusal")
}

describe("nullableOf", () => {
  // `required` — «обов'язкова при вставці»: NOT NULL з DEFAULT не обов'язкова,
  // але NULL не вміщає, тож гілку `isNull` keyset не повинен брати.
  const withNotNull = fieldInfoOf({
    ...filterObject,
    attributes: filterObject.attributes.map((a) =>
      a.name === "count" ? { ...a, required: false, notNull: true as const } : a
    ),
  })

  it("treats a NOT NULL column with a default as not nullable", () => {
    expect(nullableOf(withNotNull)("count")).toBe(false)
  })

  it("treats a column without the NOT NULL fact as nullable", () => {
    expect(nullableOf(withNotNull)("small")).toBe(true)
    expect(nullableOf(info)("count")).toBe(true)
  })

  it("takes no isNull branch for the NOT NULL column only", () => {
    const orderBy: OrderBy = [{ attribute: "count", direction: "asc" }]
    const hasIsNull = (nullable: (name: string) => boolean) =>
      JSON.stringify(
        keysetFilter(
          orderBy,
          { values: FILTER_ROWS[0]!, key: key(1), direction: "after" },
          "ref",
          nullable
        )
      ).includes('"isNull"')
    expect(hasIsNull(nullableOf(withNotNull))).toBe(false)
    expect(hasIsNull(nullableOf(info))).toBe(true)
  })
})

describe("compileFilter", () => {
  it.each(FILTER_CASES)("%s", (_, filter, expected) => {
    expect(selected(filter)).toEqual(expected)
  })

  it.each(FILTER_REFUSALS)("refuses %s", (_, filter, error) => {
    expect(refusal(() => selected(filter))).toEqual(error)
  })

  it("refuses at compilation, before any row", () => {
    expect(
      refusal(() =>
        compileFilter({ attribute: "nope", op: "isNull" }, info, collator)
      )
    ).toEqual({
      code: "command.invalid",
      path: "where.attribute",
      pathKind: "structural",
    })
  })
})

// Стан «немає доступу» й поле за посиланням у самому рядку не лежать.
describe("a field through references in a filter of rows", () => {
  it.each<[string, ObjectFilter, string]>([
    ["isHidden of an own field", { attribute: "count", op: "isHidden" }, "op"],
    ["a path", { attribute: "owner.name", op: "isNull" }, "attribute"],
  ])("refuses %s", (_, leaf, at) => {
    expect(refusal(() => compileFilter({ not: leaf }, info, collator))).toEqual(
      {
        code: "command.invalid",
        path: `where.not.${at}`,
        pathKind: "structural",
      }
    )
  })
})

// `numeric` бази вміщає `NaN` і `Infinity`, яких десятковий розбір не читає.
describe("Numeric text outside the decimal form", () => {
  const rows = ["-1", "NaN", "1", "0", "Infinity"].map((amount, i) => ({
    ref: key(i + 1),
    amount,
  }))

  it("counts as 0 in a condition and in an order", () => {
    expect(
      selected({ attribute: "amount", op: "eq", value: "0" }, rows)
    ).toEqual([2, 4, 5])
    expect(
      [...rows]
        .sort(
          compareRows(
            [{ attribute: "amount", direction: "asc" }],
            info,
            "ref",
            collator
          )
        )
        .map((row) => Number(row.ref.slice(-12)))
    ).toEqual([1, 2, 4, 5, 3])
  })
})

describe("compareRows", () => {
  const order = (orderBy: OrderBy) =>
    [...FILTER_ROWS]
      .sort(compareRows(orderBy, info, "ref", collator))
      .map((row) => Number((row.ref as string).slice(-12)))
  const nulls = [6, 7, 8, 9, 10, 11, 12, 13, 14, 16]

  it("orders Numeric numerically, NULL last ascending, key last", () => {
    expect(order([{ attribute: "amount", direction: "asc" }])).toEqual([
      4,
      5,
      2,
      1,
      15,
      3,
      ...nulls,
    ])
  })

  it("puts NULL first descending", () => {
    expect(order([{ attribute: "amount", direction: "desc" }])).toEqual([
      ...nulls,
      3,
      1,
      15,
      2,
      5,
      4,
    ])
  })

  it("takes nulls and the key direction from orderBy", () => {
    expect(
      order([
        { attribute: "amount", direction: "asc", nulls: "first" },
        { attribute: "ref", direction: "desc" },
      ])
    ).toEqual([...[...nulls].reverse(), 4, 5, 2, 15, 1, 3])
  })

  it("orders DateTime lexically", () => {
    expect(order([{ attribute: "at", direction: "asc" }]).slice(0, 2)).toEqual([
      2, 1,
    ])
  })

  // Порядок бази: малі перед великими, діакритика після основи; `é`
  // складене (6) і розкладене (8) — нічия колатора, її розв'язують байти,
  // а не ключ.
  it("orders strings by the collator, then by UTF-8 bytes on a tie", () => {
    expect(order([{ attribute: "name", direction: "asc" }])).toEqual([
      14, 10, 11, 12, 13, 1, 3, 2, 4, 5, 8, 6, 7, 15, 9, 16,
    ])
  })

  it.each<[string, OrderBy, object]>([
    [
      "an array",
      [{ attribute: "tags", direction: "asc" }],
      { path: "orderBy.0.attribute", reason: "only-isNull" },
    ],
    [
      "a pair",
      [{ attribute: "subject", direction: "asc" }],
      { path: "orderBy.0.attribute", reason: "equality-only" },
    ],
    [
      "Json",
      [{ attribute: "payload", direction: "asc" }],
      { path: "orderBy.0.attribute", reason: "only-isNull" },
    ],
    [
      "Bytes",
      [{ attribute: "blob", direction: "asc" }],
      { path: "orderBy.0.attribute", reason: "only-isNull" },
    ],
    [
      "a UUID",
      [{ attribute: "owner", direction: "asc" }],
      { path: "orderBy.0.attribute", reason: "equality-only" },
    ],
    [
      "an unknown attribute",
      [{ attribute: "nope", direction: "asc" }],
      { path: "orderBy.0.attribute" },
    ],
    [
      "a lazy attribute",
      [{ attribute: "memo", direction: "asc" }],
      { path: "orderBy.0.attribute", reason: "lazy" },
    ],
    [
      "the key before the last place",
      [
        { attribute: "ref", direction: "asc" },
        { attribute: "name", direction: "asc" },
      ],
      { path: "orderBy.0" },
    ],
  ])("refuses sorting by %s", (_, orderBy, error) => {
    expect(refusal(() => compareRows(orderBy, info, "ref", collator))).toEqual({
      code: "command.invalid",
      pathKind: "structural",
      ...error,
    })
  })
})

// `RichText` — як `Json`: ні рівності, ні порядку, лише `isNull` (Р-B7-10).
// Реквізит — лише тут: спільна фікстура живить і тест рівності з базою.
describe("RichText", () => {
  const payload = filterObject.attributes.find((a) => a.name === "payload")!
  const richInfo = fieldInfoOf({
    ...filterObject,
    attributes: [
      ...filterObject.attributes,
      { ...payload, name: "body", column: "body_col", type: "RichText" },
    ],
  })
  const doc = { type: "doc", content: [] }

  it.each<Filter>([
    { attribute: "body", op: "eq", value: doc },
    { attribute: "body", op: "ne", value: doc },
    { attribute: "body", op: "in", value: [doc] },
    { attribute: "body", op: "lt", value: doc },
  ])("refuses $op", (filter) => {
    expect(refusal(() => compileFilter(filter, richInfo, collator))).toEqual({
      code: "command.invalid",
      path: "where.op",
      pathKind: "structural",
      reason: "only-isNull",
    })
  })

  it("accepts isNull", () => {
    const test = compileFilter(
      { attribute: "body", op: "isNull" },
      richInfo,
      collator
    )
    expect([test({ body: null }), test({ body: doc })]).toEqual([true, false])
  })

  it("refuses sorting", () => {
    expect(
      refusal(() =>
        compareRows(
          [{ attribute: "body", direction: "asc" }],
          richInfo,
          "ref",
          collator
        )
      )
    ).toEqual({
      code: "command.invalid",
      path: "orderBy.0.attribute",
      pathKind: "structural",
      reason: "only-isNull",
    })
  })
})

describe("the filter limits", () => {
  const compile = (filter: Filter) => compileFilter(filter, info, collator)

  const deep = (depth: number): Filter =>
    depth === 1 ? { attribute: "name", op: "isNull" } : { not: deep(depth - 1) }

  it("passes a filter at the depth limit", () => {
    expect(() => compile(deep(8))).not.toThrow()
  })

  it("refuses a user filter at the limit plus a keyset", () => {
    const orderBy: OrderBy = [{ attribute: "count", direction: "asc" }]
    const combined: Filter = {
      and: [
        deep(8),
        keysetFilter(
          orderBy,
          { values: FILTER_ROWS[0]!, key: key(1), direction: "after" },
          "ref",
          nullableOf(info)
        ),
      ],
    }
    expect(refusal(() => compile(combined))).toEqual({
      code: "command.invalid",
      path: "where",
      pathKind: "structural",
    })
  })

  it("refuses a filter over the node limit", () => {
    const wide: Filter = {
      or: Array.from({ length: 64 }, () => deep(1)),
    }
    expect(refusal(() => compile(wide))).toEqual({
      code: "command.invalid",
      path: "where",
      pathKind: "structural",
    })
  })
})

describe("filterCollator", () => {
  // Chromium не має колатора для `az` і бере мову браузера; згортати регістр
  // мовою `az` він уміє. Node має всі колатори, тож підміна грає браузер.
  it("folds case by the sort language even where the runtime has no collator for it", () => {
    const Collator = Intl.Collator
    const spy = vi.spyOn(Intl, "Collator").mockImplementation(function () {
      return new Collator("en-US")
    } as unknown as typeof Intl.Collator)
    try {
      const names = ["ISTANBUL", "İSTANBUL", "istanbul", "ısı"]
      const matched = (value: string) =>
        names.filter((name) =>
          compileFilter(
            { attribute: "name", op: "contains", value },
            info,
            filterCollator("az")
          )({ name })
        )
      expect(matched("is")).toEqual(["İSTANBUL", "istanbul"])
      expect(matched("IS")).toEqual(["ISTANBUL", "ısı"])
      expect(spy).toHaveBeenCalledWith("az")
    } finally {
      spy.mockRestore()
    }
  })
})

describe("fieldInfoOfColumns", () => {
  it("describes exactly the listed columns, without a key or a version", () => {
    const [first, second] = filterObject.attributes
    expect([...fieldInfoOfColumns([first!, second!])]).toStrictEqual([
      [first!.name, { type: first!.type, attribute: first }],
      [second!.name, { type: second!.type, attribute: second }],
    ])
  })
})

describe("a field without access", () => {
  const rows = [HIDDEN_VALUE, 2, null, 1, HIDDEN_VALUE, null].map(
    (count, n) => ({ ref: key(n), "client.count": count })
  )
  const paths = new Map([...info, ["client.count", info.get("count")!]])
  // Номери рядків: 1 і 3 — значення, 2 і 5 — порожні, 0 і 4 — без доступу.
  it.each<[OrderBy[number]["direction"], "first" | "last", number[]]>([
    ["asc", "last", [3, 1, 2, 5, 0, 4]],
    ["desc", "last", [1, 3, 2, 5, 0, 4]],
    ["asc", "first", [0, 4, 2, 5, 3, 1]],
    ["desc", "first", [0, 4, 2, 5, 1, 3]],
  ])(
    "%s nulls %s: stands past NULL, farther from the values, the key decides among equals",
    (direction, nulls, order) => {
      const compare = compareRows(
        [{ attribute: "client.count", direction, nulls }],
        paths,
        "ref",
        collator
      )
      expect(
        [...rows].sort(compare).map((row) => Number(row.ref.slice(-12)))
      ).toEqual(order)
      for (const a of rows)
        for (const b of rows)
          expect(Math.sign(compare(a, b))).toBe(0 - Math.sign(compare(b, a)))
    }
  )
})

describe("the order of an enumeration", () => {
  // Порядок оголошення — Mid, Zulu, Alpha; «невідоме» — власний ключ без
  // значення, відсутній ключ — порожньо.
  const rows = [
    { ref: key(1), status: undefined },
    { ref: key(2), status: "Alpha" },
    { ref: key(3), status: null },
    { ref: key(4), status: "Mid" },
    { ref: key(5) },
    { ref: key(6), status: "Zulu" },
  ]
  const sorted = (entry: Omit<OrderBy[number], "attribute">) =>
    [...rows]
      .sort(
        compareRows(
          [{ attribute: "status", ...entry }],
          fieldInfoOf(filterObject),
          "ref",
          filterCollator("en-US")
        )
      )
      .map(({ ref }) => Number(ref.slice(-2)))

  it.each<[Omit<OrderBy[number], "attribute">, number[]]>([
    [{ direction: "asc" }, [4, 6, 2, 1, 3, 5]],
    [{ direction: "asc", nulls: "first" }, [3, 5, 4, 6, 2, 1]],
    [{ direction: "desc", nulls: "last" }, [1, 2, 6, 4, 3, 5]],
  ])(
    "%j: as declared, an unknown value after the known ones and apart from NULL",
    (entry, expected) => {
      expect(sorted(entry)).toEqual(expected)
    }
  )
})

// Клітинка звіту без числа: `isNull` звичайного поля її пропустив би.
it("no condition holds over a NULL that is the lack of a number, a negated one neither", () => {
  const plain = info.get("count")!
  const lacking = new Map([
    ["count", { ...plain, noNull: true as const }],
    ["small", info.get("small")!],
  ])
  const isNull = { attribute: "count", op: "isNull" } as const
  const more = { attribute: "count", op: "gt", value: 1 } as const
  const other = { attribute: "small", op: "eq", value: 1 } as const
  const holds = (filter: Filter, count: unknown, fields = lacking) =>
    compileFilter(filter, fields, collator)({ count, small: 1 })
  for (const filter of [isNull, more, { not: isNull }, { not: more }])
    expect(holds(filter, null), JSON.stringify(filter)).toBe(false)
  expect(
    compileFilter(
      isNull,
      new Map([["count", plain]]),
      collator
    )({ count: null })
  ).toBe(true)
  // Умова за іншим полем рядок пропускає: невідомий лист не дорівнює «ні».
  expect(holds({ or: [isNull, other] }, null)).toBe(true)
  expect(holds({ and: [{ not: more }, other] }, null)).toBe(false)
  expect([isNull, { not: isNull }].map((one) => holds(one, 0))).toEqual([
    false,
    true,
  ])
})
