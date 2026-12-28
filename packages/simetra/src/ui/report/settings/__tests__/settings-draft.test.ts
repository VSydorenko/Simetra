import { standardElementId, type ReportSettings } from "simetra/model"
import { describe, expect, it } from "vitest"
import { moved } from "../../../primitives/row-focus"
import {
  addGroup,
  groupsOf,
  measuresOf,
  orderOf,
  removeFilter,
  setGroups,
  setMeasures,
  setOrder,
  setScreen,
  withRule,
  type LookRule,
  type SettingsDraft,
} from "../settings-draft"

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const [CLIENT, PRODUCT, SUM] = [id(1), id(2), id(3)] as const
const PERIOD = standardElementId(id(9), { logicalName: "period" })
const by = (field: string, value = "1") => ({
  where: { attribute: field, op: "eq" as const, value },
})
const settings: ReportSettings = {
  ...{ variant: id(8), period: { from: null, to: null } },
  parts: [{ rows: [{ groups: [{ field: CLIENT }, { field: PRODUCT }] }] }],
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

describe("the groups", () => {
  it("one taken away takes its member of the order with it, and only it", () => {
    const next = setGroups(draft, [{ field: CLIENT }])
    expect(groupsOf(next)).toEqual([{ field: CLIENT }])
    expect(orderOf(next)).toEqual([{ by: SUM, direction: "asc" }])
  })

  it("a period without one of its steps still has its order", () => {
    const year = { field: PERIOD, step: "year" as const }
    const month = { field: PERIOD, step: "month" as const }
    const own = setOrder(setGroups(draft, [year, month]), [
      { by: PERIOD, direction: "desc" },
    ])
    expect(orderOf(setGroups(own, [month]))).toHaveLength(1)
    expect(orderOf(setGroups(own, []))).toEqual([])
  })

  it("a new group goes under the rest; the order does not outlive a time group", () => {
    const next = addGroup(setGroups(draft, [{ field: CLIENT }]), {
      field: PERIOD,
      step: "month",
    })
    expect(groupsOf(next)).toEqual([
      { field: CLIENT },
      { field: PERIOD, step: "month" },
    ])
    expect(next.settings).not.toHaveProperty("order")
  })

  it("moves one place", () => {
    expect(moved(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"])
    expect(moved(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"])
  })
})

describe("the filters", () => {
  it("one taken away leaves the rest, in force and switched off", () => {
    const next = removeFilter({ ...draft, off: [by(SUM)] }, by(CLIENT))
    expect(next.settings.filters).toEqual([by(PRODUCT)])
    expect(next.off).toEqual([by(SUM)])
    expect(removeFilter(next, by(SUM)).off).toEqual([])
  })

  // Налаштування рівняють текстом: порожній перелік був би «зміненим» звітом.
  it("without the last one the settings have no filters at all", () => {
    const one = removeFilter(draft, by(CLIENT))
    const none = removeFilter(one, by(PRODUCT)).settings
    expect(none).not.toHaveProperty("filters")
    expect(Object.keys(none).at(-1)).toBe("order")
  })

  it("the screen keeps its order; a field comes last", () => {
    const next = setScreen(draft, PRODUCT, true, [CLIENT])
    expect(next.look.screen).toEqual([CLIENT, PRODUCT])
    expect(setScreen(next, CLIENT, false, [CLIENT]).look.screen).toEqual([
      PRODUCT,
    ])
  })
})

it("the measures are changed where the report takes them from", () => {
  const next = setMeasures(draft, [CLIENT])
  expect([next.settings.measures, measuresOf(next)]).toEqual([
    [CLIENT],
    [CLIENT],
  ])
  const [part] = settings.parts
  const own = {
    ...draft,
    settings: { ...settings, parts: [{ ...part!, measures: [PRODUCT] }] },
  }
  const changed = setMeasures(own, [CLIENT])
  expect(measuresOf(changed)).toEqual([CLIENT])
  expect(changed.settings.measures).toEqual([SUM])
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
