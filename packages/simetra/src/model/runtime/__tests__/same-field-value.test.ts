import { describe, expect, it } from "vitest"
import { sameFieldValue } from "simetra/model"
import type { CatalogEntryAttribute, RuntimeAttribute } from "../catalog"
import { compileFilter, fieldInfoOf, filterCollator } from "../filter-evaluator"
import { filterOperatorRefusal } from "../filter-operators"
import type { Filter } from "../read"
import { encodeItemValue } from "../values"
import { PROJECT, REGION, U1, U2, filterObject } from "./filter-fixture"

const field = (name: string): CatalogEntryAttribute =>
  filterObject.attributes.find((a) => a.name === name)!

const arrayOf = (name: string): CatalogEntryAttribute => ({
  ...field(name),
  array: true,
})

const RICH: CatalogEntryAttribute = { ...field("payload"), type: "RichText" }
const RAW: CatalogEntryAttribute = { ...field("payload"), type: "Raw" }
const UNKNOWN = {
  ...field("note"),
  type: "Money",
} as unknown as CatalogEntryAttribute

/** Вкладений масив глибини, на якій рекурсивний обхід переповнює стек. */
const deep = (): unknown => {
  let value: unknown = []
  for (let i = 0; i < 100_000; i++) value = [value]
  return value
}

const cyclic = (): unknown => {
  const value: Record<string, unknown> = {}
  value.self = value
  return value
}

const throwing = (): unknown => ({
  get a() {
    throw new Error("getter")
  },
})

/** Пара, чий `id` читається лише раз: кодек її приймає, далі — виняток. */
const readOnce = (): unknown => {
  let reads = 0
  return {
    type: PROJECT,
    get id() {
      if (reads++ > 0) throw new Error("second read")
      return U1
    },
  }
}

type Case = [string, CatalogEntryAttribute, unknown, unknown, boolean]

const CASES: Case[] = [
  ["null і null", field("name"), null, null, true],
  ["undefined і null", field("name"), undefined, null, true],
  ["undefined і undefined", field("amount"), undefined, undefined, true],
  ["null і порожній рядок", field("name"), null, "", false],
  ["null і 0", field("count"), null, 0, false],
  ["undefined і false", field("flag"), undefined, false, false],
  ["null і порожній масив", field("tags"), null, [], false],

  ["String той самий", field("name"), "abc", "abc", true],
  ["String іншого регістру", field("name"), "abc", "ABC", false],
  // Складене й розкладене `é`: колатор без байтів каже «рівні».
  ["String — нічия колатора", field("name"), "\u00e9", "e\u0301", false],
  ["String з пробілом", field("name"), "abc", "abc ", false],
  ["Text іншого регістру", field("note"), "résumé", "Résumé", false],
  ["Text із цифр", field("note"), "10", "10.0", false],

  ["Integer той самий", field("count"), 5, 5, true],
  ["Integer інший", field("count"), 5, 6, false],
  ["SmallInt інший", field("small"), 1, -1, false],
  ["BigInt: bigint і рядок", field("big"), 5n, "5", true],
  ["BigInt: знак і нулі", field("big"), "+005", 5n, true],
  [
    "BigInt понад 2^53",
    field("big"),
    "9007199254740993",
    9007199254740992n,
    false,
  ],

  ["Numeric: нулі масштабу", field("amount"), "10", "10.00", true],
  ["Numeric: знак", field("amount"), "+10", "10", true],
  ["Numeric: зайві нулі масштабу", field("amount"), "10", "10.0000", true],
  ["Numeric: без цілої частини", field("amount"), ".5", "0.50", true],
  ["Numeric: мінус нуль", field("amount"), "-0", "0", true],
  ["Numeric інший", field("amount"), "10.01", "10.02", false],
  ["Numeric: знак інший", field("amount"), "-10", "10", false],
  [
    "Numeric поза точністю числа JS",
    { ...field("amount"), precision: 30 },
    "9007199254740993.01",
    "9007199254740993.02",
    false,
  ],

  ["Boolean той самий", field("flag"), true, true, true],
  ["Boolean інший", field("flag"), true, false, false],

  ["Date той самий", field("day"), "2026-01-02", "2026-01-02", true],
  ["Date інший", field("day"), "2026-01-02", "2026-01-03", false],
  [
    "DateTime: інший зсув",
    field("at"),
    "2026-01-01T12:00:00+02:00",
    "2026-01-01T10:00:00.000000Z",
    true,
  ],
  [
    "DateTime: інша мікросекунда",
    field("at"),
    "2026-01-01T10:00:00.000001Z",
    "2026-01-01T10:00:00Z",
    false,
  ],

  ["UUID без регістру", field("owner"), U1, U1.toUpperCase(), true],
  ["UUID інший", field("owner"), U1, U2, false],
  ["Ref без регістру", field("link"), U1, U1.toUpperCase(), true],
  ["Ref інший", field("link"), U1, U2, false],
  ["Bytes без регістру", field("blob"), "\\x00ff", "\\x00FF", true],
  ["Bytes інші", field("blob"), "\\x00ff", "\\x00fe", false],

  ["перерахування те саме", field("status"), "Alpha", "Alpha", true],
  ["перерахування інше", field("status"), "Alpha", "Zulu", false],
  [
    "пара: id без регістру",
    field("subject"),
    { type: PROJECT, id: U1 },
    { id: U1.toUpperCase(), type: PROJECT },
    true,
  ],
  [
    "пара: інший тип",
    field("subject"),
    { type: PROJECT, id: U1 },
    { type: REGION, id: U1 },
    false,
  ],
  [
    "пара: інший id",
    field("subject"),
    { type: PROJECT, id: U1 },
    { type: PROJECT, id: U2 },
    false,
  ],
  ["пара й null", field("subject"), { type: PROJECT, id: U1 }, null, false],

  ["масив той самий", field("tags"), [1, 2], [1, 2], true],
  ["масиви порожні", field("tags"), [], [], true],
  ["масив: інші елементи", field("tags"), [1, 2], [3, 4], false],
  ["масив: інший лише останній", field("tags"), [1, 2], [1, 3], false],
  ["масив: порядок", field("tags"), [1, 2], [2, 1], false],
  ["масив: довжина", field("tags"), [1, 2], [1, 2, 3], false],
  ["масив: null-елементи", field("tags"), [null, 1], [null, 1], true],
  ["масив: null і 0", field("tags"), [null], [0], false],
  ["масив Numeric", arrayOf("amount"), ["10", "2"], ["10.00", "2.0"], true],
  ["масив перерахувань", arrayOf("status"), ["Alpha"], ["Zulu"], false],

  [
    "Json: порядок ключів",
    field("payload"),
    { a: 1, b: [1, { c: null }] },
    { b: [1, { c: null }], a: 1 },
    true,
  ],
  ["Json: порядок масиву", field("payload"), [1, 2], [2, 1], false],
  ["Json: інше значення", field("payload"), { a: 1 }, { a: 2 }, false],
  ["Json: число й рядок", field("payload"), 1, "1", false],
  ["Json: null-ключ і без ключа", field("payload"), { a: null }, {}, false],
  [
    "Json: власний ключ __proto__",
    field("payload"),
    JSON.parse('{"__proto__":{}}'),
    {},
    false,
  ],
  [
    "RichText: текст",
    RICH,
    { type: "doc", content: [{ type: "paragraph" }] },
    { type: "doc", content: [{ type: "heading" }] },
    false,
  ],
  [
    "RichText: порядок ключів",
    RICH,
    { type: "doc", content: [] },
    { content: [], type: "doc" },
    true,
  ],

  // Сумнів: значення не розбирається — різні, навіть однаково зламані.
  ["невідомий тип", UNKNOWN, "a", "a", false],
  ["Raw", RAW, "a", "a", false],
  ["String задовгий", field("name"), "a".repeat(21), "a".repeat(21), false],
  ["Integer NaN", field("count"), NaN, NaN, false],
  ["Integer рядком", field("count"), "5", "5", false],
  ["BigInt не число", field("big"), "x", "x", false],
  ["Numeric NaN і 0", field("amount"), "NaN", "0", false],
  ["Numeric числом JS", field("amount"), 10, 10, false],
  ["Numeric точніше за масштаб", field("amount"), "10.001", "10.001", false],
  ["Numeric округлене", field("amount"), "10.001", "10.00", false],
  ["Boolean рядком", field("flag"), "true", "true", false],
  ["Date не день", field("day"), "2026-02-30", "2026-02-30", false],
  [
    "DateTime без зсуву",
    field("at"),
    "2026-01-01T10:00:00",
    "2026-01-01T10:00:00",
    false,
  ],
  ["UUID не розбирається", field("owner"), "x", "x", false],
  ["перерахування без такого імені", field("status"), "Nope", "Nope", false],
  [
    "пара з чужою ціллю",
    field("subject"),
    { type: "Catalog.Nope", id: U1 },
    { type: "Catalog.Nope", id: U1 },
    false,
  ],
  ["масив не масивом", field("tags"), 1, 1, false],
  ["скаляр масивом", field("count"), [1], [1], false],
  ["масив із undefined", field("tags"), [undefined], [undefined], false],
  ["Json: Date", field("payload"), new Date(0), new Date(0), false],
  ["Json: цикл", field("payload"), cyclic(), cyclic(), false],
  ["Json: геттер кидає", field("payload"), throwing(), throwing(), false],
  ["Json: надмірна глибина", field("payload"), deep(), deep(), false],
]

