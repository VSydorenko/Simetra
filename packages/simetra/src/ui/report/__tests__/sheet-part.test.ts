import { describe, expect, it } from "vitest"
import {
  catalogIndex,
  type ReportCell,
  type ReportKeyValue,
  type ReportSettings,
} from "simetra/model"
import {
  groupWords,
  partNames,
  partsOf,
  sheetParts,
  type SheetContext,
} from "../sheet-part"
import type { SheetCell, SheetPart } from "../types"
import { nested } from "../../../model/__tests__/report-tree"
import {
  BUYER,
  BUYER_TITLE,
  CLIENT,
  PERIOD,
  PRICE,
  PRODUCT,
  QUANTITY,
  RECORDER,
  SALES,
  STORE,
  SUM,
  TARGET,
  catalog,
  context,
  keyPart,
  part,
} from "./sheet-examples"

// Частина результату → таблиця аркуша: яке число під якою назвою.

type SheetRule = SheetContext["format"][number]

const textOf = (cell: SheetCell | undefined) =>
  cell === undefined
    ? ""
    : cell.type === "text"
      ? cell.text
      : cell.type === "ref"
        ? cell.label
        : cell.type === "missing"
          ? cell.reason
          : cell.type
const make = (
  made: ReturnType<typeof part>,
  over: Partial<SheetContext> = {}
) => sheetParts([made.settings], [made.result], context(over))[0]!
const lines = (sheet: SheetPart) =>
  sheet.rows.map(({ level, groups, cells }) => [
    level === 0 ? "Total" : textOf(groups.at(-1)),
    ...cells.map(textOf),
  ])
const headOf = (sheet: SheetPart) =>
  sheet.head.map((line) =>
    line.map(({ text, colSpan, rowSpan }) => `${text} ${colSpan}×${rowSpan}`)
  )

describe("a list", () => {
  it("puts the total under the groups or over them, the numbers as the language writes them", () => {
    const made = part([[CLIENT, PRODUCT]])
    const total = ["Total", "1,435.000", "14,350.00"]
    const groups = [
      ["Master", "180.000", "1,800.00"],
      ["Anchor", "165.000", "1,650.00"],
      ["Bolt", "15.000", "150.00"],
      ["Vector", "1,255.000", "12,550.00"],
      ["Anchor", "15.000", "150.00"],
      ["Bolt", "1,240.000", "12,400.00"],
    ]
    const bottom = make(made)
    expect(lines(bottom)).toEqual([...groups, total])
    expect(bottom.rows.map(({ level, isLeaf }) => [level, isLeaf])).toEqual([
      ...[1, 2, 2, 1, 2, 2].map((level) => [level, level === 2]),
      [0, false],
    ])
    const top = make(made, { view: { layout: "steps", total: "top" } })
    expect(lines(top)).toEqual([total, ...groups])
    expect(headOf(top)).toEqual([["Quantity 1×1", "Sum 1×1"]])
  })

  it("names the groups one under another, or each over its column", () => {
    const made = part([[CLIENT, PRODUCT]])
    expect(make(made).corner).toEqual([["Client", "Product"]])
    const view = { layout: "columns", total: "bottom" } as const
    expect(make(made, { view }).corner).toEqual([["Client"], ["Product"]])
  })

  it("two fields side by side: a gap before the second, one total of the part", () => {
    const sheet = make(part([[CLIENT, PRODUCT], [STORE]], [], [QUANTITY]))
    expect(sheet.corner).toEqual([["Client and Store", "Product"]])
    expect(lines(sheet).slice(-4)).toEqual([
      ["Bolt", "1,240.000"],
      ["North", "1,295.000"],
      ["South", "140.000"],
      ["Total", "1,435.000"],
    ])
    expect(
      sheet.rows.flatMap(({ startsBlock }, i) => (startsBlock ? [i] : []))
    ).toEqual([6])
    expect(new Set(sheet.rows.map(({ key }) => key)).size).toBe(
      sheet.rows.length
    )
    expect(sheet.rows.at(-2)).toMatchObject({ level: 1, isLeaf: true })
  })
})

/** Клієнт, а в ньому поруч товар зі складом і сам склад. */
const SIBLINGS = {
  field: CLIENT,
  rows: [{ field: PRODUCT, rows: [{ field: STORE }] }, { field: STORE }],
}

