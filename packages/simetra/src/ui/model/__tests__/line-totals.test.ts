import { describe, expect, it } from "vitest"
import type { CatalogEntryAttribute, CommandError } from "simetra/model"
import { lineTotals, type LineTotal } from "../line-totals"
import { numberText } from "../value-text"

const attr = (
  name: string,
  type: CatalogEntryAttribute["type"],
  extra: Partial<CatalogEntryAttribute> = {}
): CatalogEntryAttribute => ({
  name,
  column: name,
  type,
  required: false,
  insert: true,
  update: true,
  total: true,
  ...extra,
})

const MONEY = attr("amount", "Numeric", { precision: 15, scale: 2 })
const FREE = attr("amount", "Numeric")
const COUNT = attr("amount", "Integer")
const BIG = attr("amount", "BigInt")

const REFUSED: CommandError = {
  code: "command.invalid",
  path: "amount",
  pathKind: "attribute",
}

/** Рядки з одною клітинкою `amount`; ключі — `l0`, `l1`, … */
const linesOf = (cells: readonly unknown[]) =>
  cells.map((amount, i) => ({ key: `l${i}`, values: { amount } }))

const sumOf = (total: LineTotal | undefined) => total?.sum ?? total?.unknown

describe("lineTotals: the sum of a column", () => {
  it.each<[string, CatalogEntryAttribute, unknown[], string]>([
    ["0.1 + 0.2", MONEY, ["0.1", "0.2"], "0.3"],
    [
      "15 digits and more",
      MONEY,
      ["9999999999999.99", "9999999999999.99", "0.03"],
      "20000000000000.01",
    ],
    [
      "more digits than a JS number holds",
      FREE,
      ["12345678901234567890.123456789", "0.000000001"],
      "12345678901234567890.123456790",
    ],
    ["negative values", MONEY, ["10.50", "-25.75"], "-15.25"],
    ["below zero by less than one", MONEY, ["0.01", "-0.06"], "-0.05"],
    ["to zero, without a sign", MONEY, ["-1.50", "1.50"], "0.00"],
    ["different scales", FREE, ["1.5", "2", "0.125"], "3.625"],
    ["the longer fraction first", FREE, ["0.125", "2", "1.5"], "3.625"],
    ["a sign and a bare point", FREE, ["+5", ".5", "1."], "6.5"],
    ["JS numbers of an Integer", COUNT, [2, 3, -10], "-5"],
    [
      "Integer numbers past the limits of the type",
      COUNT,
      [2147483647, 2147483647],
      "4294967294",
    ],
    [
      "BigInt beyond 2^53",
      BIG,
      [9007199254740993n, 9223372036854775807n],
      "9232379236109516800",
    ],
    [
      "BigInt a person typed",
      BIG,
      ["9007199254740993", 1n],
      "9007199254740994",
    ],
    ["an empty cell is zero", MONEY, ["1.10", null, "2.20"], "3.30"],
    ["only empty cells", MONEY, [null, null], "0"],
    ["one line", MONEY, ["23075.00"], "23075.00"],
    ["no lines", MONEY, [], "0"],
  ])("%s", (_, attribute, cells, expected) => {
    expect(
      lineTotals({ lines: linesOf(cells), lineErrors: {} }, [attribute])
    ).toEqual([{ attribute, sum: expected }])
  })

  // Порожнє поле щойно доданого рядка — відсутнє, а не `null`.
  it("a cell the line does not carry is zero, also under a prototype name", () => {
    const named = attr("constructor", "Integer")
    const lines = [
      { key: "l0", values: {} },
      { key: "l1", values: Object.fromEntries([["constructor", 4]]) },
    ]
    expect(lineTotals({ lines, lineErrors: { l0: {} } }, [named])).toEqual([
      { attribute: named, sum: "4" },
    ])
  })
})

