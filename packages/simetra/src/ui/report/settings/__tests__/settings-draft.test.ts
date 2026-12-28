import {
  reportSettingsSchema,
  standardElementId,
  type ReportSettings,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { nested } from "../../../../model/__tests__/report-tree"
import { moved } from "../../../primitives/row-focus"
import {
  addGroup,
  blocksOf,
  freeGroups,
  measuresOf,
  orderOf,
  removeFilter,
  setBlocks,
  setGroups,
  setMeasures,
  setOrder,
  setOwnMeasures,
  setParts,
  setScreen,
  withRule,
  type BlockPlace,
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

const ROWS = { part: 0, side: "rows", block: 0 } as const
const COLS = { ...ROWS, side: "cols" } as const
const year = { field: PERIOD, step: "year" as const }
const month = { field: PERIOD, step: "month" as const }
/** Поля блока без того, що стоїть усередині них. */
const groupsOf = (
  { settings }: SettingsDraft,
  { part, side, block }: BlockPlace
) =>
  blocksOf(settings.parts[part]!, side)[block]!.map((node) => {
    const own = { ...node }
    delete own.rows
    return own
  })
/** Гілка дерева, поле в полі. */
const branch = (...fields: string[]) =>
  nested(...fields.map((field) => ({ field })))
/** Дві таблиці: клієнти × товари й список товарів. */
const two = setParts(draft, [
  { rows: branch(CLIENT), cols: branch(PRODUCT) },
  { rows: branch(PRODUCT) },
])

describe("the groups", () => {
  it("one taken away takes its member of the order with it, and only it", () => {
    const next = setGroups(draft, ROWS, [{ field: CLIENT }])
    expect(groupsOf(next, ROWS)).toEqual([{ field: CLIENT }])
    expect(orderOf(next)).toEqual([{ by: SUM, direction: "asc" }])
  })

  it("the order by a field stays while any table still groups by it", () => {
    expect(orderOf(two)).toHaveLength(2)
    const one = setBlocks(two, COLS, [])
    expect(orderOf(one)).toHaveLength(2)
    expect(orderOf(setParts(one, one.settings.parts.slice(0, 1)))).toEqual([
      { by: SUM, direction: "asc" },
    ])
  })

  it("a period without one of its steps still has its order", () => {
    const own = setOrder(setGroups(draft, ROWS, [year, month]), [
      { by: PERIOD, direction: "desc" },
    ])
    expect(orderOf(setGroups(own, ROWS, [month]))).toHaveLength(1)
    expect(orderOf(setGroups(own, ROWS, []))).toEqual([])
  })

  it("a new group goes under the rest; the order does not outlive a time group of the rows", () => {
    const one = setGroups(draft, ROWS, [{ field: CLIENT }])
    const next = addGroup(one, ROWS, month)
    expect(groupsOf(next, ROWS)).toEqual([{ field: CLIENT }, month])
    expect(next.settings).not.toHaveProperty("order")
  })

  it("a time group of the columns leaves the order of every table", () => {
    const next = addGroup(two, COLS, month)
    expect(groupsOf(next, COLS)).toEqual([{ field: PRODUCT }, month])
    expect(orderOf(next)).toEqual(settings.order)
  })

  it("a change of one table leaves the others as they were", () => {
    const next = setGroups(two, { ...ROWS, part: 1 }, [{ field: CLIENT }])
    expect(next.settings.parts[0]).toEqual(two.settings.parts[0])
    expect(setOwnMeasures(two, 1, [CLIENT]).settings.parts).toEqual([
      two.settings.parts[0],
      { ...two.settings.parts[1], measures: [CLIENT] },
    ])
  })

  it("moves one place", () => {
    expect(moved(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"])
    expect(moved(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"])
  })

  // Копію рівняють текстом: слід прибраного був би «зміненим» звітом.
  it("columns and own measures put in and taken away leave no trace", () => {
    const cols = addGroup(
      setBlocks(draft, COLS, [[]]),
      ...([COLS, { field: id(4) }] as const)
    )
    const own = setOwnMeasures(cols, 0, [SUM])
    const back = setBlocks(setOwnMeasures(own, 0, undefined), COLS, [])
    expect(JSON.stringify(back)).toBe(JSON.stringify(draft))
    // Ключі частини стоять, як у варіанта, хоч у якому порядку їх дано.
    expect(Object.keys(own.settings.parts[0]!)).toEqual([
      ...["rows", "cols", "measures"],
    ])
  })
})

describe("a tree with fields side by side", () => {
  const [A, B, C] = [id(11), id(12), id(13)]
  const rows = [
    { field: A, rows: [{ field: B, rows: [{ field: C }] }, { field: C }] },
    { field: A, rows: [{ field: C }] },
  ]
  const own = {
    ...{ measures: [SUM], order: [{ by: SUM, direction: "asc" as const }] },
    ...{ filters: [by(CLIENT)], title: "Mine", off: [by(PRODUCT)] },
  }
  const part = { rows, cols: [{ field: PRODUCT }], ...own }
  const one = setParts(draft, [part])
  const fields = (blocks: ReturnType<typeof blocksOf>) =>
    blocks.map((block) => block.map(({ field }) => field))

  it("is shown as branches, and they give the same tree back", () => {
    const blocks = blocksOf(part, "rows")
    expect(fields(blocks)).toEqual([
      [A, B, C],
      [A, C],
      [A, C],
    ])
    expect(setBlocks(one, ROWS, blocks)).toEqual(one)
  })

  it("a branch is changed without the others, and an empty one is no field yet", () => {
    const [, second, third] = rows[0]!.rows.concat(rows[1]!)
    const next = addGroup(one, { ...ROWS, block: 1 }, month)
    expect(next.settings.parts[0]!.rows).toEqual([
      { field: A, rows: [rows[0]!.rows[0], { ...second, rows: [month] }] },
      third,
    ])
    const blocks = [...blocksOf(part, "rows"), []]
    expect(setBlocks(one, ROWS, blocks)).toEqual(one)
    const grown = addGroup(one, { ...ROWS, block: 3 }, { field: B }, blocks)
    expect(grown.settings.parts[0]!.rows).toEqual([...rows, { field: B }])
  })

  it("what the window does not show of a part outlives every change of it", () => {
    const { measures, ...rest } = own
    const place = { ...ROWS, block: 2 }
    for (const next of [
      addGroup(one, place, month),
      setGroups(one, place, []),
      setBlocks(one, ROWS, []),
      setBlocks(one, COLS, []),
      setBlocks(one, COLS, [[]]),
    ])
      expect(next.settings.parts[0]).toMatchObject({ measures, ...rest })
    const shared = setOwnMeasures(one, 0, undefined).settings.parts[0]
    expect(shared).toEqual({ rows, cols: part.cols, ...rest })
    // Спільного порядку така частина не чує, тож через неї він не зникає.
    expect(orderOf(addGroup(one, place, month))).toEqual(orderOf(one))
  })

  it("a table that waits for columns is not a list", () => {
    expect(setBlocks(one, COLS, [[]]).settings.parts[0]!.cols).toEqual([])
    expect(setBlocks(one, COLS, []).settings.parts[0]).not.toHaveProperty(
      "cols"
    )
    expect(blocksOf({ rows: [], cols: [] }, "cols")).toEqual([[]])
  })
})

describe("the groups a block may still take", () => {
  const ALL = [
    ...[CLIENT, PRODUCT, SUM, id(4)].map((field) => ({ field })),
    ...[year, month],
  ]
  const form = (parts: SettingsDraft["settings"]["parts"]) =>
    reportSettingsSchema.safeParse({ ...settings, parts, order: [] }).success
  const parts = {
    list: { rows: branch(CLIENT) },
    table: { rows: branch(CLIENT), cols: branch(PRODUCT) },
    blocks: {
      rows: [...branch(CLIENT), ...branch(CLIENT, SUM)],
      cols: [...branch(PRODUCT), month],
    },
    inside: {
      rows: [{ field: CLIENT, rows: [{ field: SUM }, month] }],
      cols: branch(PRODUCT),
    },
    full: {
      rows: branch(CLIENT, SUM, id(5)),
      cols: branch(PRODUCT, id(4), id(6)),
    },
  }

  it.each(Object.entries(parts))(
    "are the ones the settings would take, and no more: %s",
    (_, part) => {
      const one = setParts(draft, [part])
      for (const side of ["rows", "cols"] as const)
        blocksOf(part, side).forEach((_, block) => {
          const place = { part: 0, side, block }
          const { free } = freeGroups(part, place, ALL)
          const taken = ALL.filter((each) =>
            form(addGroup(one, place, each).settings.parts)
          )
          expect(free).toEqual(taken)
        })
    }
  )

  it("are none, and that is said, when a row and a column have six together", () => {
    const at = { side: "rows", block: 0 } as const
    expect(freeGroups(parts.full, at, ALL)).toEqual({ free: [], isFull: true })
    expect(freeGroups(parts.table, at, ALL).isFull).toBe(false)
    // Межу дає найдовший блок іншого боку.
    const long = {
      ...parts.blocks,
      cols: [...branch(PRODUCT), ...branch(id(4), id(5), id(6), id(7))],
    }
    expect(freeGroups(long, { ...at, block: 1 }, ALL).isFull).toBe(true)
    expect(freeGroups(long, at, ALL).isFull).toBe(false)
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