describe("fields side by side inside a field", () => {
  const sales = SALES.filter(([client]) => client === "Master")

  it("under a group stand all rows of the first, then of the second; the total is one", () => {
    const sheet = make(part([SIBLINGS], [], [QUANTITY], sales))
    expect(
      sheet.rows.map(({ node, level, isLeaf, groups, cells }) => [
        ...[node.join("."), level, isLeaf, textOf(groups.at(-1))],
        textOf(cells[0]),
      ])
    ).toEqual([
      ["0", 1, false, "Master", "180.000"],
      ["0.0", 2, false, "Anchor", "165.000"],
      ["0.0.0", 3, true, "North", "40.000"],
      ["0.0.0", 3, true, "South", "125.000"],
      ["0.0", 2, false, "Bolt", "15.000"],
      ["0.0.0", 3, true, "South", "15.000"],
      ["0.1", 2, true, "North", "40.000"],
      ["0.1", 2, true, "South", "140.000"],
      ["", 0, false, "", "180.000"],
    ])
    expect(sheet.depth).toBe(3)
    // Відступ відділяє лише поля найвищого рівня.
    expect(sheet.rows.some(({ startsBlock }) => startsBlock)).toBe(false)
    // Поле рядка каже його вузол, а не рівень.
    expect(sheet.rows[6]!.path.map(({ field }) => field)).toEqual([
      ...[CLIENT, STORE],
    ])
  })

  it("the header names every field of a level", () => {
    const made = part([SIBLINGS])
    expect(make(made).corner).toEqual([
      ["Client", "Product and Store", "Store"],
    ])
    const view = { layout: "columns", total: "bottom" } as const
    expect(make(made, { view }).corner).toEqual([
      ...[["Client"], ["Product and Store"], ["Store"]],
    ])
  })

  it("two of one field are two rows with keys of their own", () => {
    const twice = { field: CLIENT, rows: [{ field: STORE }, { field: STORE }] }
    const { rows } = make(part([twice], [], [QUANTITY], sales))
    expect(rows).toHaveLength(6)
    expect(new Set(rows.map(({ key }) => key)).size).toBe(6)
  })

  it("in the columns they stand under one group before its total", () => {
    const cols = [
      { field: CLIENT, rows: [{ field: PRODUCT }, { field: STORE }] },
    ]
    const sheet = make(part([[PRODUCT]], cols, [QUANTITY], sales))
    expect(headOf(sheet)).toEqual([
      ["Master 5×1", "Total 1×2"],
      [...["Anchor 1×1", "Bolt 1×1", "North 1×1", "South 1×1"], "Total 1×1"],
    ])
    expect(lines(sheet)[0]).toEqual([
      ...["Anchor", "165.000", "none", "40.000", "125.000"],
      ...["165.000", "165.000"],
    ])
  })
})

