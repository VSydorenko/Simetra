import {
  compileFilter,
  fieldInfoOfColumns,
  filterCollator,
  conditionKinds,
  type CatalogEntryAttribute,
  type CatalogEntryReport,
  type Filter,
  type FilterOperator,
  type ReportSettings,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import type { ListCondition } from "../../list/list-address"
import {
  conditionOf,
  enteredFilter,
  filterOf,
  isChanged,
  ownLook,
  screenRows,
  shownRows,
  withRow,
  withoutFilter,
  type ReportFilter,
  type ScreenField,
} from "../screen-filters"

const REPORT = {
  measures: [],
  fields: [
    { id: "00000000-0000-4000-8000-000000000001", name: "f", from: [] },
    { id: "00000000-0000-4000-8000-000000000002", name: "g", from: [] },
  ],
}
const KYIV = "Europe/Kyiv"
const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const F = id(1)
const G = id(2)
const A = id(71)
const B = id(72)

const field = (over: Partial<CatalogEntryAttribute>, name = F): ScreenField => {
  const attribute = catalogEntryAttribute({ ...over, name })
  return { column: { name, attribute }, kinds: conditionKinds(attribute) }
}
const REF = { type: "Ref", ref: { object: id(9), constraint: "c" } } as const
const leaf = (
  op: FilterOperator,
  value?: unknown,
  attribute = F
): ReportFilter => ({
  where: { attribute, op, ...(value === undefined ? {} : { value }) },
})
const both = (...all: ReportFilter[]): ReportFilter => ({
  where: { and: all.map(({ where }) => where) },
})

describe("a condition and its filter", () => {
  it.each<
    [string, Partial<CatalogEntryAttribute>, ListCondition, ReportFilter]
  >([
    ["reference", REF, { in: [A, B] }, leaf("in", [A, B])],
    [
      "all but these",
      REF,
      { except: [A, B] },
      {
        where: {
          or: [leaf("isNull").where, { not: leaf("in", [A, B]).where }],
        },
      },
    ],
    ["empty", REF, { empty: true }, leaf("isNull")],
    ["text", { type: "String" }, { eq: "x" }, leaf("eq", "x")],
    [
      "part of a text",
      { type: "String" },
      { contains: "x" },
      leaf("contains", "x"),
    ],
    ["start", { type: "String" }, { starts: "x" }, leaf("startsWith", "x")],
    ["yes or no", { type: "Boolean" }, { eq: false }, leaf("eq", false)],
    [
      "numbers",
      { type: "Numeric", precision: 12, scale: 2 },
      { from: "1.5", to: "7" },
      both(leaf("gte", "1.5"), leaf("lte", "7")),
    ],
    ["one bound", { type: "Integer" }, { to: 7 }, leaf("lte", 7)],
    [
      "days",
      { type: "Date" },
      { from: "2026-10-25", to: "2026-10-25" },
      both(leaf("gte", "2026-10-25"), leaf("lte", "2026-10-25")),
    ],
    // День переведення годинника в Києві довший на годину.
    [
      "days of a moment",
      { type: "DateTime" },
      { from: "2026-10-25", to: "2026-10-25" },
      both(
        leaf("gte", "2026-10-24T21:00:00Z"),
        leaf("lt", "2026-10-25T22:00:00Z")
      ),
    ],
    [
      "the last day of a moment",
      { type: "DateTime" },
      { to: "2026-12-31" },
      leaf("lt", "2026-12-31T22:00:00Z"),
    ],
  ])("there and back: %s", (_, over, condition, filter) => {
    const of = field(over)
    expect(filterOf(of, condition, KYIV)).toEqual(filter)
    expect(conditionOf(of, filter, KYIV)).toEqual(condition)
  })

  it("an equal reference of the developer is a list of one", () => {
    expect(conditionOf(field(REF), leaf("eq", A), KYIV)).toEqual({ in: [A] })
  })

  it.each<[string, Partial<CatalogEntryAttribute>, ReportFilter]>([
    ["does not equal", REF, leaf("ne", A)],
    ["or", REF, { where: { or: [leaf("eq", A).where, leaf("eq", B).where] } }],
    ["not", REF, { where: { not: leaf("eq", A).where } }],
    // Без «порожнє» рядки без значення відпадають: це інша умова, ніж «крім».
    ["not in", REF, { where: { not: leaf("in", [A]).where } }],
    [
      "emptiness of another field",
      REF,
      {
        where: {
          or: [
            leaf("isNull", undefined, G).where,
            { not: leaf("in", [A]).where },
          ],
        },
      },
    ],
    ["another field", REF, leaf("eq", A, G)],
    ["two fields", REF, both(leaf("eq", A), leaf("eq", B, G))],
    ["a strict bound", { type: "Integer" }, leaf("lt", 7)],
    [
      "three bounds",
      { type: "Integer" },
      both(leaf("gte", 1), leaf("gte", 2), leaf("lte", 7)),
    ],
    [
      "a moment inside a day",
      { type: "DateTime" },
      leaf("gte", "2026-12-31T10:00:00Z"),
    ],
  ])("the form does not say: %s", (_, over, filter) => {
    expect(conditionOf(field(over), filter, KYIV)).toBeUndefined()
  })

  // Носій скоупу екран показує посиланням, а сервер судить його UUID.
  it("a list of scopes is what the server takes", () => {
    const { where } = filterOf(field(REF), { in: [A] }, KYIV)!
    const info = fieldInfoOfColumns([
      catalogEntryAttribute({ name: F, type: "UUID" }),
    ])
    expect(() =>
      compileFilter(where as Filter, info, filterCollator("en"))
    ).not.toThrow()
  })
})

describe("the rows of the screen", () => {
  const FIELDS = [field(REF), field(REF, G)]
  const UNKNOWN = leaf("ne", B)
  const variant = {
    ...{ parts: [], measures: [], screen: [F, G] },
    filters: [leaf("in", [A], G), UNKNOWN, leaf("eq", A)],
  } as unknown as CatalogEntryReport["variants"][number]
  /** Ті самі відбори: навпаки й з ключами в іншому порядку. */
  const BACKWARDS = JSON.stringify(
    [...variant.filters!].reverse().map(({ where }) => ({
      where: Object.fromEntries(Object.entries(where).reverse()),
    }))
  )
  const settings = {
    ...{ variant: id(3), period: { from: null, to: null } },
    ...{ parts: [], measures: [], filters: variant.filters, order: [] },
  } as ReportSettings
  const rows = (choice: Parameters<typeof screenRows>[2]) =>
    screenRows(FIELDS, variant, choice, KYIV)
  const set = (
    choice: Parameters<typeof screenRows>[2],
    filter: ReportFilter,
    isOn: boolean,
    of = F
  ) => withRow(rows(choice), variant, choice, KYIV, of, { filter, isOn })
  const shown = (choice: Parameters<typeof screenRows>[2]) =>
    rows(choice).map(({ isOn, chosen }) => [isOn, chosen?.condition])

  it("start with the filters of the variant", () => {
    expect(shown({ settings })).toEqual([
      [true, { in: [A] }],
      [true, { in: [A] }],
    ])
  })

  it("a change of one leaves the others and what the form does not say", () => {
    const next = set({ settings }, leaf("in", [B]), true)
    expect(next.settings.filters).toEqual([
      leaf("in", [A], G),
      UNKNOWN,
      leaf("in", [B]),
    ])
    expect(isChanged(REPORT, variant, next)).toBe(true)
    expect(shown(next)[0]).toEqual([true, { in: [B] }])
  })

  it("switched off and on again gives the same settings to the letter", () => {
    const off = set({ settings }, leaf("eq", A), false)
    expect(off.settings.filters).toEqual([leaf("in", [A], G), UNKNOWN])
    expect(off.off).toEqual([leaf("eq", A)])
    expect(shown(off)[0]).toEqual([false, { in: [A] }])
    const on = set(off, leaf("eq", A), true)
    expect(JSON.stringify(on.settings)).toBe(JSON.stringify(settings))
    expect(on.off).toEqual([])
    expect(isChanged(REPORT, variant, on)).toBe(false)
  })

  it("all switched off leaves only what no row shows", () => {
    const one = set({ settings }, leaf("eq", A), false)
    const none = set(one, leaf("in", [A], G), false, G)
    expect(none.settings.filters).toEqual([UNKNOWN])
    expect(none.off).toHaveLength(2)
  })

  it("the value of the variant entered by hand is the filter of the variant", () => {
    expect(enteredFilter(FIELDS[0]!, variant, { in: [A] }, KYIV)).toEqual(
      leaf("eq", A)
    )
    expect(enteredFilter(FIELDS[0]!, variant, { in: [B] }, KYIV)).toEqual(
      leaf("in", [B])
    )
  })

  // Два відбори одного поля: рядок веде перший, а зміна не робить ним другого.
  it("a second filter of the same field stays in force beside the row", () => {
    const two = {
      screen: [F, G],
      filters: [leaf("in", [A, B]), leaf("in", [A])],
    } as unknown as typeof variant
    const of = { settings: { ...settings, filters: two.filters! } }
    const read = (choice: typeof of) => screenRows(FIELDS, two, choice, KYIV)
    const off = withRow(read(of), two, of, KYIV, F, {
      ...{ filter: leaf("in", [A, B]), isOn: false },
    })
    expect(off.settings.filters).toEqual([leaf("in", [A])])
    expect(screenRows(FIELDS, two, off, KYIV)[0]).toMatchObject({
      isOn: false,
      chosen: { condition: { in: [A, B] } },
    })
  })

  it("a filter is taken from the very place where it stands", () => {
    const [one, two] = [leaf("eq", A), leaf("in", [B])]
    const part = { rows: [], filters: [two, one] }
    const of = {
      ...settings,
      filters: [one, two],
      parts: [part, { rows: [], filters: [one] }],
    }
    const places = (...at: (string | number)[]) => {
      const { filters, parts } = withoutFilter(of, at)
      return [filters, ...parts.map((next) => next.filters)]
    }
    expect(places("filters", 0)).toEqual([[two], [two, one], [one]])
    expect(places("parts", 0, "filters", 1)).toEqual([
      ...[[one, two], [two], [one]],
    ])
    // Порожнього переліку не лишається: налаштування рівняють текстом.
    const last = ["parts", 1, "filters", 0] as const
    expect(places(...last)).toEqual([[one, two], [two, one], undefined])
    expect(withoutFilter(of, last).parts[1]).toStrictEqual({ rows: [] })
  })

  it("of a field, wherever in the tree the field stands", () => {
    const [one, two] = [leaf("eq", A), leaf("in", [B])]
    const tree = (inner: ReportFilter[] | undefined) => [
      { field: F },
      {
        ...{ field: G, filters: [one] },
        rows: [{ field: F, ...(inner && { filters: inner }) }],
      },
    ]
    for (const side of ["rows", "cols"] as const) {
      const of = (inner?: ReportFilter[]) => ({
        ...settings,
        parts: [{ rows: [], [side]: tree(inner) }],
      })
      const at = (i: number) => ["parts", 0, side, 1, "rows", 0, "filters", i]
      const [before, next] = [of([one, two]), of([two])]
      expect(withoutFilter(before, at(0))).toStrictEqual(next)
      expect(withoutFilter(next, at(0))).toStrictEqual(of())
    }
  })

  it("«Changed» by what a part has of its own, but not by the title of the developer", () => {
    const [bare] = settings.parts
    const [one, two] = [leaf("eq", A), leaf("in", [B])]
    const own = { ...bare!, filters: [one, two] }
    const declared = {
      ...variant,
      parts: [{ ...own, title: { en: "Declared" } }],
    } as typeof variant
    const changed = (over: Partial<ReportSettings["parts"][number]>) =>
      isChanged(REPORT, declared, {
        settings: { ...settings, parts: [{ ...own, ...over }] },
      })
    expect(changed({})).toBe(false)
    expect(changed({ title: { en: "Named before" } })).toBe(false)
    expect(changed({ filters: [two, one], off: [one] })).toBe(false)
    expect(changed({ filters: [one] })).toBe(true)
    expect(changed({ order: [{ by: F, direction: "asc" }] })).toBe(true)
    expect(changed({ title: "Mine" })).toBe(true)
  })

  // Мутація: своє поля рівняють як є, або лише в корені.
  it("«Changed» by what a field has of its own, but not by what is switched off", () => {
    const [one, two] = [leaf("eq", A), leaf("in", [B])]
    const rule = { when: one.where as never, style: "red" as const }
    const parts = (own: object) => [
      {
        rows: [{ field: G, rows: [{ field: F, filters: [one, two], ...own }] }],
      },
    ]
    const declared = { ...variant, parts: parts({}) } as typeof variant
    const changed = (own: object) =>
      isChanged(REPORT, declared, {
        settings: { ...settings, parts: parts(own) },
      })
    expect(changed({ filters: [two, one], off: [one] })).toBe(false)
    expect(changed({ filters: [one] })).toBe(true)
    expect(changed({ order: [{ by: F, direction: "asc" }] })).toBe(true)
    expect(changed({ format: [rule] })).toBe(true)
  })

  it.each<[string, Partial<ReportSettings>, boolean]>([
    ["the groups", { parts: [{ rows: [{ field: F }] }] }, true],
    ["the measures", { measures: [A] }, true],
    ["the order", { order: [{ by: F, direction: "asc" }] }, true],
    ["the filters", { filters: [] }, true],
    ["the period", { period: { named: "thisYear" } }, false],
    [
      "the order of the filters and of the keys",
      { filters: JSON.parse(BACKWARDS) as ReportSettings["filters"] },
      false,
    ],
  ])("«Changed» by %s", (_, over, changed) => {
    expect(
      isChanged(REPORT, variant, { settings: { ...settings, ...over } })
    ).toBe(changed)
  })

  it("a look equal to that of the variant is not kept, another one is «Changed»", () => {
    const view = { palette: "blue", layout: "steps", total: "bottom" } as const
    const of = { ...variant, view, format: [] }
    // Ключі в іншому порядку — той самий вигляд.
    const same = { total: "bottom", layout: "steps", palette: "blue" } as const
    expect(
      ownLook(REPORT, of, { view: same, format: [] }, { settings })
    ).toBeUndefined()
    const green = { view: { ...view, palette: "green" as const } }
    expect(ownLook(REPORT, of, { ...green, format: [] }, { settings })).toEqual(
      green
    )
    expect(isChanged(REPORT, of, { settings, look: { view: same } })).toBe(
      false
    )
    expect(isChanged(REPORT, of, { settings, look: green })).toBe(true)
  })

  it("the screen of the person alone says what stands there; a change of a row keeps the look", () => {
    const look = { screen: [G] }
    const extra = leaf("in", [B], F)
    const choice = {
      settings: { ...settings, filters: [...settings.filters!, extra] },
      look,
    }
    const fieldOf = (id: string) =>
      FIELDS.filter(({ column }) => column.name === id)
    const names = (of: Parameters<typeof shownRows>[3]) =>
      shownRows(REPORT, fieldOf, variant, of, KYIV).map(
        ({ column }) => column.name
      )
    expect(names({ settings: choice.settings })).toEqual([F, G])
    expect(names(choice)).toEqual([G])
    const read = shownRows(REPORT, fieldOf, variant, choice, KYIV)
    const off = withRow(read, variant, choice, KYIV, G, {
      ...{ filter: leaf("in", [A], G), isOn: false },
    })
    expect(off.look).toEqual(look)
  })

  const fieldOf = (id: string) =>
    FIELDS.filter(({ column }) => column.name === id)
  const seen = (of: typeof variant, choice: Parameters<typeof shownRows>[3]) =>
    shownRows(REPORT, fieldOf, of, choice, KYIV).map(({ column, chosen }) => [
      column.name,
      chosen?.condition,
    ])

  // Рядок «не вибрано» над чинним відбором був би неправдою, хто б не вибрав екран.
  it("a filter the form cannot say has no row, whoever has chosen the screen", () => {
    const bare = { ...variant, screen: [], filters: [] }
    const filters = [leaf("ne", A)]
    const choice = { settings: { ...settings, filters } }
    expect(seen(bare, choice)).toEqual([])
    expect(seen(bare, { ...choice, look: { screen: [F] } })).toEqual([])
    const none = { settings: { ...settings, filters: [] } }
    expect(seen(bare, { ...none, look: { screen: [F] } })).toEqual([
      [F, undefined],
    ])
  })

  it("the row leads the filter of the person, not the hidden one of the variant", () => {
    const hidden = {
      ...{ ...variant, screen: [] },
      filters: [leaf("in", [A, B])],
    } as unknown as typeof variant
    const choice = {
      settings: {
        ...settings,
        filters: [leaf("in", [A, B]), leaf("eq", A)],
      },
    }
    expect(seen(hidden, choice)).toEqual([[F, { in: [A] }]])
    expect(seen(hidden, { ...choice, look: { screen: [F] } })).toEqual([
      [F, { in: [A] }],
    ])
  })
})