describe("lineTotals: a column without a sum", () => {
  const of = (
    attribute: CatalogEntryAttribute,
    cells: unknown[],
    refused: string[] = []
  ) =>
    lineTotals(
      {
        lines: linesOf(cells),
        lineErrors: Object.fromEntries(
          refused.map((key) => [key, { amount: REFUSED }])
        ),
      },
      [attribute]
    ).map(sumOf)

  it.each<[string, CatalogEntryAttribute, unknown[], string[], string]>([
    // Значення саме по собі читається: суму забирає лише відмова.
    ["a refused number", MONEY, ["1.00", "-5"], ["l1"], "refused"],
    ["a refused text", MONEY, ["1.00", "12,"], ["l1"], "refused"],
    ["a refused empty cell", MONEY, ["1.00", null], ["l1"], "refused"],
    ["NaN of the database", MONEY, ["1.00", "NaN"], [], "unreadable"],
    ["Infinity of the database", FREE, ["1", "Infinity"], [], "unreadable"],
    ["a text without a refusal", MONEY, ["1.00", "12 pcs"], [], "unreadable"],
    ["an empty text", MONEY, ["1.00", ""], [], "unreadable"],
    ["a fraction in an Integer", COUNT, [1, 1.5], [], "unreadable"],
    ["a JS number of lost digits", BIG, [2 ** 53], [], "unreadable"],
    ["a value of another type", COUNT, [1, true], [], "unreadable"],
    ["an unknown value", MONEY, ["1.00", undefined], [], "unknownValue"],
    // Відмова видніша: людина сама її й усуне.
    ["a refused unknown value", MONEY, [undefined], ["l0"], "refused"],
    ["unknown, then refused", MONEY, [undefined, "1"], ["l1"], "refused"],
    ["unreadable, then refused", MONEY, ["NaN", "1"], ["l1"], "refused"],
    ["unknown, then unreadable", MONEY, [undefined, "NaN"], [], "unreadable"],
  ])("%s", (_, attribute, cells, refused, expected) => {
    expect(of(attribute, cells, refused)).toEqual([expected])
  })

  // Рядок пішов, а відмова могла й лишитись: рахують рядки, а не відмови.
  it("a removed line takes its value and its refusal away", () => {
    expect(of(MONEY, ["1.00", "2.00"], ["l1", "gone"])).toEqual(["refused"])
    expect(of(MONEY, ["1.00"], ["l1", "gone"])).toEqual(["1.00"])
  })
})

describe("lineTotals: the columns", () => {
  const quantity = attr("quantity", "Integer")
  const price = attr("price", "Numeric", { total: undefined })
  const lines = [
    { key: "a", values: { quantity: 2, price: "3.50", amount: "7.00" } },
    { key: "b", values: { quantity: 1, price: "x", amount: "0.5" } },
  ]

  it("only the marked ones, in the given order, each on its own", () => {
    const lineErrors = { b: { quantity: REFUSED, price: REFUSED } }
    expect(lineTotals({ lines, lineErrors }, [MONEY, price, quantity])).toEqual(
      [
        { attribute: MONEY, sum: "7.50" },
        { attribute: quantity, unknown: "refused" },
      ]
    )
  })

  it("none marked: no totals", () => {
    expect(lineTotals({ lines, lineErrors: {} }, [price])).toEqual([])
  })

  // Сума ширша за колонку: запис для людини не обрізає й не заокруглює.
  it("numberText writes every digit of a sum wider than the column", () => {
    const narrow = attr("amount", "Numeric", { precision: 4, scale: 2 })
    const [total] = lineTotals(
      { lines: linesOf(Array(20000).fill("99.99")), lineErrors: {} },
      [narrow]
    )
    expect(numberText(narrow, total!.sum, { locale: "en" })).toBe(
      "1,999,800.00"
    )
    const [none] = lineTotals({ lines: [], lineErrors: {} }, [narrow])
    expect(numberText(narrow, none!.sum, { locale: "en" })).toBe("0.00")
    const [below] = lineTotals({ lines: linesOf(["-0.05"]), lineErrors: {} }, [
      narrow,
    ])
    expect(numberText(narrow, below!.sum, { locale: "uk" })).toBe("-0,05")
  })
})