describe("several fields in one row", () => {
  const pair = (field: string, ...beside: string[]) => ({
    ...{ field, with: beside.map((one) => ({ field: one })) },
  })
  const TITLE = `${BUYER}/${BUYER_TITLE}`
  const objects = [...catalog.byId.values(), TARGET]
  const withTarget = {
    catalog: catalogIndex(objects, [...catalog.registerById.values()]),
  }
  const refTo = (name: string): ReportKeyValue => ({
    ...{ type: "ref", id: BUYER, presentation: name },
    ref: { kind: "Catalog", name: "Buyer" },
  })
  const hidden: ReportKeyValue = {
    ...{ type: "hiddenRef", id: BUYER },
    ref: { kind: "Catalog", name: "Buyer" },
  }
  const text = (value: string): ReportKeyValue => ({ type: "value", value })
  const [empty, noAccess] = [{ type: "empty" }, { type: "noAccess" }] as const
  /** Назва рядка, ключ якого — ці значення. */
  const nameOf = (
    layout: "steps" | "columns",
    fields: readonly [string, ...string[]],
    ...key: ReportKeyValue[]
  ) => {
    const { settings, result } = part([[CLIENT]], [], [SUM])
    const sheet = make(
      {
        settings: { ...settings, rows: [pair(...fields)] },
        result: {
          ...result,
          rows: [{ node: [0], key, cells: [{ value: "1.00" }] }],
        },
      },
      { ...withTarget, view: { layout, total: "bottom" } }
    )
    const [row] = sheet.rows
    return row!.names.map((at) => at.map((i) => textOf(row!.groups[i])))
  }

  // Мутації: порожнє залежне показано; незалежне сховано; залежність — за місцем.
  it.each<[string, [string, ...string[]], ReportKeyValue[], string[]]>([
    ["both", [BUYER, TITLE], [refTo("Bolt"), text("pcs")], ["Bolt", "pcs"]],
    ["an empty dependent", [BUYER, TITLE], [refTo("Bolt"), empty], ["Bolt"]],
    [
      "an empty independent",
      [BUYER, STORE],
      [refTo("Bolt"), empty],
      ["Bolt", "empty"],
    ],
    [
      "an empty first",
      [STORE, BUYER],
      [empty, refTo("Bolt")],
      ["empty", "Bolt"],
    ],
    [
      "an empty first that depends",
      [TITLE, BUYER],
      [empty, empty],
      ["empty", "empty"],
    ],
    [
      "a dependent in a closed row",
      [BUYER, TITLE],
      [refTo("Bolt"), noAccess],
      ["Bolt", "noAccess"],
    ],
    [
      "a dependent of a closed first",
      [BUYER, TITLE],
      [hidden, noAccess],
      ["hiddenRef"],
    ],
    [
      "an independent beside a closed one",
      [BUYER, STORE],
      [hidden, noAccess],
      ["hiddenRef", "noAccess"],
    ],
  ])("%s", (_, fields, key, shown) => {
    expect(nameOf("steps", fields, ...key)).toEqual([shown])
    expect(nameOf("columns", fields, ...key)).toEqual(
      fields.map((_, i) => (shown[i] === undefined ? [] : [shown[i]]))
    )
  })

  it("in the columns they are one name, their numbers under it", () => {
    for (const inside of [
      [pair(PRODUCT, STORE), { field: STORE }],
      [{ field: STORE }, pair(PRODUCT, STORE)],
    ]) {
      const made = part([[STORE]], [{ field: CLIENT, rows: inside }], [SUM])
      const sheet = make(made)
      const [top, names] = headOf(sheet)
      expect(top).toEqual(["Master 6×1", "Vector 4×1", "Total 1×2"])
      const wide = ["Anchor, North", "Anchor, South", "Bolt, South"]
      const narrow = ["North", "South"]
      const first = "with" in inside[0]! ? [wide, narrow] : [narrow, wide]
      expect(names!.slice(0, 6)).toEqual(
        [...first.flat(), "Total"].map((name) => `${name} 1×1`)
      )
      const over = sheet.columns.findIndex(
        (one) => one.over === "Master · Bolt, South"
      )
      expect(textOf(sheet.rows[1]!.cells[over])).toBe("150.00")
    }
  })

  it("in the columns a field stands inside them, before their total", () => {
    const wide = { ...pair(PRODUCT, STORE), rows: [{ field: CLIENT }] }
    const sales = SALES.filter(([, product]) => product === "Anchor")
    const sheet = make(part([[CLIENT]], [wide], [SUM], sales))
    expect(headOf(sheet)).toEqual([
      ["Anchor, North 3×1", "Anchor, South 2×1", "Total 1×2"],
      ["Master 1×1", "Vector 1×1", "Total 1×1", "Master 1×1", "Total 1×1"],
    ])
  })

  // Мутації: сусіда й пару зшиває кома; залежне зветься повним шляхом.
  it("the header tells a neighbour from a field of the row, and names a dependent one shortly", () => {
    const goods = pair(BUYER, TITLE)
    for (const [inside, steps, columns] of [
      [[{ field: STORE }, goods], "Store and buyer, title", "Store and buyer"],
      [[goods, { field: STORE }], "buyer, title and Store", "buyer and Store"],
    ] as const) {
      const { settings, result } = part([[CLIENT]], [], [SUM])
      const made = {
        result: { ...result, rows: [] },
        settings: {
          ...settings,
          rows: [{ field: CLIENT, rows: [...inside] }],
        },
      }
      const sheet = (layout: "steps" | "columns") =>
        make(made, { ...withTarget, view: { layout, total: "bottom" } })
      expect(sheet("steps").corner).toEqual([["Client", steps]])
      expect(sheet("columns").corner).toEqual([
        ...[["Client"], [columns], ["title"]],
      ])
      const names = partNames(
        [{ ...made.settings, rows: [...inside] }, settings],
        context(withTarget)
      )
      expect(names[0]).toBe(steps)
    }
  })

  it("a part is named by all of them, a neighbour through «and»", () => {
    const both = part([pair(PRODUCT, STORE), [CLIENT]], [], [SUM]).settings
    const other = part([[CLIENT, PRODUCT]], [], [SUM]).settings
    expect(partNames([both, other], context())).toEqual([
      ...["Product, Store and Client", "Client / Product"],
    ])
  })

  it("the filters of the field stand by the names of all", () => {
    const where = { attribute: STORE, op: "isNull" as const }
    const made = part([{ ...pair(PRODUCT, STORE), filters: [{ where }] }])
    expect(make(made).fields).toEqual([
      { title: "Product, Store", filters: [{ where }] },
    ])
  })

  // Мутації: фарбує лише останнє поле; у своїх колонках — усі.
  it("a rule by one of them paints the name in steps, and its column alone", () => {
    const rule = (
      attribute: string,
      value: string,
      style: "red" | "green"
    ) => ({
      ...{ when: { attribute, op: "eq" as const, value }, style },
    })
    const stylesOf = (layout: "steps" | "columns", ...format: SheetRule[]) => {
      const made = part([
        { ...pair(PRODUCT, STORE), rows: [{ field: CLIENT }] },
      ])
      const { rows } = make(made, { format, view: { layout, total: "bottom" } })
      const at = (name: string) =>
        rows
          .find(({ groups, own }) => textOf(groups[own.at(-1)!]) === name)!
          .groups.map(({ style }) => style)
      return [at("South"), rows[1]!.groups.map(({ style }) => style)]
    }
    const south = rule(STORE, "South", "red")
    const none = undefined
    expect(stylesOf("steps", south)).toEqual([
      ["red", "red"],
      [none, none, none],
    ])
    expect(stylesOf("columns", south)[0]).toEqual([none, "red"])
    const anchor = rule(PRODUCT, "", "green")
    const [{ value }] = [keyPart(PRODUCT, "Anchor")]
    anchor.when.value = (value as { id: string }).id
    expect(stylesOf("steps", south, anchor)[0]).toEqual(["green", "green"])
    expect(stylesOf("columns", south, anchor)[0]).toEqual(["green", "red"])
    expect(stylesOf("columns", { ...south, style: "highlight" })[0]).toEqual([
      "highlight",
      "highlight",
    ])

    // У колонках правило за кожним полем фарбує числа. Мутація: лише за останнім.
    const across = part([[CLIENT]], [pair(PRODUCT, STORE)], [SUM])
    for (const [one, color] of [
      [anchor, "green"],
      [south, "red"],
    ] as const) {
      const table = make({
        ...across,
        settings: {
          ...across.settings,
          cols: [{ ...pair(PRODUCT, STORE), format: [one] }],
        },
      } as never)
      const painted = table.rows.flatMap(({ cells }) =>
        cells.flatMap(({ style }) => (style === undefined ? [] : [style]))
      )
      expect(new Set(painted)).toEqual(new Set([color]))
    }
  })
})

