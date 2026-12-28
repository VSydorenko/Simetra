import { describe, expect, it } from "vitest"
import type { ReportCell } from "simetra/model"
import { sheetParts, type SheetContext } from "../sheet-part"
import type { SheetCell, SheetPart } from "../types"
import {
  CLIENT,
  PERIOD,
  PRICE,
  PRODUCT,
  QUANTITY,
  RECORDER,
  SALES,
  STORE,
  SUM,
  context,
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

  it("two blocks: each with its own total, a gap before the second", () => {
    const sheet = make(part([[CLIENT, PRODUCT], [STORE]], [], [QUANTITY]))
    expect(sheet.corner).toEqual([["Client / Product", "Store"]])
    expect(lines(sheet).slice(-4)).toEqual([
      ["Total", "1,435.000"],
      ["North", "1,295.000"],
      ["South", "140.000"],
      ["Total", "1,435.000"],
    ])
    expect(
      sheet.rows.flatMap(({ startsBlock }, i) => (startsBlock ? [i] : []))
    ).toEqual([7])
    expect(new Set(sheet.rows.map(({ key }) => key)).size).toBe(
      sheet.rows.length
    )
    expect(sheet.rows.at(-2)).toMatchObject({ level: 1, isLeaf: true })
  })
})

describe("a table", () => {
  it("one measure: a caption, the columns by name, their total last", () => {
    const sheet = make(part([[CLIENT]], [[STORE]], [SUM]))
    expect(sheet.caption).toBe("Sum")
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
    expect(sheet.caption).toBeUndefined()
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
        one.value.type === "ref"
          ? {
              ...one,
              value: { ...one.value, type: "hiddenRef" as const },
            }
          : one
      ),
    }))
    const sheet = make({ ...made, result: { ...made.result, columns } })
    expect(headOf(sheet)[0]).toEqual([
      ...["unavailable record 3×1", "unavailable record 3×1", "Total 1×2"],
    ])
  })

  it("two blocks of columns stand side by side", () => {
    const sheet = make(part([[CLIENT]], [[STORE], [PRODUCT]], [QUANTITY]))
    expect(headOf(sheet)[0]!.map((text) => text.split(" ")[0])).toEqual([
      ...["North", "South", "Total"],
      ...["Anchor", "Bolt", "Total"],
    ])
    expect(lines(sheet)[0]).toEqual([
      ...["Master", "40.000", "140.000", "180.000"],
      ...["165.000", "15.000", "180.000"],
    ])
  })
})

describe("the name of a part", () => {
  const names = (...parts: ReturnType<typeof part>[]) =>
    sheetParts(
      parts.map(({ settings }) => settings),
      parts.map(({ result }) => result),
      context()
    ).map(({ caption }) => caption)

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
      row.level === 0 ? row : { ...row, key: [{ field: CLIENT, value }] }
    )
    const gone = { ...made, result: { ...made.result, rows } }
    // Без назви лишається ключ, поза каталогом відкрити нема чого.
    expect(make(gone).rows[0]!.groups).toEqual([
      { type: "ref", label: "x", target: null },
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
  const rows = made.result.rows.filter(({ level }) => level === 0)
  const where = { attribute: QUANTITY, op: "gt" as const, value: "9" }
  const total = { ...made, result: { ...made.result, rows } }
  expect(make(total, { filters: [{ where }] })).toMatchObject({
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
    const value = client!.value.type === "ref" ? client!.value.id : ""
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
      const value = client!.value.type === "ref" ? client!.value.id : ""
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

describe("a value of a row the person may not see", () => {
  /** Перша група кожного боку — без доступу. */
  const closed = (made: ReturnType<typeof part>) => {
    const hide = (path: (typeof made.result.columns)[number]["path"]) =>
      path.map((one, i) =>
        i === 0 ? { ...one, value: { type: "noAccess" as const } } : one
      )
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
      key: row.key.map(({ field }) => ({
        field,
        value: { type: "empty" as const },
      })),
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
      settings: { rows: [{ groups }], measures: [SUM] },
      result: {
        columns: [{ id: "c", block: 0, measure: SUM, path: [] }],
        rows: keys.map((key) => ({
          ...{ block: 0, level: key.length, key },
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
