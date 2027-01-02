import {
  reportSettingsSchema,
  standardElementId,
  type ReportSettings,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { nested } from "../../../../model/__tests__/report-tree"
import {
  measuresOf,
  orderOf,
  hasSamePlace,
  setFilters,
  setMeasures,
  setOrder,
  setOwnMeasures,
  groupedFields,
  setPartFilters,
  setPartOrder,
  setParts,
  setStripes,
  setScreen,
  setStructure,
  setTitle,
  setView,
  withRule,
  type LookRule,
  type SettingsDraft,
} from "../settings-draft"
import {
  REPORT_KEY,
  structureAfter,
  structureOf,
  structureWith,
  withKeys,
  withoutKeys,
} from "../structure"

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const [CLIENT, PRODUCT, SUM] = [id(1), id(2), id(3)] as const
const PERIOD = standardElementId(id(9), { logicalName: "period" })
const by = (field: string, value = "1") => ({
  where: { attribute: field, op: "eq" as const, value },
})
const settings: ReportSettings = {
  ...{ variant: id(8), period: { from: null, to: null } },
  parts: [{ rows: nested({ field: CLIENT }, { field: PRODUCT }) }],
  measures: [SUM],
  filters: [by(CLIENT), by(PRODUCT)],
  order: [
    { by: PRODUCT, direction: "desc" },
    { by: SUM, direction: "asc" },
  ],
}
const draft: SettingsDraft = {
  ...{ settings, off: [] },
  look: {
    screen: [CLIENT],
    view: { palette: "blue", layout: "steps", total: "bottom" },
    format: [],
  },
}

/** Гілка дерева, поле в полі. */
const branch = (...fields: string[]) =>
  nested(...fields.map((field) => ({ field })))
/** Дві таблиці: клієнти × товари й список товарів. */
const two = setParts(draft, [
  { rows: branch(CLIENT), cols: branch(PRODUCT) },
  { rows: branch(PRODUCT) },
])
const keyed = (one: SettingsDraft): SettingsDraft => ({
  ...one,
  settings: { ...one.settings, parts: withKeys(one.settings.parts) },
})
/** Ключ місця: `rows` чи `cols` таблиці або поле в ній. */
const keyOf = (
  { settings }: SettingsDraft,
  at: number,
  side: "rows" | "cols"
) =>
  [...structureOf(settings.parts).values()].find(
    (item) =>
      "at" in item &&
      item.at === at &&
      (item.kind === "side"
        ? item.side === side
        : item.kind === "part" && item.part.cols === undefined)
  )!.key
const added = (
  from: SettingsDraft,
  at: number,
  side: "rows" | "cols",
  step: "month" | "year"
) =>
  setStructure(
    from,
    structureWith(from.settings.parts, keyOf(from, at, side), "inside", {
      ...{ field: PERIOD, step },
    })!,
    (id) => id === SUM
  )

describe("the order after a change of the structure", () => {
  it("a field gone from every table takes its member of the order with it, and only it", () => {
    expect(orderOf(two)).toHaveLength(2)
    const one = setParts(two, two.settings.parts.slice(0, 1))
    expect(orderOf(one)).toHaveLength(2)
    expect(orderOf(setParts(one, [{ rows: branch(CLIENT) }]))).toEqual([
      { by: SUM, direction: "asc" },
    ])
  })

  // Мутація: поля дерева — лише перші у своїх рядках.
  it("a field that stands beside another in a row keeps its member", () => {
    const pair = { field: CLIENT, with: [{ field: PRODUCT }] }
    const one = setParts(two, [{ rows: [pair] }])
    expect(orderOf(one)).toHaveLength(2)
    expect(groupedFields(one)).toEqual([CLIENT, PRODUCT])
  })

  // Мутація: місце звіряють за першим полем рядка.
  it("a row that has another field now is not the same place for a rule", () => {
    const of = (...beside: string[]) => ({
      ...settings,
      parts: [
        {
          rows: [{ field: CLIENT, with: beside.map((field) => ({ field })) }],
        },
      ],
    })
    const at = ["parts", 0, "rows", 0]
    expect(hasSamePlace(of(PRODUCT), of(PRODUCT), at)).toBe(true)
    expect(hasSamePlace(of(PRODUCT), of(PERIOD), at)).toBe(false)
  })

  it("a period without one of its steps still has its order", () => {
    const rows = (...steps: ("year" | "month")[]) => [
      { rows: nested(...steps.map((step) => ({ field: PERIOD, step }))) },
    ]
    const own = setOrder(setParts(draft, rows("year", "month")), [
      { by: PERIOD, direction: "desc" },
    ])
    expect(orderOf(setParts(own, rows("month")))).toHaveLength(1)
    expect(orderOf(setParts(own, rows()))).toEqual([])
  })

  // Мутації: новий період стирає спільний порядок; сусідня таблиця дістає його теж.
  // Мутація: порядок питають у поля, а він діє лише на його рядки.
  it("inside a field with an order of its own the period still stands by time", () => {
    const own = { by: CLIENT, direction: "asc" as const }
    const from = keyed(
      setParts(draft, [{ rows: [{ field: CLIENT, order: [own] }] }])
    )
    const [part] = structureOf(from.settings.parts).get(REPORT_KEY)!.children
    const [client] = structureOf(from.settings.parts).get(part!)!.children
    const next = structureWith(from.settings.parts, client!, "inside", {
      ...{ field: PERIOD, step: "month" as const },
    })!
    const { rows } = withoutKeys(
      setStructure(from, next, (one) => one === SUM).settings
    ).parts[0]!
    expect(rows[0]!.order).toEqual([own])
    expect(rows[0]!.rows![0]!.order).toEqual([{ by: PERIOD, direction: "asc" }])
  })

  it("a period put into the rows stands by time itself; the order of the person stays", () => {
    const from = keyed(two)
    const rows = added(from, 1, "rows", "month")
    expect(orderOf(rows)).toEqual(settings.order)
    const [first, second] = withoutKeys(rows.settings.parts)
    expect(first).toEqual(two.settings.parts[0])
    expect(second!.rows.at(-1)).toEqual({
      ...{ field: PERIOD, step: "month" },
      order: [{ by: PERIOD, direction: "asc" }],
    })
    expect(orderOf(added(from, 0, "cols", "month"))).toEqual(settings.order)
    // Без порядку за показником час і так стоїть за собою: свого не треба.
    const plain = keyed(setOrder(two, []))
    expect(
      withoutKeys(added(plain, 1, "rows", "month").settings).parts[1]!.rows.at(
        -1
      )
    ).toEqual({ field: PERIOD, step: "month" })
    // Поле, що своє вже має, лише переставляють: воно їде з ним.
    const moved = structureAfter(
      rows.settings.parts,
      structureOf(rows.settings.parts).get(keyOf(rows, 1, "rows"))!
        .children[1]!,
      "up"
    )!
    const after = setStructure(rows, moved)
    expect(orderOf(after)).toEqual(settings.order)
    expect(after.settings.parts[1]!.rows[0]!.order).toHaveLength(1)
  })

  it("a table with an order of its own does not take the shared one away", () => {
    const [first, second] = two.settings.parts
    const own = { ...second!, order: [{ by: SUM, direction: "asc" as const }] }
    const from = keyed(setParts(two, [first!, own]))
    expect(orderOf(added(from, 1, "rows", "month"))).toEqual(settings.order)
  })
})

describe("what a table has of its own", () => {
  const own = {
    ...{ measures: [SUM], order: [{ by: SUM, direction: "asc" as const }] },
    ...{ filters: [by(CLIENT)], title: "Mine", off: [by(PRODUCT)] },
    format: [
      {
        when: { attribute: SUM, op: "lt" as const, value: "0" },
        style: "red" as const,
      },
    ],
  }

  it("a change of one leaves the others and the rest of it as they were", () => {
    const from = setParts(two, [
      { ...two.settings.parts[0]!, ...own },
      two.settings.parts[1]!,
    ])
    const next = setOwnMeasures(from, 0, [CLIENT]).settings.parts
    expect(next).toEqual([
      { ...two.settings.parts[0], ...own, measures: [CLIENT] },
      two.settings.parts[1],
    ])
  })

  // Копію рівняють текстом: слід прибраного був би «зміненим» звітом.
  it("put in and taken away leaves no trace, whatever comes first", () => {
    const text = (one: SettingsDraft) => JSON.stringify(one)
    const whole = setParts(draft, [{ rows: branch(CLIENT), ...own }])
    expect(text(setTitle(setOwnMeasures(draft, 0, [SUM]), 0, "Mine"))).toBe(
      text(setOwnMeasures(setTitle(draft, 0, "Mine"), 0, [SUM]))
    )
    expect(text(setTitle(setTitle(whole, 0, ""), 0, "Mine"))).toBe(text(whole))
    expect(text(setTitle(setTitle(draft, 0, "Mine"), 0, ""))).toBe(text(draft))
    // Порядок ключів — той, у якому їх віддає схема збереженого варіанта.
    expect(text(whole)).toBe(
      JSON.stringify({
        ...whole,
        settings: reportSettingsSchema.parse(whole.settings),
      })
    )
  })
})

describe("the filters", () => {
  // Налаштування рівняють текстом: порожній перелік був би «зміненим» звітом.
  it("without the last one there are no filters at all, of the report and of a table", () => {
    const none = setFilters(draft, [], [by(SUM)])
    expect(none.settings).not.toHaveProperty("filters")
    expect(none.off).toEqual([by(SUM)])
    expect(JSON.stringify(setFilters(none, settings.filters!, []))).toBe(
      JSON.stringify(draft)
    )
    const own = setPartFilters(two, 1, [by(CLIENT)], [by(SUM)])
    expect(own.settings.parts[1]).toEqual({
      ...two.settings.parts[1],
      ...{ filters: [by(CLIENT)], off: [by(SUM)] },
    })
    expect(JSON.stringify(setPartFilters(own, 1, [], []))).toBe(
      JSON.stringify(two)
    )
  })

  it("an order of a table is its own; without it the shared one acts again", () => {
    const own = setPartOrder(two, 0, [{ by: SUM, direction: "desc" }])
    expect(own.settings.parts[0]!.order).toEqual([
      { by: SUM, direction: "desc" },
    ])
    expect(own.settings.order).toEqual(settings.order)
    expect(JSON.stringify(setPartOrder(own, 0, undefined))).toBe(
      JSON.stringify(two)
    )
  })

  it("the screen keeps its order; a field comes last", () => {
    const next = setScreen(draft, PRODUCT, true, [CLIENT])
    expect(next.look.screen).toEqual([CLIENT, PRODUCT])
    expect(setScreen(next, CLIENT, false, [CLIENT]).look.screen).toEqual([
      PRODUCT,
    ])
  })
})

it("the shared measures and those of a table are changed apart", () => {
  const own = setOwnMeasures(draft, 0, [PRODUCT])
  const next = setMeasures(own, [CLIENT])
  expect([next.settings.measures, measuresOf(next, 0)]).toEqual([
    [CLIENT],
    [PRODUCT],
  ])
  expect(measuresOf(setOwnMeasures(next, 0, undefined), 0)).toEqual([CLIENT])
})

it("a mark taken off and put back gives the same screen", () => {
  const three = {
    ...draft,
    look: { ...draft.look, screen: [CLIENT, PRODUCT, SUM] },
  }
  const usual = three.look.screen
  for (const field of usual) {
    const off = setScreen(three, field, false, usual)
    expect(setScreen(off, field, true, usual)).toEqual(three)
  }
})

describe("a rule of the look", () => {
  const rule = (style: LookRule["style"], value = "0"): LookRule => ({
    ...{ when: { attribute: SUM, op: "lt", value }, style },
  })
  it("the same one again goes away, another style takes its place", () => {
    const both = [rule("red"), rule("green", "5")]
    expect(withRule([rule("red")], rule("green", "5"))).toEqual(both)
    expect(withRule(both, rule("red"))).toEqual([rule("green", "5")])
    expect(withRule(both, rule("highlight"))).toEqual([
      rule("highlight"),
      rule("green", "5"),
    ])
  })
})

it("a place is the same only in the same table", () => {
  const of = (...parts: ReportSettings["parts"]) => ({ ...settings, parts })
  const client = { rows: [{ field: CLIENT }] }
  const product = { rows: [{ field: PRODUCT }] }
  const at = ["parts", 0]
  expect(hasSamePlace(of(client, product), of(client), at)).toBe(true)
  expect(hasSamePlace(of(client, product), of(product, client), at)).toBe(false)
  expect(
    hasSamePlace(of(client), of({ ...client, cols: product.rows }), at)
  ).toBe(false)
  expect(hasSamePlace(of(client), of(client), ["parts", 1])).toBe(false)
  expect(hasSamePlace(of(client), of(product), [])).toBe(true)
})

it("stripes off and on again are the same look, and another palette keeps the choice", () => {
  const off = setStripes(draft, false)
  expect(off.look.view).toEqual({ ...draft.look.view, stripes: false })
  expect(setView(off, { palette: "green" }).look.view.stripes).toBe(false)
  // Текстом: вигляди рівняють текстом
  expect(JSON.stringify(setStripes(off, true))).toBe(JSON.stringify(draft))
  expect(setStripes(off, true).look.view).not.toHaveProperty("stripes")
})