describe("a table", () => {
  it("one measure: it stands over the table, the columns by name, their total last", () => {
    const sheet = make(part([[CLIENT]], [[STORE]], [SUM]))
    expect(sheet.onlyMeasure).toBe("Sum")
    expect(sheet.columns.map(({ over }) => over)).toEqual([
      ...["North", "South", "Total"],
    ])
    expect(headOf(sheet)).toEqual([["North 1×1", "South 1×1", "Total 1×1"]])
    // Сервер ставить підсумок колонок першим: число їде разом із назвою.
    expect(lines(sheet)).toEqual([
      ["Master", "400.00", "1,400.00", "1,800.00"],
      ["Vector", "12,550.00", "none", "12,550.00"],
      ["Total", "12,950.00", "1,400.00", "14,350.00"],
    ])
  })

  it("two levels and two measures: a tree over the measures, a total after its children", () => {
    const sales = SALES.filter(([client]) => client === "Master")
    const sheet = make(part([[CLIENT]], [[STORE, PRODUCT]], undefined, sales))
    expect(sheet.onlyMeasure).toBeUndefined()
    expect(headOf(sheet)).toEqual([
      ["North 4×1", "South 6×1", "Total 2×2"],
      ["Anchor 2×1", "Total 2×1", "Anchor 2×1", "Bolt 2×1", "Total 2×1"],
      Array.from({ length: 6 }, () => ["Quantity 1×1", "Sum 1×1"]).flat(),
    ])
    expect(sheet.columns.map(({ over }) => over).slice(0, 4)).toEqual([
      ...["North · Anchor", "North · Anchor", "North · Total", "North · Total"],
    ])
    expect(lines(sheet)[0]).toEqual([
      ...["Master", "40.000", "400.00", "40.000", "400.00"],
      ...["125.000", "1,250.00", "15.000", "150.00", "140.000", "1,400.00"],
      ...["180.000", "1,800.00"],
    ])
  })

  it("two closed records are two columns, though their names are the same", () => {
    const made = part([[CLIENT]], [[PRODUCT, STORE]], [QUANTITY])
    const columns = made.result.columns.map((column) => ({
      ...column,
      path: column.path.map((one) =>
        one.type === "ref"
          ? { type: "hiddenRef" as const, ref: one.ref, id: one.id }
          : one
      ),
    }))
    const sheet = make({ ...made, result: { ...made.result, columns } })
    expect(headOf(sheet)[0]).toEqual([
      ...["no access 3×1", "no access 3×1", "Total 1×2"],
    ])
  })

  it("two fields of columns stand side by side before one total", () => {
    const sheet = make(part([[CLIENT]], [[STORE], [PRODUCT]], [QUANTITY]))
    expect(headOf(sheet)[0]!.map((text) => text.split(" ")[0])).toEqual([
      ...["North", "South", "Anchor", "Bolt", "Total"],
    ])
    expect(lines(sheet)[0]).toEqual([
      ...["Master", "40.000", "140.000", "165.000", "15.000", "180.000"],
    ])
  })
})