describe("sameFieldValue", () => {
  it.each(CASES)("%s", (_, attribute, a, b, same) => {
    expect(sameFieldValue(attribute, a, b)).toBe(same)
    expect(sameFieldValue(attribute, b, a)).toBe(same)
  })

  it("виняток після кодека — різні", () => {
    expect(sameFieldValue(field("subject"), readOnce(), readOnce())).toBe(false)
  })

  it("покриває кожен тип фікстури", () => {
    const covered = new Set(CASES.map(([, a]) => a.type))
    for (const { type } of filterObject.attributes)
      expect(covered).toContain(type)
  })

  // Одне правило з фільтром: на значеннях, які приймає кодек, `eq` фільтра дає
  // ту саму відповідь таблиці.
  const shared = CASES.filter(
    ([, attribute, a, b]) =>
      filterObject.attributes.includes(attribute as RuntimeAttribute) &&
      filterOperatorRefusal(attribute, "eq") === undefined &&
      [a, b].every(
        (value) =>
          (value ?? null) !== null &&
          !("error" in encodeItemValue(attribute, value, "", "structural"))
      )
  )

  it.each(shared)("`eq` фільтра так само: %s", (_, attribute, a, b, same) => {
    const eq = (value: unknown) =>
      compileFilter(
        { attribute: attribute.name, op: "eq", value } as Filter,
        fieldInfoOf(filterObject),
        filterCollator("en-US")
      )
    expect(eq(b)({ [attribute.name]: a })).toBe(same)
    expect(eq(a)({ [attribute.name]: b })).toBe(same)
  })

  it("таблиця з фільтром не порожня", () => {
    const types = new Set(shared.map(([, a]) => a.type))
    expect([...types].sort()).toEqual([
      "BigInt",
      "Boolean",
      "Date",
      "DateTime",
      "Integer",
      "Numeric",
      "Ref",
      "SmallInt",
      "String",
      "Text",
      "UUID",
    ])
  })
})
