import type {
  CatalogEntryReport,
  ReportSettings,
  ReportNode,
} from "simetra/model"
import { expect, it } from "vitest"
import { catalogIndex } from "../../../../model/runtime"
import { catalogEntryAttribute } from "../../../../model/runtime/__tests__/entries"
import {
  BUYER,
  CLIENT,
  PERIOD,
  PRODUCT,
  QUANTITY,
  RECORDER,
  REPORT,
  STORE,
  TARGET,
  catalog,
} from "../../__tests__/sheet-examples"
import { fieldRefusal } from "../field-refusal"
import { structureKeyAt, withKeys } from "../structure"

// Поле з коду питає про запис, тож його об'єкт мусить бути в каталозі.
const index = catalogIndex(
  [...catalog.byId.values(), TARGET],
  [...catalog.registerById.values()]
)
const coded = [1, 2, 3, 4, 5].map((n) => ({
  id: `00000000-0000-4000-8000-00000000020${n}`,
  name: `mark${n}`,
  computed: {
    of: BUYER,
    attribute: catalogEntryAttribute({ name: `mark${n}` }),
  },
}))
const [first, second, third, fourth, fifth] = coded.map(({ id }) => id)
const report = {
  ...REPORT,
  fields: [...REPORT.fields, ...coded],
} as unknown as CatalogEntryReport
const rows = (...fields: string[]): ReportNode[] =>
  fields.map((field) => ({ field }))
/** `fields` — поля поруч або готові вузли. */
const words = (
  key: (keys: readonly string[]) => string,
  insert: Parameters<typeof fieldRefusal>[2],
  field: string,
  fields: readonly (string | ReportNode)[],
  filtered: readonly string[] = [],
  ordered: readonly string[] = [],
  step?: "month"
) => {
  const nodes = fields.map((one) =>
    typeof one === "string" ? rows(one)[0]! : one
  )
  const parts = withKeys([{ rows: nodes }])
  const settings = {
    ...{ variant: "v", period: { from: null, to: null }, parts },
    measures: [QUANTITY],
    filters: filtered.map((attribute) => ({
      where: { attribute, op: "eq" as const, value: "x" },
    })),
    order: ordered.map((by) => ({ by, direction: "asc" as const })),
  } as ReportSettings
  const keys = fields.map((_, i) =>
    structureKeyAt(parts, ["parts", 0, "rows", i, "field"])
  )
  return fieldRefusal(
    ...([settings, key(keys), insert, { field, step }] as const),
    (id, params) =>
      params === undefined ? id : [id, ...Object.values(params)].join(" "),
    { report, catalog: index },
    { locale: "en" }
  )
}
const at = (i: number) => (keys: readonly string[]) => keys[i]!
const FOUR = [first!, second!, third!, fourth!]

it("the fifth different field of code is refused with its own name", () => {
  const refusal = words(at(0), "above", fifth!, FOUR)
  expect(refusal).toMatch(/^report\.computedFields .*mark5.* 4$/)
  // Відбір теж рахується, а слова — про вибране поле, хоч де суд побачив зайве.
  expect(words(at(0), "above", fifth!, FOUR.slice(1), [first!])).toMatch(
    /^report\.computedFields .*mark5/
  )
  expect(words(at(0), "above", fifth!, FOUR.slice(1))).toBeUndefined()
})

it("a field already taken may be taken again, and put instead of another", () => {
  expect(words(at(0), "instead", fifth!, FOUR)).toBeUndefined()
  expect(words(at(0), "above", CLIENT, FOUR)).toBeUndefined()
  // Відбір за замінюваним полем лишається: тоді різних стало б п'ять.
  expect(words(at(0), "instead", fifth!, FOUR, [first!])).toMatch(
    /^report\.computedFields/
  )
  expect(words(at(0), "inside", second!, FOUR)).toBeUndefined()
})

// Мутація: судять настройки до зведення — порядок за замінюваним полем лишився б.
it("«Instead» judges the settings the replacement leaves: an order by the replaced field goes", () => {
  expect(words(at(0), "instead", fifth!, FOUR, [], [first!])).toBeUndefined()
})

// Мутація: лічать місця за межею, а не те, чи поле вже взяте.
it("a field already in the settings is taken also when they are over the limit", () => {
  // Узяте п'яте, поставлене першим, зробило б зайвим поле з двома місцями.
  expect(words(at(0), "above", fifth!, FOUR, [fourth!, fifth!])).toBeUndefined()
})

// Мутація: лічать лише перше поле рядка.
it("the fields of one row count each, and one of them may be taken again", () => {
  const pair = (field: string, ...beside: string[]): ReportNode => ({
    ...{ field, with: rows(...beside) },
  })
  // Об'єкт і три значення про нього в одному рядку, четверте поруч.
  const row = pair(BUYER, first!, second!, third!)
  expect(words(at(1), "inside", fifth!, [row, fourth!])).toMatch(
    /^report\.computedFields .*mark5/
  )
  expect(words(at(0), "inside", fifth!, [row, CLIENT])).toBeUndefined()
  expect(words(at(1), "above", second!, [row, fourth!])).toBeUndefined()
  // Замінюють перше поле рядка, а решта його полів лишається.
  expect(words(at(0), "instead", fifth!, [row, fourth!])).toMatch(
    /^report\.computedFields .*mark5/
  )
  expect(
    words(at(0), "instead", fifth!, [pair(first!, second!, third!), fourth!])
  ).toBeUndefined()
  // Слова рядка — попереду межі: таке поле в ньому вже є.
  expect(words(at(0), "instead", second!, [row, fourth!])).toBe(
    "report.twiceHere"
  )
})

// Мутація: своє в рядку судять лише для «Замінити».
it("one more field for the row is refused by what already stands", () => {
  const row: ReportNode = { field: CLIENT, with: rows(BUYER) }
  for (const field of [CLIENT, BUYER])
    expect(words(at(0), "beside", field, [row])).toBe("report.twiceHere")
  expect(
    words(at(0), "beside", PRODUCT, [{ ...row, rows: rows(PRODUCT) }])
  ).toBe("report.twiceBelow")
  expect(words(at(0), "beside", RECORDER, [row])).toBe("report.pairDocument")
  expect(words(at(0), "beside", PERIOD, [row], [], [], "month")).toBe(
    "report.pairPeriod"
  )
  expect(words(at(0), "beside", PRODUCT, [row])).toBeUndefined()
  // Кожне поле рядка лічиться в глибині.
  const six = {
    field: CLIENT,
    with: rows(BUYER, PRODUCT, STORE, first!, second!),
  }
  expect(words(at(0), "beside", third!, [six])).toBe("report.fieldsLimit 6")
})