describe("the name of a part", () => {
  const names = (...parts: ReturnType<typeof part>[]) =>
    sheetParts(
      parts.map(({ settings }) => settings),
      parts.map(({ result }) => result),
      context()
    ).map(({ name }) => name)

  it("a single part is named by the report; a table names its only measure", () => {
    expect(names(part([[CLIENT]]))).toEqual([undefined])
    expect(names(part([[CLIENT]], [[STORE]], [SUM]))).toEqual(["Sum"])
  })

  it("several parts are named by their groups; nested groups and blocks differ", () => {
    expect(
      names(
        part([[CLIENT, PRODUCT]]),
        part([[CLIENT], [PRODUCT]]),
        part([[PRODUCT]], [[STORE], [CLIENT]]),
        part([[]], [[STORE]], [SUM])
      )
    ).toEqual([
      "Client / Product",
      "Client and Product",
      "Product × Store and Client",
      "Total × Store · Sum",
    ])
  })

  it("no two names are the same: the measures tell them apart, then a number", () => {
    const by = (...measures: string[]) => part([[CLIENT]], [], measures)
    expect(names(by(QUANTITY), by(SUM), by(SUM), part([[STORE]]))).toEqual([
      ...["Client · Quantity", "Client · Sum (1)", "Client · Sum (2)"],
      "Store",
    ])
  })
})

// Мутації: назва за полями стоїть над списком; показника біля назви немає.
it("over a table stand its own title and its only measure; a list has a title alone", () => {
  const over = (title: string | undefined, made: ReturnType<typeof part>) => {
    const settings =
      title === undefined ? made.settings : { ...made.settings, title }
    const other = part([[STORE]])
    const [sheet] = sheetParts(
      [settings, other.settings],
      [made.result, other.result],
      context()
    )
    return [sheet!.title, sheet!.onlyMeasure]
  }
  const list = part([[CLIENT]], [], [SUM])
  const table = part([[CLIENT]], [[STORE]], [SUM])
  const wide = part([[CLIENT]], [[STORE]], [QUANTITY, SUM])
  expect(over(undefined, list)).toEqual([undefined, undefined])
  expect(over("Mine", list)).toEqual(["Mine", undefined])
  expect(over(undefined, table)).toEqual([undefined, "Sum"])
  expect(over("Mine", table)).toEqual(["Mine", "Sum"])
  // Кілька показників називає шапка.
  expect(over("Mine", wide)).toEqual(["Mine", undefined])
})

describe("the title of a part", () => {
  const VARIANT = "00000000-0000-4000-8000-000000000101"
  const settingsOf = (parts: ReportSettings["parts"]): ReportSettings => ({
    ...{ variant: VARIANT, period: { from: null, to: null } },
    ...{ parts, measures: [SUM] },
  })
  const table = { rows: [{ field: CLIENT }], cols: [{ field: STORE }] }
  const list = { rows: [{ field: PRODUCT }] }
  const titles = (parts: ReportSettings["parts"], locale: "en" | "uk" = "en") =>
    partNames(
      partsOf(settingsOf(parts)),
      context({ options: { ...context().options, locale } })
    )

  it("stands instead of the groups and of the only measure", () => {
    expect(titles([{ ...table, title: "Mine" }, list])).toEqual([
      ...["Mine", "Product"],
    ])
    expect(titles([{ ...table, title: "Mine" }])).toEqual(["Mine"])
    expect(
      titles([
        { ...list, title: "Mine" },
        { ...table, title: "Mine" },
      ])
    ).toEqual(["Mine (1)", "Mine (2)"])
    expect(titles([{ ...table, title: "" }])).toEqual(["Sum"])
  })

  it("of the developer is said in the language of the person", () => {
    const both = { ...table, title: { en: "By store", uk: "За складом" } }
    expect(titles([both])).toEqual(["By store"])
    expect(titles([both], "uk")).toEqual(["За складом"])
    expect(titles([{ ...table, title: { en: "By store" } }], "uk")).toEqual([
      "By store",
    ])
    // Тексту цією мовою немає: частину називають її поля й показник.
    expect(titles([{ ...table, title: { uk: "За складом" } }])).toEqual(["Sum"])
  })

  it("a part shows its own measures and only its own filters", () => {
    const one = { where: { attribute: STORE, op: "isNull" as const } }
    const settings = {
      ...settingsOf([{ ...list, measures: [QUANTITY], filters: [one] }, list]),
      filters: [{ where: { attribute: CLIENT, op: "isNull" as const } }],
    }
    const { result } = part([[PRODUCT]], [], [QUANTITY])
    const [own, other] = sheetParts(
      partsOf(settings),
      [result, part([[PRODUCT]], [], [SUM]).result],
      context()
    )
    expect(own).toMatchObject({
      filters: [one],
      columns: [{ title: "Quantity" }],
    })
    expect(other).toMatchObject({ filters: [], columns: [{ title: "Sum" }] })
  })
})

