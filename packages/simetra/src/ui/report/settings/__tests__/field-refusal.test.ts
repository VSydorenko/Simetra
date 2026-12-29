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
  QUANTITY,
  REPORT,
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
const words = (
  key: (keys: readonly string[]) => string,
  insert: Parameters<typeof fieldRefusal>[2],
  field: string,
  fields: readonly string[],
  filtered: readonly string[] = [],
  ordered: readonly string[] = []
) => {
  const parts = withKeys([{ rows: rows(...fields) }])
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
    ...([settings, key(keys), insert, { field }] as const),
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