describe("a cell", () => {
  it("opens a record of the catalog, and only it", () => {
    const made = part([[CLIENT]])
    const [ref] = make(made).rows[0]!.groups
    expect(ref).toMatchObject({
      type: "ref",
      label: "Master",
      target: { object: "Catalog.Client" },
    })
    const value = {
      type: "ref",
      id: "x",
      presentation: null,
      ref: { kind: "Catalog", name: "Gone" },
    } as const
    const rows = made.result.rows.map((row) =>
      row.node.length === 0 ? row : { ...row, key: [value] }
    )
    const gone = { ...made, result: { ...made.result, rows } }
    // Поза каталогом ні назви, ні чого відкрити.
    expect(make(gone).rows[0]!.groups).toEqual([
      { type: "ref", label: "no access", target: null },
    ])
  })

  it("says that nothing was found, and shows no lonely total", () => {
    const sheet = make(part([[CLIENT]], [], undefined, []))
    expect(sheet).toMatchObject({ isEmpty: true, rows: [] })
    // Без груп підсумок — увесь звіт.
    const total = make(part([[]], [], [QUANTITY], []))
    expect(total.isEmpty).toBe(false)
    expect(lines(total)).toEqual([["Total", "0.000"]])
  })
})

it("columns of groups are data too, when every total is zero", () => {
  const made = part(
    [[CLIENT]],
    [[STORE]],
    [QUANTITY],
    [
      ["Master", "Anchor", "North", 5],
      ["Vector", "Anchor", "North", -5],
    ]
  )
  const rows = made.result.rows.filter(({ node }) => node.length === 0)
  const where = { attribute: QUANTITY, op: "gt" as const, value: "9" }
  const total = { ...made, result: { ...made.result, rows } }
  const settings = { ...made.settings, acting: [{ where }] }
  expect(make({ ...total, settings })).toMatchObject({
    ...{ isFiltered: true, isEmpty: false, rows: [{ level: 0 }] },
  })
  expect(make(total)).toMatchObject({ isFiltered: false, isEmpty: true })
})

describe("the rules of the format", () => {
  const styles = (format: SheetRule[], made = part([[CLIENT, PRODUCT]])) =>
    make(made, { format }).rows.map(({ groups, cells }) =>
      [...groups.slice(-1), ...cells].map(({ style }) => style ?? "-").join(" ")
    )
  const less = (value: string, style: SheetRule["style"]): SheetRule => ({
    ...{ when: { attribute: QUANTITY, op: "lt", value }, style },
  })

  it("compares a number by its value and paints the cell", () => {
    // «165» як текст менше за «20».
    expect(styles([less("20", "red")])).toEqual([
      ...["- - -", "- - -", "- red -", "- - -", "- red -", "- - -", "- -"],
    ])
  })

  it("highlights the whole row of a measure, and every row under a group", () => {
    const all = "highlight highlight highlight"
    expect(styles([less("20", "highlight")])[2]).toBe(all)
    const [client] = part([[CLIENT]]).result.rows[1]!.key
    const value = client!.type === "ref" ? client!.id : ""
    const rule = { attribute: CLIENT, op: "eq", value } as const
    expect(styles([{ when: rule, style: "highlight" }])).toEqual([
      ...[all, all, all, "- - -", "- - -", "- - -", "- -"],
    ])
  })

  // Реквізит під групою клієнта: товар не червоний, хоч клієнт умову проходить.
  it.each(["steps", "columns"] as const)(
    "a colour over a field marks its own row alone, %s",
    (layout) => {
      const [client] = part([[CLIENT]]).result.rows[1]!.key
      const value = client!.type === "ref" ? client!.id : ""
      const when = { attribute: CLIENT, op: "eq", value } as const
      const { rows } = make(part([[CLIENT, PRODUCT]]), {
        format: [{ when, style: "red" }],
        view: { layout, total: "bottom" },
      })
      expect(
        rows.map(({ groups }) => groups.map((cell) => cell.style ?? "-"))
      ).toEqual([
        ...[["red"], ["-", "-"], ["-", "-"]],
        ...[["-"], ["-", "-"], ["-", "-"], []],
      ])
    }
  )

  it("on one cell the last rule wins", () => {
    const row = (...rules: SheetRule[]) => styles(rules)[2]
    expect(row(less("20", "red"), less("30", "green"))).toBe("- green -")
    expect(row(less("30", "green"), less("20", "red"))).toBe("- red -")
  })

  it("a cell without a number meets no condition", () => {
    const made = part([[CLIENT]], [], [QUANTITY, PRICE])
    const cells = [{ missing: "undefined" }, { value: "1" }] as ReportCell[]
    const rows = made.result.rows.map((row) => ({ ...row, cells }))
    const when = { attribute: QUANTITY, op: "ne", value: "5" } as const
    expect(
      styles([{ when, style: "red" }], {
        ...made,
        result: { ...made.result, rows },
      })
    ).toEqual(["- - -", "- - -", "- -"])
  })
})

// Мутації: правило поля діє й на вкладені; поле колонок — на весь рядок; правила
// частини йдуть після власних; спільні не діють поруч із власними.
describe("the rules of a part and of a field", () => {
  const less = (
    value: string,
    style: SheetRule["style"],
    attribute = QUANTITY
  ) => ({
    ...{ when: { attribute, op: "lt" as const, value }, style },
  })
  const is = (
    [attribute, name]: [string, string],
    style: SheetRule["style"]
  ): SheetRule => {
    const { value } = keyPart(attribute, name)
    const operand = value.type === "ref" ? value.id : name
    return { when: { attribute, op: "eq", value: operand }, style }
  }
  const painted = (
    made: ReturnType<typeof part>,
    { format = [], shared = [] }: Record<string, SheetRule[]> = {}
  ) =>
    make(
      { ...made, settings: { ...made.settings, format } },
      { format: shared }
    ).rows.map(({ groups, cells }) =>
      [...groups.slice(-1), ...cells].map(({ style }) => style ?? "-").join(" ")
    )

  it("a rule of a field paints the rows of that field alone", () => {
    const rule = less("2000", "red")
    const outer = { field: CLIENT, format: [rule], rows: [{ field: PRODUCT }] }
    const inner = { field: CLIENT, rows: [{ field: PRODUCT, format: [rule] }] }
    expect(painted(part([outer], [], [QUANTITY]))).toEqual([
      ...["- red", "- -", "- -", "- red", "- -", "- -", "-"],
    ])
    expect(painted(part([inner], [], [QUANTITY]))).toEqual([
      ...["- -", "- red", "- red", "- -", "- red", "- red", "-"],
    ])
    const byName = [is([CLIENT, "Vector"], "highlight")]
    expect(
      painted(part([{ ...outer, format: byName }], [], [QUANTITY]))
    ).toEqual([
      ...["- -", "- -", "- -", "highlight highlight", "- -", "- -", "-"],
    ])
  })

  it("shared, of the part, of the field: the last that holds wins", () => {
    const [all, some, few] = [
      less("9999", "red"),
      less("500", "green"),
      less("20", "highlight"),
    ]
    const rows = [{ field: CLIENT, rows: [{ field: PRODUCT, format: [few] }] }]
    const made = part(rows, [], [QUANTITY])
    expect(painted(made, { shared: [all], format: [some] })).toEqual([
      ...["- green", "- green", "highlight highlight"],
      ...["- red", "highlight highlight", "- red", "red"],
    ])
    // Вужче правило стоїть останнім, хоч би чого воно торкалось.
    const own = [{ field: CLIENT, format: [all] }]
    expect(
      painted(part(own, [], [QUANTITY]), { shared: [few], format: [some] })
    ).toEqual(["- red", "- red", "-"])
  })

  it("a rule of a field of columns paints its columns alone, over the rules of the row", () => {
    const table = (format: SheetRule[], ofRow: SheetRule[] = []) =>
      painted(
        part(
          [{ field: CLIENT, format: ofRow }],
          [{ field: STORE, rows: [{ field: PRODUCT }], format }],
          [QUANTITY],
          SALES.filter(([client]) => client === "Master")
        )
      )
    // North: Anchor, разом; South: Anchor, Bolt, разом; усього.
    expect(table([less("100", "red")])).toEqual([
      "- - red - - - -",
      "- red - - - -",
    ])
    expect(table([less("100", "red")], [less("9999", "green")])[0]).toBe(
      "- green red green green green green"
    )
    expect(table([is([STORE, "South"], "green")])[0]).toBe("- - - - - green -")
  })

  it("a highlight of a field of columns takes every measure under its column", () => {
    const cols = [{ field: STORE, format: [less("100", "highlight")] }]
    const made = part([[CLIENT]], cols, [QUANTITY, SUM])
    // Числа немає — умова не діє.
    expect(painted(made)).toEqual([
      "- highlight highlight - - - -",
      "- - - - - - -",
      "- - - - - -",
    ])
  })
})

it("the filters of the fields stand by the part, each with the title of its field", () => {
  const filters = [{ where: { attribute: STORE, op: "isNull" as const } }]
  const rows = [
    { field: CLIENT, filters: [], rows: [{ field: PRODUCT, filters }] },
  ]
  const sheet = make(part(rows, [{ field: STORE, filters }]))
  expect(sheet.fields).toEqual([
    { title: "Product", filters },
    { title: "Store", filters },
  ])
  expect(sheet.filters).toEqual([])
})

// Мутація: сховати всі рядки може лише відбір за показником.
it("a filter of the outer field leaves the total: it is not an empty report", () => {
  const filters = [{ where: { attribute: STORE, op: "isNull" as const } }]
  const made = part([{ field: CLIENT, filters, rows: [{ field: PRODUCT }] }])
  const rows = made.result.rows.filter(({ node }) => node.length === 0)
  expect(make({ ...made, result: { ...made.result, rows } })).toMatchObject({
    ...{ isFiltered: true, isEmpty: false, rows: [{ level: 0 }] },
  })
})

// Мутація: схований запис має своє слово.
it.each([
  ["en", "no access"],
  ["uk", "немає доступу"],
] as const)(
  "a hidden record is said as a closed value, in %s",
  (locale, word) => {
    const { options } = context()
    const { nameOf } = groupWords(context({ options: { ...options, locale } }))
    const ref = { kind: "Catalog", name: "Client" } as const
    expect(
      [
        { type: "hiddenRef" as const, id: BUYER, ref },
        { type: "noAccess" as const },
      ].map((value) => nameOf({ field: CLIENT, value }))
    ).toEqual([word, word])
  }
)

describe("a value of a row the person may not see", () => {
  /** Перша група кожного боку — без доступу. */
  const closed = (made: ReturnType<typeof part>) => {
    const hide = (path: (typeof made.result.columns)[number]["path"]) =>
      path.map((one, i) => (i === 0 ? { type: "noAccess" as const } : one))
    return {
      ...made,
      result: {
        columns: made.result.columns.map((c) => ({ ...c, path: hide(c.path) })),
        rows: made.result.rows.map((r) => ({ ...r, key: hide(r.key) })),
      },
    }
  }
  const one = SALES.slice(0, 1)

  it("is said in words, in rows and in columns, and opens no card", () => {
    const sheet = make(closed(part([[CLIENT]], [[PRODUCT]], [SUM], one)))
    expect(sheet.rows[0]!.groups).toEqual([{ type: "noAccess" }])
    expect(headOf(sheet)[0]![0]).toBe("no access 1×1")
  })

  // Мутація: правило судить `null`, і «порожньо» фарбує чужу групу.
  it("meets no rule of the format, not even «is empty»", () => {
    const rule = (op: "isNull" | "ne"): SheetRule => ({
      when: {
        ...{ attribute: STORE, op },
        ...(op === "ne" ? { value: "North" } : {}),
      },
      style: "red",
    })
    const made = part([[STORE]], [], [SUM], one)
    for (const op of ["isNull", "ne"] as const) {
      const [row] = make(closed(made), { format: [rule(op)] }).rows
      expect(row!.groups[0]).not.toHaveProperty("style")
    }
    const empty = made.result.rows.map((row) => ({
      ...row,
      key: row.key.map(() => ({ type: "empty" as const })),
    }))
    const [row] = make(
      { ...made, result: { ...made.result, rows: empty } },
      { format: [rule("isNull")] }
    ).rows
    expect(row!.groups[0]).toHaveProperty("style", "red")
  })
})

describe("the standard groups", () => {
  it("a period is said by its step, a document by its name; the cell knows its chain", () => {
    const period = (value: string, step: "year" | "month") => ({
      ...{ field: PERIOD, step },
      value: { type: "value" as const, value },
    })
    const document = {
      field: RECORDER,
      value: {
        ...{ type: "ref" as const, id: CLIENT, presentation: "7" },
        date: "2026-01-05T09:00:00Z",

        ref: { kind: "Document" as const, name: "Sale" },
      },
    }
    // Рік і його перший місяць мають ту саму дату: рядки різні.
    const keys = [
      [],
      [period("2026-01-01", "year")],
      [period("2026-01-01", "year"), period("2026-01-01", "month")],
      [period("2026-01-01", "year"), period("2026-01-01", "month"), document],
    ]
    const groups = [
      { field: PERIOD, step: "year" as const },
      { field: PERIOD, step: "month" as const },
      { field: RECORDER },
    ]
    const sheet = make({
      settings: { rows: nested(...groups), measures: [SUM] },
      result: {
        columns: [{ id: "c", node: [], measure: SUM, path: [] }],
        rows: keys.map((key) => ({
          ...{ node: key.map(() => 0), key: key.map(({ value }) => value) },
          cells: [{ value: "1234.50" }],
        })),
      },
    })
    expect(sheet.corner).toEqual([["Year", "Month", "Document"]])
    expect(lines(sheet).map(([name]) => name)).toEqual([
      ...["2026", "January 2026", "Sale 7 2026-01-05T09:00:00Z", "Total"],
    ])
    expect(new Set(sheet.rows.map(({ key }) => key)).size).toBe(4)
    expect(sheet.rows[2]!.path).toEqual(keys[3])
    expect(sheet.rows[2]!.valueAt(0)).toBe("1234.50")
    expect(sheet.columns[0]).toMatchObject({ measure: SUM, title: "Sum" })
  })
})
